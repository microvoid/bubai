import { useEffect, useState } from 'react';
import { AccessibilityInfo, Easing } from 'react-native';
import { Easing as ReanimatedEasing } from 'react-native-reanimated';
import { BUZZ_MOTION } from '../services/motionSpec';

export {
  BUZZ_MOTION,
  computeSheetDismissDistance,
  mapSheetDragOffset,
  rubberBandDistance,
  shouldDismissSheet,
} from '../services/motionSpec';

export const BUZZ_EASING = {
  sheetEnter: Easing.bezier(...BUZZ_MOTION.sheet.enterBezier),
  sheetExit: Easing.bezier(...BUZZ_MOTION.sheet.exitBezier),
  popoverEnter: Easing.bezier(...BUZZ_MOTION.popover.enterBezier),
  popoverExit: Easing.bezier(...BUZZ_MOTION.popover.exitBezier),
} as const;

export const BUZZ_REANIMATED_EASING = {
  sheetEnter: ReanimatedEasing.bezier(...BUZZ_MOTION.sheet.enterBezier),
  sheetExit: ReanimatedEasing.bezier(...BUZZ_MOTION.sheet.exitBezier),
  popoverEnter: ReanimatedEasing.bezier(...BUZZ_MOTION.popover.enterBezier),
  popoverExit: ReanimatedEasing.bezier(...BUZZ_MOTION.popover.exitBezier),
} as const;

let cachedReduceMotion = false;

/**
 * Subscribes to system Reduce Motion accessibility preference.
 * Defaults to the last known value so first-frame animations don't stall.
 */
export function useReduceMotion(): boolean {
  const [reduceMotion, setReduceMotion] = useState(cachedReduceMotion);

  useEffect(() => {
    let mounted = true;
    const sub = AccessibilityInfo.addEventListener('reduceMotionChanged', (next) => {
      cachedReduceMotion = next;
      if (mounted) setReduceMotion(next);
    });
    void AccessibilityInfo.isReduceMotionEnabled()
      .then((enabled) => {
        cachedReduceMotion = enabled;
        if (mounted) setReduceMotion(enabled);
      })
      .catch(() => {});
    return () => {
      mounted = false;
      sub.remove();
    };
  }, []);

  return reduceMotion;
}
