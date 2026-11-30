import { Ionicons } from '@expo/vector-icons';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Animated,
  Image,
  Modal,
  PanResponder,
  Pressable,
  StyleSheet,
  View,
  type ImageSourcePropType,
  useWindowDimensions,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { BUZZ_EASING, BUZZ_MOTION, shouldDismissSheet, useReduceMotion } from '../theme/motion';

interface BuzzImageLightboxProps {
  source: ImageSourcePropType | null;
  onClose: () => void;
}

export function BuzzImageLightbox({ source, onClose }: BuzzImageLightboxProps) {
  const insets = useSafeAreaInsets();
  const { height: windowHeight } = useWindowDimensions();
  const reduceMotion = useReduceMotion();
  const [cachedSource, setCachedSource] = useState<ImageSourcePropType | null>(source);
  const progress = useRef(new Animated.Value(0)).current;
  const dragY = useRef(new Animated.Value(0)).current;
  const closingRef = useRef(false);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const visible = Boolean(source);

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
        setCachedSource(null);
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
        setCachedSource(null);
        if (notify) onCloseRef.current();
      });
    },
    [dragY, progress, reduceMotion],
  );

  useEffect(() => {
    if (source) {
      setCachedSource(source);
      animateIn();
    } else if (cachedSource) {
      animateOut(false);
    }
  }, [source, cachedSource, animateIn, animateOut]);

  const panResponder = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => false,
        onMoveShouldSetPanResponder: (_, g) => Math.abs(g.dy) > 10 && Math.abs(g.dy) > Math.abs(g.dx),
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

  if (!cachedSource && !visible) return null;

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

  return (
    <Modal
      visible={Boolean(cachedSource)}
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
        {cachedSource && (
          <Animated.View
            {...panResponder.panHandlers}
            style={[
              styles.imageWrap,
              {
                opacity: progress,
                transform: [{ translateY: dragY }, { scale }],
              },
            ]}
          >
            <Image source={cachedSource} style={styles.fullImage} resizeMode="contain" />
          </Animated.View>
        )}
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
  imageWrap: {
    width: '94%',
    height: '82%',
    alignItems: 'center',
    justifyContent: 'center',
  },
  fullImage: {
    width: '100%',
    height: '100%',
  },
});
