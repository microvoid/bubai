import { buzzRadii } from '@bubai/design-tokens';
import { Ionicons } from '@expo/vector-icons';
import { BlurView } from 'expo-blur';
import {
  Image as ExpoImage,
  type ImageLoadEventData,
  type ImageSource as ExpoImageSource,
} from 'expo-image';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ActivityIndicator,
  Modal,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
  type ImageSourcePropType,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  useWindowDimensions,
} from 'react-native';
import {
  FlatList,
  Gesture,
  GestureDetector,
  GestureHandlerRootView,
} from 'react-native-gesture-handler';
import Animated, {
  Extrapolation,
  cancelAnimation,
  interpolate,
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withDecay,
  withSpring,
  withTiming,
  type SharedValue,
} from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  LIGHTBOX_MAX_SCALE,
  LIGHTBOX_MIN_SCALE,
  LIGHTBOX_ZOOM_EPSILON,
  applyPanRubberBand,
  clampZoomTranslation,
  computeContainedSize,
  computeDoubleTapTransform,
  computePinchTransform,
  getZoomPanBounds,
  isPointOutsideContainedImage,
} from '../services/lightboxZoom';
import {
  BUZZ_MOTION,
  BUZZ_REANIMATED_EASING,
  shouldDismissSheet,
  useReduceMotion,
} from '../theme/motion';
import { NavigationGlass } from './NavigationGlass';

const ZOOM_SPRING = {
  damping: 28,
  stiffness: 320,
  mass: 0.9,
} as const;

const ENTRANCE_SPRING = {
  damping: 26,
  stiffness: 280,
  mass: 0.9,
} as const;

const DOUBLE_TAP_DURATION_MS = 240;
const PAN_DECAY_DECELERATION = 0.994;
const PAN_DECAY_MIN_VELOCITY = 20;
const VIDEO_ORIGIN_WHITELIST = ['*'];

type LightboxWebViewProps = {
  source: { uri: string; headers?: Record<string, string> } | { html: string; baseUrl?: string };
  style?: unknown;
  containerStyle?: unknown;
  originWhitelist?: string[];
  javaScriptEnabled?: boolean;
  allowsInlineMediaPlayback?: boolean;
  mediaPlaybackRequiresUserAction?: boolean;
  allowsFullscreenVideo?: boolean;
  allowFileAccess?: boolean;
  allowingReadAccessToURL?: string;
  onError?: () => void;
  onMessage?: (event: { nativeEvent: { data?: string } }) => void;
};

// Dynamically resolve WebView so pre-linked binaries or unit tests degrade cleanly.
let NativeWebView: React.ComponentType<LightboxWebViewProps> | null = null;
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  NativeWebView = require('react-native-webview').WebView;
} catch {
  NativeWebView = null;
}

export interface LightboxVideoItem {
  uri: string;
  headers?: Record<string, string>;
  mimeType?: string;
  name?: string;
  durationMs?: number;
  resolveLocalUri?: () => Promise<string>;
  onShareExternal?: () => void;
}

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function buildVideoPlayerHtml(src: string, mimeType?: string): string {
  const safeSrc = escapeHtmlAttr(src);
  const safeType = mimeType ? ` type="${escapeHtmlAttr(mimeType)}"` : '';
  return [
    '<!doctype html><html><head>',
    '<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no"/>',
    '<style>',
    'html,body{margin:0;padding:0;width:100%;height:100%;background:#0C0C0E;display:flex;align-items:center;justify-content:center;overflow:hidden}',
    'video{width:100%;height:100%;max-width:100vw;max-height:100vh;object-fit:contain;background:#0C0C0E}',
    '</style></head><body>',
    '<video id="v" controls playsinline webkit-playsinline autoplay preload="metadata">',
    `<source src="${safeSrc}"${safeType}/>`,
    '</video>',
    '<script>',
    'var v=document.getElementById("v");',
    'if(v){v.addEventListener("error",function(){window.ReactNativeWebView&&window.ReactNativeWebView.postMessage("video-error");},true);}',
    '</script></body></html>',
  ].join('');
}

function formatVideoDuration(durationMs?: number): string | null {
  if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs <= 0) {
    return null;
  }
  const totalSec = Math.floor(durationMs / 1000);
  return `${Math.floor(totalSec / 60)}:${String(totalSec % 60).padStart(2, '0')}`;
}

interface BuzzImageLightboxProps {
  /** Single image convenience prop (kept for backward compatibility). */
  source?: ImageSourcePropType | null;
  /** Multi-image gallery items for horizontal paging. */
  items?: ImageSourcePropType[] | null;
  /** Initial page index when rendering `items`. */
  initialIndex?: number;
  /** Optional video attachment preview mode (Magic UI HeroVideoDialog style). */
  videoItem?: LightboxVideoItem | null;
  onClose: () => void;
}

interface ZoomableImageSlideProps {
  source: ImageSourcePropType;
  imageLabel: string;
  containerWidth: number;
  containerHeight: number;
  isActive: boolean;
  zoomed: boolean;
  clipOverflow: boolean;
  sessionId: number;
  dragY: SharedValue<number>;
  progress: SharedValue<number>;
  closing: SharedValue<boolean>;
  windowHeightShared: SharedValue<number>;
  reduceMotionShared: SharedValue<boolean>;
  onZoomChange: (nextZoomed: boolean) => void;
  onRequestClose: () => void;
  onBeginDragDismiss: (isReduceMotion: boolean) => void;
  onCompleteDragDismiss: () => void;
}

