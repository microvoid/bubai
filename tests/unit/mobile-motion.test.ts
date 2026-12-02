import { describe, expect, it } from 'bun:test';
import {
  BUZZ_MOTION,
  computeSheetDismissDistance,
  mapSheetDragOffset,
  rubberBandDistance,
  shouldDismissSheet,
} from '../../apps/mobile/src/services/motionSpec';

describe('Buzz mobile shared motion spec', () => {
  it('matches Buzz reference sheet and popover timings', () => {
    expect(BUZZ_MOTION.sheet.enterDurationMs).toBe(280);
    expect(BUZZ_MOTION.sheet.exitDurationMs).toBe(220);
    expect(BUZZ_MOTION.sheet.enterBezier).toEqual([0.23, 1, 0.32, 1]);
    expect(BUZZ_MOTION.sheet.exitBezier).toEqual([0.77, 0, 0.175, 1]);

    expect(BUZZ_MOTION.popover.enterDurationMs).toBe(150);
    expect(BUZZ_MOTION.popover.exitDurationMs).toBe(110);
    expect(BUZZ_MOTION.popover.startScale).toBe(0.96);
  });

  it('tracks 1:1 up to threshold then applies smooth rubber-band resistance', () => {
    expect(rubberBandDistance(-10, 52, 84)).toBe(0);
    expect(rubberBandDistance(0, 52, 84)).toBe(0);
    expect(rubberBandDistance(30, 52, 84)).toBe(30);
    expect(rubberBandDistance(52, 52, 84)).toBe(52);

    const slightlyOver = rubberBandDistance(70, 52, 84);
    const farOver = rubberBandDistance(240, 52, 84);
    expect(slightlyOver).toBeGreaterThan(52);
    expect(slightlyOver).toBeLessThan(70);
    expect(farOver).toBeGreaterThan(slightlyOver);
    expect(farOver).toBeLessThan(84);
  });

  it('maps downward sheet drag 1:1 and resists upward overdrag', () => {
    expect(mapSheetDragOffset(0)).toBe(0);
    expect(mapSheetDragOffset(48)).toBe(48);
    expect(mapSheetDragOffset(160)).toBe(160);

    const slightUp = mapSheetDragOffset(-20);
    const hardUp = mapSheetDragOffset(-300);
    expect(slightUp).toBeLessThan(0);
    expect(slightUp).toBeGreaterThan(-20);
    expect(hardUp).toBeLessThan(slightUp);
    expect(hardUp).toBeGreaterThan(-BUZZ_MOTION.sheet.overdragLimit);
  });

  it('dismisses sheets on distance or downward flick velocity', () => {
    expect(shouldDismissSheet(0, 0)).toBe(false);
    expect(shouldDismissSheet(-40, 1.5)).toBe(false);
    expect(shouldDismissSheet(40, 0.2)).toBe(false);
    expect(shouldDismissSheet(10, 1.2)).toBe(false);
    expect(shouldDismissSheet(96, 0)).toBe(true);
    expect(shouldDismissSheet(24, 0.85)).toBe(true);
  });

  it('scales dismiss threshold down for short sheets while capping at default', () => {
    expect(computeSheetDismissDistance(undefined)).toBe(96);
    expect(computeSheetDismissDistance(100)).toBe(24);
    expect(computeSheetDismissDistance(155)).toBe(34);
    expect(computeSheetDismissDistance(480)).toBe(96);
  });
});
