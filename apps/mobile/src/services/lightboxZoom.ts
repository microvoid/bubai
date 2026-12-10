/**
 * Pure geometric zoom/pan math for BuzzImageLightbox.
 * Every exported function is annotated with `"worklet";` so Reanimated 3
 * can execute it synchronously on the 120Hz UI thread with zero bridge hops.
 */

export const LIGHTBOX_MIN_SCALE = 1;
export const LIGHTBOX_MAX_SCALE = 4;
export const LIGHTBOX_DOUBLE_TAP_SCALE = 2.5;
export const LIGHTBOX_ZOOM_EPSILON = 1.02;

const LIGHTBOX_MIN_RUBBER_BAND_SCALE = 0.7;
const LIGHTBOX_UNDER_ZOOM_RESISTANCE = 0.35;
const LIGHTBOX_OVER_ZOOM_RESISTANCE = 0.25;
const LIGHTBOX_MAX_OVER_ZOOM = 0.8;
const LIGHTBOX_PAN_RUBBER_BAND_FACTOR = 0.28;

export interface ContainedSize {
  width: number;
  height: number;
}

export interface ZoomPanBounds {
  maxX: number;
  maxY: number;
}

export interface Translation2D {
  x: number;
  y: number;
}

export interface PinchTransformParams {
  savedScale: number;
  savedTx: number;
  savedTy: number;
  startFocalOffsetX: number;
  startFocalOffsetY: number;
  currentFocalOffsetX: number;
  currentFocalOffsetY: number;
  gestureScale: number;
}

export interface LightboxTransform {
  scale: number;
  tx: number;
  ty: number;
}

export interface DoubleTapTransformParams {
  currentScale: number;
  tapX: number;
  tapY: number;
  containerWidth: number;
  containerHeight: number;
  contentWidth: number;
  contentHeight: number;
  targetScale?: number;
}

export interface DoubleTapTransformResult extends LightboxTransform {
  zoomed: boolean;
}

export interface ContainedImageHitParams {
  x: number;
  y: number;
  containerWidth: number;
  containerHeight: number;
  contentWidth: number;
  contentHeight: number;
}

/**
 * Computes the exact rendered width and height of an image inside a container
 * under `contentFit="contain"`. Safely falls back to the container dimensions
 * when natural image dimensions are missing or invalid.
 */
export function computeContainedSize(
  containerWidth: number,
  containerHeight: number,
  naturalWidth: number,
  naturalHeight: number,
): ContainedSize {
  "worklet";
  const safeContainerWidth = Number.isFinite(containerWidth) ? Math.max(0, containerWidth) : 0;
  const safeContainerHeight = Number.isFinite(containerHeight) ? Math.max(0, containerHeight) : 0;

  if (
    !Number.isFinite(naturalWidth) ||
    !Number.isFinite(naturalHeight) ||
    naturalWidth <= 0 ||
    naturalHeight <= 0
  ) {
    return { width: safeContainerWidth, height: safeContainerHeight };
  }

  if (safeContainerWidth === 0 || safeContainerHeight === 0) {
    return { width: 0, height: 0 };
  }

  const imageAspect = naturalWidth / naturalHeight;
  const containerAspect = safeContainerWidth / safeContainerHeight;

  if (imageAspect >= containerAspect) {
    const rawHeight = (safeContainerWidth * naturalHeight) / naturalWidth;
    const height = Number.isFinite(rawHeight) ? rawHeight : safeContainerWidth / imageAspect;
    return {
      width: safeContainerWidth,
      height: Math.min(safeContainerHeight, height),
    };
  }

  const rawWidth = (safeContainerHeight * naturalWidth) / naturalHeight;
  const width = Number.isFinite(rawWidth) ? rawWidth : safeContainerHeight * imageAspect;
  return {
    width: Math.min(safeContainerWidth, width),
    height: safeContainerHeight,
  };
}

/**
 * Applies smooth rubber-band damping when pinch scale goes below `minScale`
 * (clamped to >= 0.7) or above `maxScale` (clamped to <= maxScale + 0.8).
 */