const ZoomableImageSlide = React.memo(function ZoomableImageSlide({
  source,
  imageLabel,
  containerWidth,
  containerHeight,
  isActive,
  zoomed,
  clipOverflow,
  sessionId,
  dragY,
  progress,
  closing,
  windowHeightShared,
  reduceMotionShared,
  onZoomChange,
  onRequestClose,
  onBeginDragDismiss,
  onCompleteDragDismiss,
}: ZoomableImageSlideProps) {
  const scale = useSharedValue(LIGHTBOX_MIN_SCALE);
  const translateX = useSharedValue(0);
  const translateY = useSharedValue(0);

  const savedScale = useSharedValue(LIGHTBOX_MIN_SCALE);
  const savedTx = useSharedValue(0);
  const savedTy = useSharedValue(0);
  const startFocalOffsetX = useSharedValue(0);
  const startFocalOffsetY = useSharedValue(0);

  const panStartTx = useSharedValue(0);
  const panStartTy = useSharedValue(0);

  const naturalWidth = useSharedValue(0);
  const naturalHeight = useSharedValue(0);
  const containerWidthShared = useSharedValue(containerWidth);
  const containerHeightShared = useSharedValue(containerHeight);

  const isPinching = useSharedValue(false);
  const isZoomPanning = useSharedValue(false);
  const isDismissingDrag = useSharedValue(false);
  const isZoomedShared = useSharedValue(false);

  const prevSourceRef = useRef(source);
  useEffect(() => {
    if (prevSourceRef.current !== source) {
      prevSourceRef.current = source;
      naturalWidth.value = 0;
      naturalHeight.value = 0;
    }
  }, [source, naturalWidth, naturalHeight]);

  useEffect(() => {
    containerWidthShared.value = containerWidth;
    containerHeightShared.value = containerHeight;
    if (scale.value > LIGHTBOX_ZOOM_EPSILON) {
      const contained = computeContainedSize(
        containerWidth,
        containerHeight,
        naturalWidth.value,
        naturalHeight.value,
      );
      const bounds = getZoomPanBounds(
        containerWidth,
        containerHeight,
        contained.width,
        contained.height,
        scale.value,
      );
      const clamped = clampZoomTranslation(
        translateX.value,
        translateY.value,
        bounds.maxX,
        bounds.maxY,
      );
      translateX.value = clamped.x;
      translateY.value = clamped.y;
    }
  }, [
    containerHeight,
    containerHeightShared,
    containerWidth,
    containerWidthShared,
    naturalHeight,
    naturalWidth,
    scale,
    translateX,
    translateY,
  ]);

  const prevSessionIdRef = useRef(sessionId);
  useEffect(() => {
    const sessionChanged = prevSessionIdRef.current !== sessionId;
    prevSessionIdRef.current = sessionId;
    if (!isActive || sessionChanged) {
      cancelAnimation(scale);
      cancelAnimation(translateX);
      cancelAnimation(translateY);
      scale.value = LIGHTBOX_MIN_SCALE;
      translateX.value = 0;
      translateY.value = 0;
      savedScale.value = LIGHTBOX_MIN_SCALE;
      savedTx.value = 0;
      savedTy.value = 0;
      isPinching.value = false;
      isZoomPanning.value = false;
      isDismissingDrag.value = false;
      isZoomedShared.value = false;
    }
  }, [
    isActive,
    isDismissingDrag,
    isPinching,
    isZoomPanning,
    isZoomedShared,
    savedScale,
    savedTx,
    savedTy,
    scale,
    sessionId,
    translateX,
    translateY,
  ]);

  const handleImageLoad = useCallback(
    (event: ImageLoadEventData) => {
      const width = event.source?.width ?? 0;
      const height = event.source?.height ?? 0;
      if (width > 0 && height > 0) {
        naturalWidth.value = width;
        naturalHeight.value = height;
      }
    },
    [naturalHeight, naturalWidth],
  );

  // Unified 120Hz UI-thread gesture choreography (no nested GestureDetector conflicts):
  // - pinch: always active; focal-locked zoom + simultaneous two-finger pan with rubber-band
  // - zoomPan: 1-finger pan only while zoomed (maxPointers(1) prevents pinch double-translation)
  // - dismissPan: 1-finger vertical dismiss only at 1x (fails on horizontal swipe for FlatList paging)
  // - doubleTap / singleTap: exclusive pair; double-tap toggles 1x <-> 2.5x, single-tap dismisses only on backdrop
  const composedGesture = useMemo(() => {
    const pinch = Gesture.Pinch()
      .onStart((e) => {
        if (closing.value) return;
        isPinching.value = true;
        cancelAnimation(scale);
        cancelAnimation(translateX);
        cancelAnimation(translateY);
        if (dragY.value !== 0) {
          dragY.value = reduceMotionShared.value
            ? 0
            : withSpring(0, BUZZ_MOTION.sheet.springBack);
        }
        savedScale.value = scale.value;
        savedTx.value = translateX.value;
        savedTy.value = translateY.value;
        startFocalOffsetX.value = e.focalX - containerWidthShared.value / 2;
        startFocalOffsetY.value = e.focalY - containerHeightShared.value / 2;
        if (!isZoomedShared.value) {
          isZoomedShared.value = true;
          runOnJS(onZoomChange)(true);
        }
      })
      .onUpdate((e) => {
        if (!isPinching.value || closing.value) return;
        const next = computePinchTransform({
          savedScale: savedScale.value,
          savedTx: savedTx.value,
          savedTy: savedTy.value,
          startFocalOffsetX: startFocalOffsetX.value,
          startFocalOffsetY: startFocalOffsetY.value,
          currentFocalOffsetX: e.focalX - containerWidthShared.value / 2,
          currentFocalOffsetY: e.focalY - containerHeightShared.value / 2,
          gestureScale: e.scale,
        });
        scale.value = next.scale;
        translateX.value = next.tx;
        translateY.value = next.ty;
      })
      .onFinalize(() => {
        if (!isPinching.value) return;
        isPinching.value = false;

        const currentScale = scale.value;
        const isReduceMotion = reduceMotionShared.value;

        if (currentScale <= LIGHTBOX_ZOOM_EPSILON) {
          if (isReduceMotion) {
            scale.value = LIGHTBOX_MIN_SCALE;
            translateX.value = 0;
            translateY.value = 0;
          } else {
            scale.value = withSpring(LIGHTBOX_MIN_SCALE, ZOOM_SPRING);
            translateX.value = withSpring(0, ZOOM_SPRING);
            translateY.value = withSpring(0, ZOOM_SPRING);
          }
          if (isZoomedShared.value) {
            isZoomedShared.value = false;
            runOnJS(onZoomChange)(false);
          }
          return;
        }

        const targetScale = Math.max(
          LIGHTBOX_MIN_SCALE,
          Math.min(LIGHTBOX_MAX_SCALE, currentScale),
        );
        const contained = computeContainedSize(
          containerWidthShared.value,
          containerHeightShared.value,
          naturalWidth.value,
          naturalHeight.value,
        );
        const bounds = getZoomPanBounds(
          containerWidthShared.value,
          containerHeightShared.value,
          contained.width,
          contained.height,
          targetScale,
        );
        const scaleRatio = currentScale > 0 ? targetScale / currentScale : 1;
        const clamped = clampZoomTranslation(
          translateX.value * scaleRatio,
          translateY.value * scaleRatio,
          bounds.maxX,
          bounds.maxY,
        );

        if (targetScale !== currentScale) {
          scale.value = isReduceMotion ? targetScale : withSpring(targetScale, ZOOM_SPRING);
        }
        if (clamped.x !== translateX.value) {
          translateX.value = isReduceMotion ? clamped.x : withSpring(clamped.x, ZOOM_SPRING);
        }
        if (clamped.y !== translateY.value) {
          translateY.value = isReduceMotion ? clamped.y : withSpring(clamped.y, ZOOM_SPRING);
        }
        if (!isZoomedShared.value) {
          isZoomedShared.value = true;
          runOnJS(onZoomChange)(true);
        }
      });

    const zoomPan = Gesture.Pan()
      .enabled(zoomed)
      .maxPointers(1)
      .minDistance(6)
      .onStart(() => {
        if (closing.value || isPinching.value || scale.value <= LIGHTBOX_ZOOM_EPSILON) return;
        cancelAnimation(translateX);
        cancelAnimation(translateY);
        panStartTx.value = translateX.value;
        panStartTy.value = translateY.value;
        isZoomPanning.value = true;
      })
      .onUpdate((e) => {
        if (!isZoomPanning.value || isPinching.value || closing.value) return;
        const contained = computeContainedSize(
          containerWidthShared.value,
          containerHeightShared.value,
          naturalWidth.value,
          naturalHeight.value,
        );
        const bounds = getZoomPanBounds(
          containerWidthShared.value,
          containerHeightShared.value,
          contained.width,
          contained.height,
          scale.value,
        );
        translateX.value = applyPanRubberBand(panStartTx.value + e.translationX, bounds.maxX);
        translateY.value = applyPanRubberBand(panStartTy.value + e.translationY, bounds.maxY);
      })
      .onEnd((e) => {
        if (!isZoomPanning.value) return;
        isZoomPanning.value = false;
        if (isPinching.value || closing.value) return;

        const contained = computeContainedSize(
          containerWidthShared.value,
          containerHeightShared.value,
          naturalWidth.value,
          naturalHeight.value,
        );
        const bounds = getZoomPanBounds(
          containerWidthShared.value,
          containerHeightShared.value,
          contained.width,
          contained.height,
          scale.value,
        );
        const isReduceMotion = reduceMotionShared.value;
        const clamped = clampZoomTranslation(
          translateX.value,
          translateY.value,
          bounds.maxX,
          bounds.maxY,
        );

        const outOfBoundsX =
          translateX.value > bounds.maxX || translateX.value < -bounds.maxX;
        if (outOfBoundsX) {
          translateX.value = isReduceMotion ? clamped.x : withSpring(clamped.x, ZOOM_SPRING);
        } else if (
          !isReduceMotion &&
          bounds.maxX > 0 &&
          Math.abs(e.velocityX) > PAN_DECAY_MIN_VELOCITY
        ) {
          translateX.value = withDecay({
            velocity: e.velocityX,
            clamp: [-bounds.maxX, bounds.maxX],
            deceleration: PAN_DECAY_DECELERATION,
          });
        }

        const outOfBoundsY =
          translateY.value > bounds.maxY || translateY.value < -bounds.maxY;
        if (outOfBoundsY) {
          translateY.value = isReduceMotion ? clamped.y : withSpring(clamped.y, ZOOM_SPRING);
        } else if (
          !isReduceMotion &&
          bounds.maxY > 0 &&
          Math.abs(e.velocityY) > PAN_DECAY_MIN_VELOCITY
        ) {
          translateY.value = withDecay({
            velocity: e.velocityY,
            clamp: [-bounds.maxY, bounds.maxY],
            deceleration: PAN_DECAY_DECELERATION,
          });
        }
      })
      .onFinalize(() => {
        if (!isZoomPanning.value) return;
        isZoomPanning.value = false;
        if (isPinching.value || closing.value) return;

        const contained = computeContainedSize(
          containerWidthShared.value,
          containerHeightShared.value,
          naturalWidth.value,
          naturalHeight.value,
        );
        const bounds = getZoomPanBounds(
          containerWidthShared.value,
          containerHeightShared.value,
          contained.width,
          contained.height,
          scale.value,
        );
        const clamped = clampZoomTranslation(
          translateX.value,
          translateY.value,
          bounds.maxX,
          bounds.maxY,
        );
        const isReduceMotion = reduceMotionShared.value;
        if (clamped.x !== translateX.value) {
          translateX.value = isReduceMotion ? clamped.x : withSpring(clamped.x, ZOOM_SPRING);
        }
        if (clamped.y !== translateY.value) {
          translateY.value = isReduceMotion ? clamped.y : withSpring(clamped.y, ZOOM_SPRING);
        }
      });

    const dismissPan = Gesture.Pan()
      .enabled(!zoomed)
      .maxPointers(1)
      .activeOffsetY([-12, 12])
      .failOffsetX([-18, 18])
      .onStart(() => {
        if (closing.value || isPinching.value || scale.value > LIGHTBOX_ZOOM_EPSILON) return;
        isDismissingDrag.value = true;
      })
      .onUpdate(({ translationY }) => {
        if (
          !isDismissingDrag.value ||
          closing.value ||
          isPinching.value ||
          scale.value > LIGHTBOX_ZOOM_EPSILON
        ) {
          return;
        }
        dragY.value = translationY;
      })
      .onEnd(({ translationY, velocityY }) => {
        if (!isDismissingDrag.value) return;
        isDismissingDrag.value = false;
        if (closing.value || isPinching.value || scale.value > LIGHTBOX_ZOOM_EPSILON) {
          if (!closing.value) {
            dragY.value = reduceMotionShared.value
              ? 0
              : withSpring(0, BUZZ_MOTION.sheet.springBack);
          }
          return;
        }

        const absDy = Math.abs(translationY);
        const absVy = Math.abs(velocityY) / 1000;
        if (
          shouldDismissSheet(
            absDy,
            absVy,
            BUZZ_MOTION.lightbox.dismissDistance,
            BUZZ_MOTION.lightbox.dismissVelocity,
          )
        ) {
          closing.value = true;
          const isReduceMotion = reduceMotionShared.value;
          const targetY =
            translationY >= 0
              ? windowHeightShared.value * 0.55
              : -windowHeightShared.value * 0.55;
          runOnJS(onBeginDragDismiss)(isReduceMotion);
          if (!isReduceMotion) {
            dragY.value = withTiming(targetY, {
              duration: BUZZ_MOTION.lightbox.exitDurationMs,
              easing: BUZZ_REANIMATED_EASING.sheetExit,
            });
            progress.value = withTiming(
              0,
              {
                duration: BUZZ_MOTION.lightbox.exitDurationMs,
                easing: BUZZ_REANIMATED_EASING.sheetExit,
              },
              () => {
                runOnJS(onCompleteDragDismiss)();
              },
            );
          }
        } else {
          dragY.value = reduceMotionShared.value
            ? 0
            : withSpring(0, BUZZ_MOTION.sheet.springBack);
        }
      })
      .onFinalize((_, success) => {
        if (!isDismissingDrag.value) return;
        isDismissingDrag.value = false;
        if (!success && !closing.value) {
          dragY.value = reduceMotionShared.value
            ? 0
            : withSpring(0, BUZZ_MOTION.sheet.springBack);
        }
      });

    const doubleTap = Gesture.Tap()
      .numberOfTaps(2)
      .maxDuration(250)
      .maxDelay(280)
      .maxDistance(28)
      .onEnd((e, success) => {
        if (!success || closing.value || isPinching.value) return;
        cancelAnimation(scale);
        cancelAnimation(translateX);
        cancelAnimation(translateY);

        const contained = computeContainedSize(
          containerWidthShared.value,
          containerHeightShared.value,
          naturalWidth.value,
          naturalHeight.value,
        );
        const target = computeDoubleTapTransform({
          currentScale: scale.value,
          tapX: e.x,
          tapY: e.y,
          containerWidth: containerWidthShared.value,
          containerHeight: containerHeightShared.value,
          contentWidth: contained.width,
          contentHeight: contained.height,
        });

        if (reduceMotionShared.value) {
          scale.value = target.scale;
          translateX.value = target.tx;
          translateY.value = target.ty;
        } else {
          scale.value = withTiming(target.scale, {
            duration: DOUBLE_TAP_DURATION_MS,
            easing: BUZZ_REANIMATED_EASING.sheetEnter,
          });
          translateX.value = withTiming(target.tx, {
            duration: DOUBLE_TAP_DURATION_MS,
            easing: BUZZ_REANIMATED_EASING.sheetEnter,
          });
          translateY.value = withTiming(target.ty, {
            duration: DOUBLE_TAP_DURATION_MS,
            easing: BUZZ_REANIMATED_EASING.sheetEnter,
          });
        }

        if (isZoomedShared.value !== target.zoomed) {
          isZoomedShared.value = target.zoomed;
          runOnJS(onZoomChange)(target.zoomed);
        }
      });

    const singleTap = Gesture.Tap()
      .numberOfTaps(1)
      .maxDuration(250)
      .maxDistance(10)
      .onEnd((e, success) => {
        if (!success || closing.value || isPinching.value) return;
        if (scale.value > LIGHTBOX_ZOOM_EPSILON) return;

        const contained = computeContainedSize(
          containerWidthShared.value,
          containerHeightShared.value,
          naturalWidth.value,
          naturalHeight.value,
        );
        const outside = isPointOutsideContainedImage({
          x: e.x,
          y: e.y,
          containerWidth: containerWidthShared.value,
          containerHeight: containerHeightShared.value,
          contentWidth: contained.width,
          contentHeight: contained.height,
        });
        if (outside) {
          runOnJS(onRequestClose)();
        }
      });

    return Gesture.Race(
      Gesture.Simultaneous(pinch, zoomPan, dismissPan),
      Gesture.Exclusive(doubleTap, singleTap),
    );
  }, [
    closing,
    containerHeightShared,
    containerWidthShared,
    dragY,
    isDismissingDrag,
    isPinching,
    isZoomPanning,
    isZoomedShared,
    naturalHeight,
    naturalWidth,
    onBeginDragDismiss,
    onCompleteDragDismiss,
    onRequestClose,
    onZoomChange,
    panStartTx,
    panStartTy,
    progress,
    reduceMotionShared,
    savedScale,
    savedTx,
    savedTy,
    scale,
    startFocalOffsetX,
    startFocalOffsetY,
    translateX,
    translateY,
    windowHeightShared,
    zoomed,
  ]);

  const imageAnimatedStyle = useAnimatedStyle(() => ({
    transform: [
      { translateX: translateX.value },
      { translateY: translateY.value },
      { scale: scale.value },
    ],
  }));

  return (
    <View
      style={[
        styles.slide,
        { width: containerWidth, height: containerHeight },
        clipOverflow && styles.slideClipped,
      ]}
    >
      <GestureDetector gesture={composedGesture}>
        <View
          collapsable={false}
          testID={isActive ? 'lightbox-zoom-surface' : undefined}
          style={styles.zoomSurface}
        >
          <Animated.View style={[styles.imageStage, imageAnimatedStyle]}>
            <ExpoImage
              testID={isActive ? 'lightbox-image' : undefined}
              accessible
              accessibilityRole="image"
              accessibilityLabel={imageLabel}
              source={source as ExpoImageSource}
              style={styles.fullImage}
              contentFit="contain"
              cachePolicy="memory-disk"
              transition={120}
              onLoad={handleImageLoad}
            />
          </Animated.View>
        </View>
      </GestureDetector>
    </View>
  );
});

