import { expect, test } from 'bun:test';
import { scannerPortalTarget, scannerSpring } from '../../apps/mobile/src/services/scannerPortal';

test('the scanner grows down from the island into a square with 15pt margins', () => {
  expect(scannerPortalTarget(393, 852, { y: 11, height: 36 })).toEqual({
    x: 15, y: 11, width: 363, height: 363, cornerRadius: 40,
  });
  expect(scannerPortalTarget(430, 400, { y: 14, height: 36 })).toEqual({
    x: 15, y: 14, width: 371, height: 371, cornerRadius: 40,
  });
});

test('the opening and shorter closing transitions both use a critically damped spring', () => {
  const opening = scannerSpring(false);
  const closing = scannerSpring(true);
  expect(closing.stiffness).toBeGreaterThan(opening.stiffness);
  for (const spring of [opening, closing]) {
    expect(spring.damping ** 2).toBeCloseTo(4 * spring.mass * spring.stiffness);
    expect(spring.overshootClamping).toBe(true);
  }
});