export function applyZoomRubberBand(
  rawScale: number,
  minScale?: number,
  maxScale?: number,
): number {
  "worklet";
  const resolvedMin = minScale === undefined ? LIGHTBOX_MIN_SCALE : minScale;
  const resolvedMax = maxScale === undefined ? LIGHTBOX_MAX_SCALE : maxScale;
  const low = Number.isFinite(resolvedMin) ? resolvedMin : LIGHTBOX_MIN_SCALE;
  const high = Number.isFinite(resolvedMax)
    ? Math.max(low, resolvedMax)
    : Math.max(low, LIGHTBOX_MAX_SCALE);

  if (Number.isNaN(rawScale)) {
    return low;
  }

  if (rawScale < low) {
    const lowerFloor = Math.min(
      low,
      Math.max(LIGHTBOX_MIN_RUBBER_BAND_SCALE, low * LIGHTBOX_MIN_RUBBER_BAND_SCALE),
    );
    const damped = low - (low - rawScale) * LIGHTBOX_UNDER_ZOOM_RESISTANCE;
    return Math.max(lowerFloor, damped);
  }

  if (rawScale > high) {
    const damped = high + (rawScale - high) * LIGHTBOX_OVER_ZOOM_RESISTANCE;
    return Math.min(high + LIGHTBOX_MAX_OVER_ZOOM, damped);
  }

  return rawScale;
}

/**
 * Returns the maximum allowable horizontal and vertical translation radii
 * at a given scale so the scaled image edges never detach inward past the viewport.
 */
export function getZoomPanBounds(
  containerWidth: number,
  containerHeight: number,
  contentWidth: number,
  contentHeight: number,
  scale: number,
): ZoomPanBounds {
  "worklet";
  const safeContainerWidth = Number.isFinite(containerWidth) ? Math.max(0, containerWidth) : 0;
  const safeContainerHeight = Number.isFinite(containerHeight) ? Math.max(0, containerHeight) : 0;
  const safeContentWidth = Number.isFinite(contentWidth) ? Math.max(0, contentWidth) : 0;
  const safeContentHeight = Number.isFinite(contentHeight) ? Math.max(0, contentHeight) : 0;
  const safeScale = Number.isFinite(scale) ? Math.max(0, scale) : 0;

  return {
    maxX: Math.max(0, (safeContentWidth * safeScale - safeContainerWidth) / 2),
    maxY: Math.max(0, (safeContentHeight * safeScale - safeContainerHeight) / 2),
  };
}

/**
 * Clamps a translation vector `(tx, ty)` into `[-maxX, maxX]` and `[-maxY, maxY]`.
 */
export function clampZoomTranslation(
  tx: number,
  ty: number,
  maxX: number,
  maxY: number,
): Translation2D {
  "worklet";
  const safeMaxX = Number.isFinite(maxX) ? Math.max(0, maxX) : 0;
  const safeMaxY = Number.isFinite(maxY) ? Math.max(0, maxY) : 0;
  const safeTx = Number.isNaN(tx) ? 0 : tx;
  const safeTy = Number.isNaN(ty) ? 0 : ty;

  const x = Math.max(-safeMaxX, Math.min(safeMaxX, safeTx));
  const y = Math.max(-safeMaxY, Math.min(safeMaxY, safeTy));

  return {
    x: x === 0 ? 0 : x,
    y: y === 0 ? 0 : y,
  };
}

/**
 * Passes values inside `[-maxBound, maxBound]` through unchanged and attenuates
 * over-drag beyond the bound by a factor of `0.28`.
 */
export function applyPanRubberBand(value: number, maxBound: number): number {
  "worklet";
  const bound = Number.isFinite(maxBound) ? Math.max(0, maxBound) : 0;
  if (!Number.isFinite(value)) {
    return 0;
  }
  if (value > bound) {
    return bound + (value - bound) * LIGHTBOX_PAN_RUBBER_BAND_FACTOR;
  }
  if (value < -bound) {
    return -bound + (value + bound) * LIGHTBOX_PAN_RUBBER_BAND_FACTOR;
  }
  return value === 0 ? 0 : value;
}

/**
 * Computes the next pinch scale and translation strictly for React Native's
 * `transform: [{ translateX }, { translateY }, { scale }]` order (scale around
 * center first, then translate), keeping the pixel under the initial two-finger
 * focal point locked to the current two-finger focal point with zero jump.
 */