const VideoLightboxStage = React.memo(function VideoLightboxStage({
  video,
  windowWidth,
  windowHeight,
  onRequestClose,
}: {
  video: LightboxVideoItem;
  windowWidth: number;
  windowHeight: number;
  onRequestClose: () => void;
}) {
  const { t } = useTranslation();
  const [playableUri, setPlayableUri] = useState<string | null>(
    video.resolveLocalUri ? null : video.uri,
  );
  const [loading, setLoading] = useState(Boolean(video.resolveLocalUri));
  const [loadError, setLoadError] = useState(false);

  useEffect(() => {
    let active = true;
    setLoadError(false);
    if (!video.resolveLocalUri) {
      setPlayableUri(video.uri);
      setLoading(false);
      return;
    }
    setPlayableUri(null);
    setLoading(true);
    void video
      .resolveLocalUri()
      .then((localUri) => {
        if (!active) return;
        setPlayableUri(localUri);
      })
      .catch(() => {
        if (!active) return;
        setLoadError(true);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [video]);

  const handleWebViewError = useCallback(() => {
    setLoadError(true);
  }, []);

  const handleWebViewMessage = useCallback(
    (event: { nativeEvent: { data?: string } }) => {
      if (event.nativeEvent?.data === 'video-error') {
        setLoadError(true);
      }
    },
    [],
  );

  const webSource = useMemo(() => {
    if (!playableUri) return null;
    const isFileUri = playableUri.startsWith('file://');
    const baseDir = isFileUri
      ? playableUri.slice(0, playableUri.lastIndexOf('/') + 1)
      : undefined;
    return {
      html: buildVideoPlayerHtml(playableUri, video.mimeType),
      ...(baseDir ? { baseUrl: baseDir } : {}),
    };
  }, [playableUri, video.mimeType]);

  const readAccessUrl = useMemo(() => {
    if (!playableUri || !playableUri.startsWith('file://')) return undefined;
    return playableUri.slice(0, playableUri.lastIndexOf('/') + 1);
  }, [playableUri]);

  const frameWidth = Math.max(240, Math.min(windowWidth - 24, 680));
  const maxFrameHeight = Math.max(180, windowHeight * 0.72);

  return (
    <View style={styles.videoStage}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t('common:actions.close')}
        onPress={onRequestClose}
        style={StyleSheet.absoluteFill}
      />
      <View
        testID="lightbox-video-frame"
        style={[
          styles.videoFrame,
          {
            width: frameWidth,
            maxHeight: maxFrameHeight,
          },
        ]}
      >
        {loading ? (
          <View style={styles.videoFallback}>
            <ActivityIndicator color="#F4F4F6" />
            <Text style={styles.videoFallbackSubtitle}>
              {t('common:status.loading', 'Loading...')}
            </Text>
          </View>
        ) : NativeWebView && webSource && !loadError ? (
          <NativeWebView
            source={webSource}
            originWhitelist={VIDEO_ORIGIN_WHITELIST}
            javaScriptEnabled
            allowsInlineMediaPlayback
            mediaPlaybackRequiresUserAction={false}
            allowsFullscreenVideo
            allowFileAccess
            allowingReadAccessToURL={readAccessUrl}
            onError={handleWebViewError}
            onMessage={handleWebViewMessage}
            style={styles.videoWebView}
            containerStyle={styles.videoWebView}
          />
        ) : (
          <View style={styles.videoFallback}>
            <View style={styles.videoFallbackIconRing}>
              <Ionicons name="videocam-outline" size={26} color="#F4F4F6" />
            </View>
            {Boolean(video.name) && (
              <Text numberOfLines={1} style={styles.videoFallbackTitle}>
                {video.name}
              </Text>
            )}
            <Text style={styles.videoFallbackSubtitle}>
              {t('chat:lightbox.videoUnavailable', 'Preview unavailable in player')}
            </Text>
            {Boolean(video.onShareExternal) && (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t('chat:lightbox.openExternal', 'Open externally')}
                onPress={video.onShareExternal}
                style={({ pressed }) => [
                  styles.videoExternalBtn,
                  pressed && { opacity: 0.78 },
                ]}
              >
                <Ionicons name="share-outline" size={16} color="#111113" />
                <Text style={styles.videoExternalBtnText}>
                  {t('chat:lightbox.openExternal', 'Open externally')}
                </Text>
              </Pressable>
            )}
          </View>
        )}
      </View>
    </View>
  );
});

export const BuzzImageLightbox = React.memo(function BuzzImageLightbox({
  source,
  items,
  initialIndex = 0,
  videoItem,
  onClose,
}: BuzzImageLightboxProps) {
  const { t } = useTranslation();
  const insets = useSafeAreaInsets();
  const { width: windowWidth, height: windowHeight } = useWindowDimensions();
  const reduceMotion = useReduceMotion();
  const reduceMotionRef = useRef(reduceMotion);
  reduceMotionRef.current = reduceMotion;

  const resolvedItems = useMemo<ImageSourcePropType[]>(() => {
    if (videoItem) return [];
    if (items && items.length > 0) return items;
    if (source) return [source];
    return [];
  }, [items, source, videoItem]);

  const [cachedItems, setCachedItems] = useState<ImageSourcePropType[]>(resolvedItems);
  const [cachedVideo, setCachedVideo] = useState<LightboxVideoItem | null>(videoItem ?? null);
  const [activeIndex, setActiveIndex] = useState(initialIndex);
  const [zoomed, setZoomed] = useState(false);
  const [sessionId, setSessionId] = useState(0);

  const activeIndexRef = useRef(activeIndex);
  activeIndexRef.current = activeIndex;

  const progress = useSharedValue(0);
  const dragY = useSharedValue(0);
  const closing = useSharedValue(false);
  const windowHeightShared = useSharedValue(windowHeight);
  const reduceMotionShared = useSharedValue(reduceMotion);
  const counterZoomOpacity = useSharedValue(1);

  const closingRef = useRef(false);
  const wasVisibleRef = useRef(false);
  const dragDismissCompletedRef = useRef(false);
  const fallbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const visible = resolvedItems.length > 0 || Boolean(videoItem);

  useEffect(() => {
    windowHeightShared.value = windowHeight;
  }, [windowHeight, windowHeightShared]);

  useEffect(() => {
    reduceMotionShared.value = reduceMotion;
  }, [reduceMotion, reduceMotionShared]);

  useEffect(() => {
    cancelAnimation(counterZoomOpacity);
    const target = zoomed ? 0 : 1;
    if (reduceMotionRef.current) {
      counterZoomOpacity.value = target;
      return;
    }
    counterZoomOpacity.value = withTiming(target, {
      duration: zoomed ? 150 : 180,
      easing: BUZZ_REANIMATED_EASING.sheetEnter,
    });
  }, [counterZoomOpacity, zoomed]);

  const clearFallback = useCallback(() => {
    if (fallbackTimerRef.current) {
      clearTimeout(fallbackTimerRef.current);
      fallbackTimerRef.current = null;
    }
  }, []);

  const finishClose = useCallback(
    (notify: boolean) => {
      clearFallback();
      setZoomed(false);
      setCachedItems([]);
      setCachedVideo(null);
      if (notify) onCloseRef.current();
    },
    [clearFallback],
  );

  const completeDragDismiss = useCallback(() => {
    if (dragDismissCompletedRef.current) return;
    dragDismissCompletedRef.current = true;
    finishClose(true);
  }, [finishClose]);

  const beginDragDismiss = useCallback(
    (isReduceMotion: boolean) => {
      closingRef.current = true;
      clearFallback();
      dragDismissCompletedRef.current = false;
      if (isReduceMotion) {
        dragDismissCompletedRef.current = true;
        finishClose(true);
        return;
      }
      fallbackTimerRef.current = setTimeout(
        completeDragDismiss,
        BUZZ_MOTION.lightbox.exitDurationMs + 90,
      );
    },
    [clearFallback, completeDragDismiss, finishClose],
  );

  const animateIn = useCallback(() => {
    clearFallback();
    closingRef.current = false;
    closing.value = false;
    cancelAnimation(dragY);
    dragY.value = 0;
    cancelAnimation(progress);
    if (reduceMotionRef.current) {
      progress.value = 1;
      return;
    }
    progress.value = 0;
    progress.value = withSpring(1, ENTRANCE_SPRING, (finished) => {
      if (finished) {
        runOnJS(clearFallback)();
      }
    });
    fallbackTimerRef.current = setTimeout(() => {
      if (!closingRef.current) progress.value = 1;
    }, 450);
  }, [clearFallback, closing, dragY, progress]);

  const animateOut = useCallback(
    (notify: boolean, targetDragY = 0) => {
      if (closingRef.current) return;
      closingRef.current = true;
      closing.value = true;
      clearFallback();
      cancelAnimation(progress);
      cancelAnimation(dragY);
      if (reduceMotionRef.current) {
        progress.value = 0;
        dragY.value = 0;
        finishClose(notify);
        return;
      }
      let completed = false;
      const done = () => {
        if (completed) return;
        completed = true;
        finishClose(notify);
      };
      dragY.value = withTiming(targetDragY, {
        duration: BUZZ_MOTION.lightbox.exitDurationMs,
        easing: BUZZ_REANIMATED_EASING.sheetExit,
      });
      progress.value = withTiming(
        0,
        {
          duration: BUZZ_MOTION.lightbox.exitDurationMs,
          easing: BUZZ_REANIMATED_EASING.sheetExit,
        },
        () => {
          runOnJS(done)();
        },
      );
      fallbackTimerRef.current = setTimeout(done, BUZZ_MOTION.lightbox.exitDurationMs + 90);
    },
    [clearFallback, closing, dragY, finishClose, progress],
  );

  useEffect(() => {
    if (visible && !wasVisibleRef.current) {
      wasVisibleRef.current = true;
      const nextIndex = Math.max(0, Math.min(initialIndex, Math.max(0, resolvedItems.length - 1)));
      setCachedItems(resolvedItems);
      setCachedVideo(videoItem ?? null);
      setActiveIndex(nextIndex);
      setZoomed(false);
      setSessionId((prev) => prev + 1);
      counterZoomOpacity.value = 1;
      animateIn();
    } else if (!visible && wasVisibleRef.current) {
      wasVisibleRef.current = false;
      animateOut(false);
    }
  }, [visible, resolvedItems, videoItem, initialIndex, animateIn, animateOut, counterZoomOpacity]);

  useEffect(() => () => clearFallback(), [clearFallback]);

  const handleZoomChange = useCallback((nextZoomed: boolean) => {
    setZoomed((prev) => (prev === nextZoomed ? prev : nextZoomed));
  }, []);

  const handleMomentumScrollEnd = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      if (windowWidth <= 0) return;
      const nextIndex = Math.round(event.nativeEvent.contentOffset.x / windowWidth);
      const clampedIndex = Math.max(0, Math.min(nextIndex, cachedItems.length - 1));
      if (clampedIndex !== activeIndexRef.current) {
        setZoomed(false);
      }
      setActiveIndex(clampedIndex);
    },
    [cachedItems.length, windowWidth],
  );

  const requestClose = useCallback(() => {
    animateOut(true);
  }, [animateOut]);

  const getItemLayout = useCallback(
    (_: ArrayLike<ImageSourcePropType> | null | undefined, index: number) => ({
      length: windowWidth,
      offset: windowWidth * index,
      index,
    }),
    [windowWidth],
  );

  const keyExtractor = useCallback((_: ImageSourcePropType, idx: number) => String(idx), []);

  const flatListExtraData = useMemo(
    () => ({ activeIndex, zoomed, windowWidth, windowHeight, sessionId }),
    [activeIndex, zoomed, windowWidth, windowHeight, sessionId],
  );

  const renderSlideItem = useCallback(
    ({ item, index }: { item: ImageSourcePropType; index: number }) => {
      const isActive = index === activeIndex;
      const imageLabel =
        cachedItems.length > 1
          ? t('common:a11y.lightboxImageOf', {
              defaultValue: 'Image {current} of {total}',
              current: index + 1,
              total: cachedItems.length,
            })
          : t('chat:message.image', 'Image');
      return (
        <ZoomableImageSlide
          source={item}
          imageLabel={imageLabel}
          containerWidth={windowWidth}
          containerHeight={windowHeight}
          isActive={isActive}
          zoomed={isActive && zoomed}
          clipOverflow
          sessionId={sessionId}
          dragY={dragY}
          progress={progress}
          closing={closing}
          windowHeightShared={windowHeightShared}
          reduceMotionShared={reduceMotionShared}
          onZoomChange={handleZoomChange}
          onRequestClose={requestClose}
          onBeginDragDismiss={beginDragDismiss}
          onCompleteDragDismiss={completeDragDismiss}
        />
      );
    },
    [
      activeIndex,
      beginDragDismiss,
      cachedItems.length,
      closing,
      completeDragDismiss,
      dragY,
      handleZoomChange,
      progress,
      reduceMotionShared,
      requestClose,
      sessionId,
      t,
      windowHeight,
      windowHeightShared,
      windowWidth,
      zoomed,
    ],
  );

  const backdropAnimatedStyle = useAnimatedStyle(() => {
    const halfH = Math.max(1, windowHeightShared.value * 0.5);
    const dragFade = interpolate(
      dragY.value,
      [-halfH, 0, halfH],
      [0.15, 1, 0.15],
      Extrapolation.CLAMP,
    );
    const clampedProgress = interpolate(
      progress.value,
      [0, 1],
      [0, 1],
      Extrapolation.CLAMP,
    );
    return {
      opacity: clampedProgress * dragFade,
    };
  });

  const chromeAnimatedStyle = useAnimatedStyle(() => ({
    opacity: interpolate(progress.value, [0, 1], [0, 1], Extrapolation.CLAMP),
  }));

  const counterAnimatedStyle = useAnimatedStyle(() => ({
    opacity:
      interpolate(progress.value, [0, 1], [0, 1], Extrapolation.CLAMP) *
      counterZoomOpacity.value,
  }));

  const galleryAnimatedStyle = useAnimatedStyle(() => {
    const scale = interpolate(
      progress.value,
      [0, 1],
      [BUZZ_MOTION.lightbox.startScale, 1],
    );
    return {
      opacity: interpolate(progress.value, [0, 1], [0, 1], Extrapolation.CLAMP),
      transform: [{ translateY: dragY.value }, { scale }],
    };
  });

  if (!visible && cachedItems.length === 0 && cachedVideo === null) return null;

  const clampedInitial = Math.max(0, Math.min(initialIndex, Math.max(0, cachedItems.length - 1)));
  const singleItem = cachedItems.length === 1 ? cachedItems[0] : null;
  const videoDurationLabel = cachedVideo ? formatVideoDuration(cachedVideo.durationMs) : null;

  return (
    <Modal
      visible={cachedItems.length > 0 || cachedVideo !== null}
      transparent
      statusBarTranslucent
      navigationBarTranslucent
      animationType="none"
      onRequestClose={requestClose}
    >
      <GestureHandlerRootView style={styles.flexOne}>
        <View
          accessibilityViewIsModal
          onAccessibilityEscape={requestClose}
          style={styles.root}
        >
          <Animated.View
            pointerEvents="none"
            style={[StyleSheet.absoluteFill, backdropAnimatedStyle]}
          >
            <BlurView
              intensity={Platform.OS === 'ios' ? 55 : 35}
              tint="dark"
              style={StyleSheet.absoluteFill}
            />
            <View style={[StyleSheet.absoluteFill, styles.backdropScrim]} />
          </Animated.View>
          <Animated.View style={[styles.galleryWrap, galleryAnimatedStyle]}>
            {cachedVideo ? (
              <VideoLightboxStage
                video={cachedVideo}
                windowWidth={windowWidth}
                windowHeight={windowHeight}
                onRequestClose={requestClose}
              />
            ) : singleItem ? (
              <ZoomableImageSlide
                source={singleItem}
                imageLabel={t('chat:message.image', 'Image')}
                containerWidth={windowWidth}
                containerHeight={windowHeight}
                isActive
                zoomed={zoomed}
                clipOverflow={false}
                sessionId={sessionId}
                dragY={dragY}
                progress={progress}
                closing={closing}
                windowHeightShared={windowHeightShared}
                reduceMotionShared={reduceMotionShared}
                onZoomChange={handleZoomChange}
                onRequestClose={requestClose}
                onBeginDragDismiss={beginDragDismiss}
                onCompleteDragDismiss={completeDragDismiss}
              />
            ) : (
              <FlatList
                data={cachedItems}
                horizontal
                pagingEnabled
                directionalLockEnabled
                scrollEnabled={!zoomed}
                showsHorizontalScrollIndicator={false}
                initialScrollIndex={clampedInitial}
                getItemLayout={getItemLayout}
                onMomentumScrollEnd={handleMomentumScrollEnd}
                keyExtractor={keyExtractor}
                extraData={flatListExtraData}
                renderItem={renderSlideItem}
              />
            )}
          </Animated.View>
          {!cachedVideo && cachedItems.length > 1 && (
            <Animated.View
              pointerEvents="none"
              testID="lightbox-counter"
              accessibilityLiveRegion="polite"
              style={[styles.counterWrap, { top: insets.top + 14 }, counterAnimatedStyle]}
            >
              <NavigationGlass
                appearance="dark"
                interactive={false}
                fallbackColor="rgba(255,255,255,0.16)"
              >
                <View style={styles.counterPill}>
                  <Text style={styles.counterText}>
                    {activeIndex + 1} / {cachedItems.length}
                  </Text>
                </View>
              </NavigationGlass>
            </Animated.View>
          )}
          {cachedVideo && Boolean(cachedVideo.name || videoDurationLabel) && (
            <Animated.View
              pointerEvents="none"
              style={[styles.videoMetaWrap, { top: insets.top + 14 }, chromeAnimatedStyle]}
            >
              <NavigationGlass
                appearance="dark"
                interactive={false}
                fallbackColor="rgba(255,255,255,0.16)"
              >
                <View style={styles.videoMetaPill}>
                  {Boolean(cachedVideo.name) && (
                    <Text numberOfLines={1} style={styles.videoMetaTitle}>
                      {cachedVideo.name}
                    </Text>
                  )}
                  {Boolean(videoDurationLabel) && (
                    <Text style={styles.counterText}>{videoDurationLabel}</Text>
                  )}
                </View>
              </NavigationGlass>
            </Animated.View>
          )}
          <Animated.View style={[styles.topRightActions, { top: insets.top + 12 }, chromeAnimatedStyle]}>
            {cachedVideo?.onShareExternal && (
              <NavigationGlass appearance="dark" fallbackColor="rgba(255,255,255,0.18)">
                <Pressable
                  testID="lightbox-share"
                  accessibilityRole="button"
                  accessibilityLabel={t('chat:lightbox.openExternal', 'Open externally')}
                  onPress={cachedVideo.onShareExternal}
                  style={({ pressed }) => [
                    styles.closeBtn,
                    Platform.OS !== 'ios' && { opacity: pressed ? 0.65 : 1 },
                  ]}
                >
                  <Ionicons name="share-outline" size={20} color="#fff" />
                </Pressable>
              </NavigationGlass>
            )}
            <NavigationGlass appearance="dark" fallbackColor="rgba(255,255,255,0.18)">
              <Pressable
                testID="lightbox-close"
                accessibilityRole="button"
                accessibilityLabel={t('common:actions.close')}
                accessibilityHint={
                  cachedVideo
                    ? t('chat:lightbox.closeVideoPreview', 'Close video preview')
                    : t('chat:lightbox.closePreview', 'Close image preview')
                }
                onPress={requestClose}
                style={({ pressed }) => [
                  styles.closeBtn,
                  Platform.OS !== 'ios' && { opacity: pressed ? 0.65 : 1 },
                ]}
              >
                <Ionicons name="close" size={22} color="#fff" />
              </Pressable>
            </NavigationGlass>
          </Animated.View>
        </View>
      </GestureHandlerRootView>
    </Modal>
  );
});

