import { Ionicons } from '@expo/vector-icons';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Animated,
  Image,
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
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { BUZZ_EASING, BUZZ_MOTION, shouldDismissSheet, useReduceMotion } from '../theme/motion';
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

export function BuzzImageLightbox({
  source,
  items,
  initialIndex = 0,
  onClose,
}: BuzzImageLightboxProps) {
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
  const progress = useRef(new Animated.Value(0)).current;
  const dragY = useRef(new Animated.Value(0)).current;
  const closingRef = useRef(false);
  const wasVisibleRef = useRef(false);
  const fallbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const visible = resolvedItems.length > 0;

  const clearFallback = useCallback(() => {
    if (fallbackTimerRef.current) {
      clearTimeout(fallbackTimerRef.current);
      fallbackTimerRef.current = null;
    }
  }, []);

  const animateIn = useCallback(() => {
    clearFallback();
    closingRef.current = false;
    dragY.setValue(0);
    if (reduceMotionRef.current) {
      progress.stopAnimation();
      progress.setValue(1);
      return;
    }
    progress.stopAnimation();
    progress.setValue(0);
    Animated.timing(progress, {
      toValue: 1,
      duration: BUZZ_MOTION.lightbox.enterDurationMs,
      easing: BUZZ_EASING.sheetEnter,
      useNativeDriver: true,
    }).start(({ finished }) => {
      clearFallback();
      if (finished && !closingRef.current) progress.setValue(1);
    });
    fallbackTimerRef.current = setTimeout(() => {
      if (!closingRef.current) progress.setValue(1);
    }, BUZZ_MOTION.lightbox.enterDurationMs + 90);
  }, [clearFallback, dragY, progress]);

  const animateOut = useCallback(
    (notify: boolean, targetDragY = 0) => {
      if (closingRef.current) return;
      closingRef.current = true;
      clearFallback();
      if (reduceMotionRef.current) {
        progress.stopAnimation();
        progress.setValue(0);
        dragY.setValue(0);
        setCachedItems([]);
        if (notify) onCloseRef.current();
        return;
      }
      let completed = false;
      const done = () => {
        if (completed) return;
        completed = true;
        clearFallback();
        setCachedItems([]);
        if (notify) onCloseRef.current();
      };
      Animated.parallel([
        Animated.timing(progress, {
          toValue: 0,
          duration: BUZZ_MOTION.lightbox.exitDurationMs,
          easing: BUZZ_EASING.sheetExit,
          useNativeDriver: true,
        }),
        Animated.timing(dragY, {
          toValue: targetDragY,
          duration: BUZZ_MOTION.lightbox.exitDurationMs,
          easing: BUZZ_EASING.sheetExit,
          useNativeDriver: true,
        }),
      ]).start(done);
      fallbackTimerRef.current = setTimeout(done, BUZZ_MOTION.lightbox.exitDurationMs + 90);
    },
    [clearFallback, dragY, progress],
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

  // Native RNGH vertical pan wins cleanly over the horizontal gallery FlatList.
  const dismissPan = useMemo(
    () =>
      Gesture.Pan()
        .runOnJS(true)
        .activeOffsetY([-12, 12])
        .failOffsetX([-18, 18])
        .onUpdate(({ translationY }) => {
          dragY.setValue(translationY);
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
            animateOut(true, translationY >= 0 ? windowHeight * 0.55 : -windowHeight * 0.55);
          } else {
            Animated.spring(dragY, {
              toValue: 0,
              ...BUZZ_MOTION.sheet.springBack,
              useNativeDriver: true,
            }).start();
          }
        })
        .onFinalize((_, success) => {
          if (!success && !closingRef.current) {
            Animated.spring(dragY, {
              toValue: 0,
              ...BUZZ_MOTION.sheet.springBack,
              useNativeDriver: true,
            }).start();
          }
        }),
    [animateOut, dragY, windowHeight],
  );

  const handleMomentumScrollEnd = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      if (windowWidth <= 0) return;
      const nextIndex = Math.round(event.nativeEvent.contentOffset.x / windowWidth);
      setActiveIndex(Math.max(0, Math.min(nextIndex, cachedItems.length - 1)));
    },
    [cachedItems.length, windowWidth],
  );

  if (!cachedItems.length && !visible) return null;

  const scale = progress.interpolate({
    inputRange: [0, 1],
    outputRange: [BUZZ_MOTION.lightbox.startScale, 1],
  });

  const dragFade = dragY.interpolate({
    inputRange: [-windowHeight * 0.5, 0, windowHeight * 0.5],
    outputRange: [0.15, 1, 0.15],
    extrapolate: 'clamp',
  });

  const backdropOpacity = Animated.multiply(progress, dragFade);
  const clampedInitial = Math.max(0, Math.min(initialIndex, Math.max(0, cachedItems.length - 1)));

  return (
    <Modal
      visible={cachedItems.length > 0}
      transparent
      statusBarTranslucent
      navigationBarTranslucent
      animationType="none"
      onRequestClose={() => animateOut(true)}
    >
      <GestureHandlerRootView style={styles.flexOne}>
        <View style={[styles.root, { paddingTop: insets.top, paddingBottom: insets.bottom }]}>
          <Animated.View
            pointerEvents="none"
            style={[StyleSheet.absoluteFill, styles.backdrop, { opacity: backdropOpacity }]}
          />
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="关闭图片预览"
            style={StyleSheet.absoluteFill}
            onPress={() => animateOut(true)}
          />
          {cachedItems.length > 1 && (
            <Animated.View
              pointerEvents="none"
              testID="lightbox-counter"
              style={[styles.counterPill, { top: insets.top + 14, opacity: progress }]}
            >
              <Text style={styles.counterText}>
                {activeIndex + 1} / {cachedItems.length}
              </Text>
            </Animated.View>
          )}
          <Animated.View style={[styles.closeWrap, { top: insets.top + 12, opacity: progress }]}>
            <NavigationGlass appearance="dark" fallbackColor="rgba(255,255,255,0.18)">
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="关闭"
                onPress={() => animateOut(true)}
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
            <Animated.View
              style={[
                styles.galleryWrap,
                {
                  opacity: progress,
                  transform: [{ translateY: dragY }, { scale }],
                },
              ]}
            >
              {cachedItems.length === 1 ? (
                <View style={[styles.slide, { width: windowWidth }]}>
                  <Image source={cachedItems[0]} style={styles.fullImage} resizeMode="contain" />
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
                      <Image source={item} style={styles.fullImage} resizeMode="contain" />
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
}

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
