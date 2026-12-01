import { Ionicons } from '@expo/vector-icons';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Animated,
  FlatList,
  Image,
  Modal,
  PanResponder,
  Pressable,
  StyleSheet,
  Text,
  View,
  type ImageSourcePropType,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  useWindowDimensions,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { BUZZ_EASING, BUZZ_MOTION, shouldDismissSheet, useReduceMotion } from '../theme/motion';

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
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const visible = resolvedItems.length > 0;

  const animateIn = useCallback(() => {
    closingRef.current = false;
    dragY.setValue(0);
    if (reduceMotion) {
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
    }).start();
  }, [dragY, progress, reduceMotion]);

  const animateOut = useCallback(
    (notify: boolean, targetDragY = 0) => {
      if (closingRef.current) return;
      closingRef.current = true;
      if (reduceMotion) {
        progress.setValue(0);
        dragY.setValue(0);
        setCachedItems([]);
        if (notify) onCloseRef.current();
        return;
      }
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
      ]).start(() => {
        setCachedItems([]);
        if (notify) onCloseRef.current();
      });
    },
    [dragY, progress, reduceMotion],
  );

  useEffect(() => {
    if (resolvedItems.length > 0) {
      setCachedItems(resolvedItems);
      setActiveIndex(Math.max(0, Math.min(initialIndex, resolvedItems.length - 1)));
      animateIn();
    } else if (cachedItems.length > 0) {
      animateOut(false);
    }
  }, [resolvedItems, initialIndex, cachedItems.length, animateIn, animateOut]);

  const panResponder = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => false,
        onStartShouldSetPanResponderCapture: () => false,
        onMoveShouldSetPanResponder: (_, g) =>
          Math.abs(g.dy) > 10 && Math.abs(g.dy) > Math.abs(g.dx) * 1.2,
        onMoveShouldSetPanResponderCapture: (_, g) =>
          Math.abs(g.dy) > 12 && Math.abs(g.dy) > Math.abs(g.dx) * 1.35,
        onPanResponderMove: (_, g) => {
          dragY.setValue(g.dy);
        },
        onPanResponderRelease: (_, g) => {
          const absDy = Math.abs(g.dy);
          const absVy = Math.abs(g.vy);
          if (
            shouldDismissSheet(
              absDy,
              absVy,
              BUZZ_MOTION.lightbox.dismissDistance,
              BUZZ_MOTION.lightbox.dismissVelocity,
            )
          ) {
            animateOut(true, g.dy >= 0 ? windowHeight * 0.55 : -windowHeight * 0.55);
          } else {
            Animated.spring(dragY, {
              toValue: 0,
              ...BUZZ_MOTION.sheet.springBack,
              useNativeDriver: true,
            }).start();
          }
        },
        onPanResponderTerminate: () => {
          Animated.spring(dragY, {
            toValue: 0,
            ...BUZZ_MOTION.sheet.springBack,
            useNativeDriver: true,
          }).start();
        },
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
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="关闭"
            onPress={() => animateOut(true)}
            style={({ pressed }) => [styles.closeBtn, { opacity: pressed ? 0.65 : 1 }]}
          >
            <Ionicons name="close" size={22} color="#fff" />
          </Pressable>
        </Animated.View>
        <Animated.View
          {...panResponder.panHandlers}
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
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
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
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: 'rgba(255,255,255,0.18)',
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