const styles = StyleSheet.create({
  flexOne: {
    flex: 1,
  },
  root: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  backdropScrim: {
    backgroundColor: 'rgba(12, 12, 16, 0.68)',
  },
  counterWrap: {
    position: 'absolute',
    alignSelf: 'center',
    zIndex: 10,
  },
  counterPill: {
    paddingHorizontal: 12,
    paddingVertical: 5,
    borderRadius: 14,
  },
  counterText: {
    color: '#fff',
    fontSize: 13,
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
  },
  videoMetaWrap: {
    position: 'absolute',
    left: 16,
    right: 120,
    alignItems: 'flex-start',
    zIndex: 10,
  },
  videoMetaPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 16,
    maxWidth: '100%',
  },
  videoMetaTitle: {
    color: '#fff',
    fontSize: 13,
    fontWeight: '600',
    flexShrink: 1,
  },
  topRightActions: {
    position: 'absolute',
    right: 16,
    zIndex: 10,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  closeBtn: {
    width: 44,
    height: 44,
    borderRadius: 22,
    alignItems: 'center',
    justifyContent: 'center',
  },
  galleryWrap: {
    width: '100%',
    height: '100%',
    alignItems: 'center',
    justifyContent: 'center',
  },
  videoStage: {
    width: '100%',
    height: '100%',
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 12,
  },
  videoFrame: {
    aspectRatio: 16 / 9,
    borderRadius: buzzRadii.card,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: 'rgba(255,255,255,0.16)',
    backgroundColor: '#0C0C0E',
    overflow: 'hidden',
  },
  videoWebView: {
    flex: 1,
    backgroundColor: '#0C0C0E',
  },
  videoFallback: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 20,
    gap: 10,
    backgroundColor: '#0C0C0E',
  },
  videoFallbackIconRing: {
    width: 52,
    height: 52,
    borderRadius: 26,
    backgroundColor: 'rgba(244, 244, 246, 0.12)',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: 'rgba(244, 244, 246, 0.22)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  videoFallbackTitle: {
    color: '#F4F4F6',
    fontSize: 14,
    fontWeight: '600',
    maxWidth: '90%',
  },
  videoFallbackSubtitle: {
    color: 'rgba(244, 244, 246, 0.72)',
    fontSize: 13,
    textAlign: 'center',
  },
  videoExternalBtn: {
    minHeight: 44,
    marginTop: 4,
    paddingHorizontal: 16,
    borderRadius: buzzRadii.pill,
    backgroundColor: '#F4F4F5',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
  },
  videoExternalBtnText: {
    color: '#111113',
    fontSize: 13.5,
    fontWeight: '600',
  },
  slide: {
    alignItems: 'center',
    justifyContent: 'center',
  },
  slideClipped: {
    overflow: 'hidden',
  },
  zoomSurface: {
    width: '100%',
    height: '100%',
    alignItems: 'center',
    justifyContent: 'center',
  },
  imageStage: {
    width: '100%',
    height: '100%',
  },
  fullImage: {
    width: '100%',
    height: '100%',
  },
});
