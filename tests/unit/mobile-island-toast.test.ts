import { expect, test } from 'bun:test';
import { islandFrame, toastContour, toastDistance, toastSurface } from '../../apps/mobile/src/services/islandGeometry';

const viewport = { width: 402, height: 874, topInset: 62, iosPhone: true };
const island = islandFrame(viewport)!;

test('positions a portrait iPhone island from its live safe area and excludes unsupported displays', () => {
  expect(island).toEqual({ x: 141, y: 14, width: 120, height: 36 });
  for (const screen of [{ width: 874, height: 402 }, { width: 768 }, { iosPhone: false }, { topInset: 47 }]) {
    expect(islandFrame({ ...viewport, ...screen })).toBeNull();
  }
});

test('island and toast join into one contour and part again as the toast moves away', () => {
  const joined = toastSurface(island, 144, 44, 70, 0.7, 0.7);
  const parted = toastSurface(island, 144, 44, 70, 0.9, 0.9);
  // At y=52 both individual capsules are outside this point; only the blended neck fills it.
  expect(toastDistance(0, 52, joined)).toBeLessThan(0);
  expect(toastContour(joined, 201).match(/M/g)).toHaveLength(1);
  expect(toastDistance(0, 57, parted)).toBeGreaterThan(0);
  expect(toastContour(parted, 201).match(/M/g)).toHaveLength(2);
  // The narrowing outro still merges until the toast physically returns to the island.
  const returning = toastSurface(island, 144, 44, 70, 0.7, 0.1);
  expect(toastDistance(0, 52, returning)).toBeLessThan(0);
  expect(toastContour(returning, 201).match(/M/g)).toHaveLength(1);
});

test('at rest only the toast is painted, with clear space above its flat top', () => {
  const settled = toastSurface(island, 144, 44, 70, 1, 1);
  expect(toastDistance(0, island.y + island.height / 2, settled)).toBeGreaterThan(0);
  for (let x = -45; x <= 45; x += 5) {
    expect(toastDistance(x, 68, settled)).toBeGreaterThan(0);
    expect(toastDistance(x, 72, settled)).toBeLessThan(0);
  }
});

test('the parting toast keeps its fractional top and bottom at Retina scale', () => {
  const parted = toastSurface(island, 144, 44, 70, 0.9, 0.98);
  const toast = toastContour(parted, 201).split('M')[2]!;
  const rows = toast.slice(0, -1).split('L').map(point => Number(point.split(' ')[1]));
  expect(Math.min(...rows)).toBeCloseTo(parted.toast.centerY - parted.toast.height / 2, 1);
  expect(Math.max(...rows)).toBeCloseTo(parted.toast.centerY + parted.toast.height / 2, 1);
});