export function computePinchTransform(params: PinchTransformParams): LightboxTransform {
  "worklet";
  const {
    savedScale,
    savedTx,
    savedTy,
    startFocalOffsetX,
    startFocalOffsetY,
    currentFocalOffsetX,
    currentFocalOffsetY,
    gestureScale,
  } = params;

  const nextScale = applyZoomRubberBand(savedScale * gestureScale);
  const ratio = Number.isFinite(savedScale) && savedScale > 0 ? nextScale / savedScale : 1;

  const rawTx = currentFocalOffsetX - (startFocalOffsetX - savedTx) * ratio;
  const rawTy = currentFocalOffsetY - (startFocalOffsetY - savedTy) * ratio;

  const tx = Number.isFinite(rawTx) ? (rawTx === 0 ? 0 : rawTx) : 0;
  const ty = Number.isFinite(rawTy) ? (rawTy === 0 ? 0 : rawTy) : 0;

  return {
    scale: nextScale,
    tx,
    ty,
  };
}

/**
 * Computes the target transform for a double-tap gesture:
 * - If already zoomed (`currentScale > LIGHTBOX_ZOOM_EPSILON`), resets to 1x center.
 * - Otherwise zooms toward the tapped focal point to `targetScale` and clamps to valid pan bounds.
 */
export function computeDoubleTapTransform(
  params: DoubleTapTransformParams,
): DoubleTapTransformResult {
  "worklet";
  const {
    currentScale,
    tapX,
    tapY,
    containerWidth,
    containerHeight,
    contentWidth,
    contentHeight,
    targetScale = LIGHTBOX_DOUBLE_TAP_SCALE,
  } = params;

  if (currentScale > LIGHTBOX_ZOOM_EPSILON) {
    return { scale: LIGHTBOX_MIN_SCALE, tx: 0, ty: 0, zoomed: false };
  }

  const rawTarget = Number.isFinite(targetScale) ? targetScale : LIGHTBOX_DOUBLE_TAP_SCALE;
  const nextScale = Math.max(LIGHTBOX_MIN_SCALE, Math.min(LIGHTBOX_MAX_SCALE, rawTarget));

  const safeContainerWidth = Number.isFinite(containerWidth) ? Math.max(0, containerWidth) : 0;
  const safeContainerHeight = Number.isFinite(containerHeight) ? Math.max(0, containerHeight) : 0;
  const safeTapX = Number.isFinite(tapX) ? tapX : safeContainerWidth / 2;
  const safeTapY = Number.isFinite(tapY) ? tapY : safeContainerHeight / 2;

  const focalX = safeTapX - safeContainerWidth / 2;
  const focalY = safeTapY - safeContainerHeight / 2;

  const rawTx = focalX * (1 - nextScale);
  const rawTy = focalY * (1 - nextScale);

  const bounds = getZoomPanBounds(
    safeContainerWidth,
    safeContainerHeight,
    contentWidth,
    contentHeight,
    nextScale,
  );
  const clamped = clampZoomTranslation(rawTx, rawTy, bounds.maxX, bounds.maxY);

  return {
    scale: nextScale,
    tx: clamped.x,
    ty: clamped.y,
    zoomed: true,
  };
}

/**
 * Determines whether a 1x single tap at `(x, y)` falls outside the centered
 * contained image rect (i.e. inside the surrounding letterbox/pillarbox backdrop).
 */
export function isPointOutsideContainedImage(params: ContainedImageHitParams): boolean {
  "worklet";
  const { x, y, containerWidth, containerHeight, contentWidth, contentHeight } = params;

  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(containerWidth) ||
    !Number.isFinite(containerHeight) ||
    !Number.isFinite(contentWidth) ||
    !Number.isFinite(contentHeight) ||
    containerWidth <= 0 ||
    containerHeight <= 0 ||
    contentWidth <= 0 ||
    contentHeight <= 0
  ) {
    return false;
  }

  const horizontalInset = (containerWidth - contentWidth) / 2;
  const verticalInset = (containerHeight - contentHeight) / 2;

  const left = horizontalInset;
  const right = containerWidth - horizontalInset;
  const top = verticalInset;
  const bottom = containerHeight - verticalInset;

  return x < left || x > right || y < top || y > bottom;
}
