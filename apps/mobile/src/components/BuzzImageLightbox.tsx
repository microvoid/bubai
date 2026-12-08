import { Ionicons } from '@expo/vector-icons';
import { Image as ExpoImage, type ImageSource as ExpoImageSource } from 'expo-image';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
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
  withSpring,
  withTiming,
} from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  BUZZ_MOTION,
  BUZZ_REANIMATED_EASING,
  shouldDismissSheet,
  useReduceMotion,
} from '../theme/motion';
import { NavigationGlass } from './NavigationGlass';

interface BuzzImageLightboxProps {
  /** Single image convenience prop (kept for backward compatibility). */
  source?: ImageSourcePropType | null;
  /** Multi-image gallery items for horizontal paging. */
  items?: ImageSourcePropType[] | null;
  /** Initial page index when rendering `items`. */
  initialIndex?: number;
  onClose: () => void;
}

export const BuzzImageLightbox = React.memo(function BuzzImageLightbox({
  source,
  items,
  initialIndex = 0,
  onClose,
}: BuzzImageLightboxProps) {
  const { t } = useTranslation();
  const insets = useSafeAreaInsets();
  const { width: windowWidth, height: windowHeight } = useWindowDimensions();
  const reduceMotion = useReduceMotion();
  const reduceMotionRef = useRef(reduceMotion);
  reduceMotionRef.current = reduceMotion;

  const resolvedItems = useMemo<ImageSourcePropType[]>(() => {
    if (items && items.length > 0) return items;
    if (source) return [source];
    return [];
  }, [items, source]);

  const [cachedItems, setCachedItems] = useState<ImageSourcePropType[]>(resolvedItems);
  const [activeIndex, setActiveIndex] = useState(initialIndex);

  const progress = useSharedValue(0);
  const dragY = useSharedValue(0);
  const closing = useSharedValue(false);
  const windowHeightShared = useSharedValue(windowHeight);
  const reduceMotionShared = useSharedValue(reduceMotion);

  const closingRef = useRef(false);
  const wasVisibleRef = useRef(false);
  const dragDismissCompletedRef = useRef(false);
  const fallbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const visible = resolvedItems.length > 0;

  useEffect(() => {
    windowHeightShared.value = windowHeight;
  }, [windowHeight, windowHeightShared]);

  useEffect(() => {
    reduceMotionShared.value = reduceMotion;
  }, [reduceMotion, reduceMotionShared]);

  const clearFallback = useCallback(() => {
    if (fallbackTimerRef.current) {
      clearTimeout(fallbackTimerRef.current);
      fallbackTimerRef.current = null;
    }
  }, []);

  const finishClose = useCallback(
    (notify: boolean) => {
      clearFallback();
      setCachedItems([]);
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
    progress.value = withTiming(
      1,
      {
        duration: BUZZ_MOTION.lightbox.enterDurationMs,
        easing: BUZZ_REANIMATED_EASING.sheetEnter,
      },
      (finished) => {
        if (finished) {
          runOnJS(clearFallback)();
        }
      },
    );
    fallbackTimerRef.current = setTimeout(() => {
      if (!closingRef.current) progress.value = 1;
    }, BUZZ_MOTION.lightbox.enterDurationMs + 90);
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
      setCachedItems(resolvedItems);
      setActiveIndex(Math.max(0, Math.min(initialIndex, resolvedItems.length - 1)));
      animateIn();
    } else if (!visible && wasVisibleRef.current) {
      wasVisibleRef.current = false;
      animateOut(false);
    }
  }, [visible, resolvedItems, initialIndex, animateIn, animateOut]);

  useEffect(() => () => clearFallback(), [clearFallback]);

  // Native RNGH vertical pan on 120Hz UI thread; wins cleanly over horizontal gallery FlatList.
  const dismissPan = useMemo(
    () =>
      Gesture.Pan()
        .activeOffsetY([-12, 12])
        .failOffsetX([-18, 18])
        .onUpdate(({ translationY }) => {
          dragY.value = translationY;
        })
        .onEnd(({ translationY, velocityY }) => {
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
            runOnJS(beginDragDismiss)(isReduceMotion);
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
                  runOnJS(completeDragDismiss)();
                },
              );
            }
          } else {
            dragY.value = withSpring(0, BUZZ_MOTION.sheet.springBack);
          }
        })
        .onFinalize((_, success) => {
          if (!success && !closing.value) {
            dragY.value = withSpring(0, BUZZ_MOTION.sheet.springBack);
          }
        }),
    [
      beginDragDismiss,
      closing,
      completeDragDismiss,
      dragY,
      progress,
      reduceMotionShared,
      windowHeightShared,
    ],
  );

  const handleMomentumScrollEnd = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      if (windowWidth <= 0) return;
      const nextIndex = Math.round(event.nativeEvent.contentOffset.x / windowWidth);
      setActiveIndex(Math.max(0, Math.min(nextIndex, cachedItems.length - 1)));
    },
    [cachedItems.length, windowWidth],
  );

  const requestClose = useCallback(() => {
    animateOut(true);
  }, [animateOut]);

  const backdropAnimatedStyle = useAnimatedStyle(() => {
    const halfH = Math.max(1, windowHeightShared.value * 0.5);
    const dragFade = interpolate(
      dragY.value,
      [-halfH, 0, halfH],
      [0.15, 1, 0.15],
      Extrapolation.CLAMP,
    );
    return {
      opacity: progress.value * dragFade,
    };
  });

  const chromeAnimatedStyle = useAnimatedStyle(() => ({
    opacity: progress.value,
  }));

  const galleryAnimatedStyle = useAnimatedStyle(() => {
    const scale = interpolate(
      progress.value,
      [0, 1],
      [BUZZ_MOTION.lightbox.startScale, 1],
    );
    return {
      opacity: progress.value,
      transform: [{ translateY: dragY.value }, { scale }],
    };
  });

  if (!visible && cachedItems.length === 0) return null;

  const clampedInitial = Math.max(0, Math.min(initialIndex, Math.max(0, cachedItems.length - 1)));

  return (
    <Modal
      visible={cachedItems.length > 0}
      transparent
      statusBarTranslucent
      navigationBarTranslucent
      animationType="none"
      onRequestClose={requestClose}
    >
      <GestureHandlerRootView style={styles.flexOne}>
        <View style={[styles.root, { paddingTop: insets.top, paddingBottom: insets.bottom }]}>
          <Animated.View
            pointerEvents="none"
            style={[StyleSheet.absoluteFill, styles.backdrop, backdropAnimatedStyle]}
          />
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t('chat:lightbox.closePreview', 'Close image preview')}
            style={StyleSheet.absoluteFill}
            onPress={requestClose}
          />
          {cachedItems.length > 1 && (
            <Animated.View
              pointerEvents="none"
              testID="lightbox-counter"
              style={[styles.counterPill, { top: insets.top + 14 }, chromeAnimatedStyle]}
            >
              <Text style={styles.counterText}>
                {activeIndex + 1} / {cachedItems.length}
              </Text>
            </Animated.View>
          )}
          <Animated.View style={[styles.closeWrap, { top: insets.top + 12 }, chromeAnimatedStyle]}>
            <NavigationGlass appearance="dark" fallbackColor="rgba(255,255,255,0.18)">
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t('common:actions.close')}
                hitSlop={6}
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
          <GestureDetector gesture={dismissPan}>
            <Animated.View style={[styles.galleryWrap, galleryAnimatedStyle]}>
              {cachedItems.length === 1 ? (
                <View style={[styles.slide, { width: windowWidth }]}>
                  <ExpoImage
                    source={cachedItems[0] as ExpoImageSource}
                    style={styles.fullImage}
                    contentFit="contain"
                    cachePolicy="memory-disk"
                    transition={120}
                  />
                </View>
              ) : (
                <FlatList
                  data={cachedItems}
                  horizontal
                  pagingEnabled
                  showsHorizontalScrollIndicator={false}
                  initialScrollIndex={clampedInitial}
                  getItemLayout={(_, index) => ({
                    length: windowWidth,
                    offset: windowWidth * index,
                    index,
                  })}
                  onMomentumScrollEnd={handleMomentumScrollEnd}
                  keyExtractor={(_, idx) => String(idx)}
                  renderItem={({ item }) => (
                    <View style={[styles.slide, { width: windowWidth }]}>
                      <ExpoImage
                        source={item as ExpoImageSource}
                        style={styles.fullImage}
                        contentFit="contain"
                        cachePolicy="memory-disk"
                        transition={120}
                      />
                    </View>
                  )}
                />
              )}
            </Animated.View>
          </GestureDetector>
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
  backdrop: {
    backgroundColor: 'rgba(0,0,0,0.94)',
  },
  counterPill: {
    position: 'absolute',
    alignSelf: 'center',
    zIndex: 10,
    paddingHorizontal: 12,
    paddingVertical: 5,
    borderRadius: 14,
    backgroundColor: 'rgba(255,255,255,0.16)',
  },
  counterText: {
    color: '#fff',
    fontSize: 13,
    fontWeight: '600',
  },
  closeWrap: {
    position: 'absolute',
    right: 16,
    zIndex: 10,
  },
  closeBtn: {
    width: 40,
    height: 40,
    borderRadius: 20,
    alignItems: 'center',
    justifyContent: 'center',
  },
  galleryWrap: {
    width: '100%',
    height: '82%',
    alignItems: 'center',
    justifyContent: 'center',
  },
  slide: {
    height: '100%',
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 12,
  },
  fullImage: {
    width: '100%',
    height: '100%',
  },
});
