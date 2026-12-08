/**
 * Shared Buzz mobile motion parameters.
 * Aligned with references/buzz/mobile/lib/shared/widgets/modal_presentation.dart
 * and anchored_popover_menu.dart.
 */

export const BUZZ_MOTION = {
  sheet: {
    enterDurationMs: 280,
    exitDurationMs: 220,
    enterBezier: [0.23, 1, 0.32, 1] as const,
    exitBezier: [0.77, 0, 0.175, 1] as const,
    dismissDistance: 96,
    dismissVelocity: 0.55,
    overdragLimit: 32,
    springBack: {
      damping: 24,
      stiffness: 320,
      mass: 0.9,
    },
  },
  popover: {
    enterDurationMs: 150,
    exitDurationMs: 110,
    startScale: 0.96,
    travelOffset: 6,
    enterBezier: [0.215, 0.61, 0.355, 1] as const,
    exitBezier: [0.55, 0.055, 0.675, 0.19] as const,
  },
  lightbox: {
    enterDurationMs: 220,
    exitDurationMs: 180,
    startScale: 0.94,
    dismissDistance: 110,
    dismissVelocity: 0.75,
  },
  swipeReply: {
    threshold: 52,
    maxDistance: 84,
    springBack: {
      damping: 22,
      stiffness: 340,
      mass: 0.85,
    },
  },
} as const;

/**
 * Smooth iOS-style rubber-band resistance beyond a soft threshold.
 * Linear 1:1 up to `threshold`, then asymptotically approaches `maxDistance`.
 */
export function rubberBandDistance(
  rawDistance: number,
  threshold: number,
  maxDistance: number,
): number {
  'worklet';
  const positive = Math.max(0, rawDistance);
  if (positive <= threshold) return positive;
  const extra = positive - threshold;
  const headroom = Math.max(1, maxDistance - threshold);
  return threshold + (headroom * extra) / (extra + headroom);
}

/**
 * Signed drag mapping for bottom sheets:
 * - Downward drag (dy > 0): 1:1 tracking so the sheet follows the finger.
 * - Upward overdrag (dy < 0): subtle rubber-band resistance capped below overdragLimit.
 */
export function mapSheetDragOffset(
  dy: number,
  overdragLimit: number = BUZZ_MOTION.sheet.overdragLimit,
): number {
  'worklet';
  if (dy >= 0) return dy;
  const pulledUp = -dy;
  return -((overdragLimit * pulledUp) / (pulledUp + overdragLimit * 2));
}

/**
 * Computes an adaptive drag-to-dismiss distance threshold so short sheets
 * (e.g. 1-2 row pickers) can be dismissed comfortably without needing a full 96px drag.
 */
export function computeSheetDismissDistance(
  sheetHeight?: number,
  defaultThreshold: number = BUZZ_MOTION.sheet.dismissDistance,
): number {
  'worklet';
  if (!sheetHeight || sheetHeight <= 0) return defaultThreshold;
  return Math.min(defaultThreshold, Math.max(24, Math.round(sheetHeight * 0.22)));
}

/**
 * Determines whether a sheet drag release should dismiss the sheet.
 */
export function shouldDismissSheet(
  dy: number,
  vy: number,
  distanceThreshold: number = BUZZ_MOTION.sheet.dismissDistance,
  velocityThreshold: number = BUZZ_MOTION.sheet.dismissVelocity,
): boolean {
  'worklet';
  if (dy <= 0) return false;
  return dy >= distanceThreshold || (dy > 16 && vy >= velocityThreshold);
}
