import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import React, { useCallback, useEffect, useMemo, useRef } from 'react';
import { StyleSheet, View } from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import Animated, {
  Extrapolation,
  interpolate,
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  type SharedValue,
} from 'react-native-reanimated';
import { BUZZ_MOTION, rubberBandDistance, useReduceMotion } from '../theme/motion';
import { useBuzzTheme } from '../theme/ThemeProvider';

const { threshold, maxDistance, springBack } = BUZZ_MOTION.swipeReply;

export interface SwipeReplyProps {
  onReply?: () => void;
  /** When true (e.g. horizontal scrolling inside a Markdown table), suppresses swipe-to-reply. */
  blockSwipeRef?: React.MutableRefObject<boolean>;
  /** Optional UI-thread SharedValue mirror of blockSwipeRef for zero-bridge suppression. */
  blockSwipeShared?: SharedValue<boolean>;
  children: React.ReactNode;
}

export const SwipeReply = React.memo(function SwipeReply({
  onReply,
  blockSwipeRef,
  blockSwipeShared,
  children,
}: SwipeReplyProps) {
  const { colors } = useBuzzTheme();
  const reduceMotion = useReduceMotion();
  const offset = useSharedValue(0);
  const armed = useSharedValue(false);
  const blocked = useSharedValue(false);
  const reduceMotionShared = useSharedValue(reduceMotion);

  useEffect(() => {
    reduceMotionShared.value = reduceMotion;
  }, [reduceMotion, reduceMotionShared]);

  const onReplyRef = useRef(onReply);
  onReplyRef.current = onReply;
  const blockSwipeRefLatest = useRef(blockSwipeRef);
  blockSwipeRefLatest.current = blockSwipeRef;

  const hasReply = Boolean(onReply);
  const hasBlockSwipeRef = Boolean(blockSwipeRef);

  const syncBlockSwipe = useCallback(() => {
    blocked.value = Boolean(blockSwipeRefLatest.current?.current);
  }, [blocked]);

  const triggerHaptic = useCallback(() => {
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
  }, []);

  const triggerReply = useCallback(() => {
    if (blockSwipeRefLatest.current?.current) return;
    onReplyRef.current?.();
  }, []);

  const gesture = useMemo(
    () =>
      Gesture.Pan()
        .enabled(hasReply)
        .activeOffsetX(-14)
        .failOffsetY([-12, 12])
        .onBegin(() => {
          if (blockSwipeShared) {
            blocked.value = blockSwipeShared.value;
          } else if (hasBlockSwipeRef) {
            runOnJS(syncBlockSwipe)();
          }
        })
        .onStart(() => {
          if (blockSwipeShared) {
            blocked.value = blockSwipeShared.value;
          } else if (hasBlockSwipeRef) {
            runOnJS(syncBlockSwipe)();
          }
        })
        .onUpdate(({ translationX }) => {
          const isBlocked = blockSwipeShared ? blockSwipeShared.value : blocked.value;
          if (isBlocked) {
            armed.value = false;
            offset.value = 0;
            return;
          }
          const pull = Math.max(0, -translationX);
          const damped = rubberBandDistance(pull, threshold, maxDistance);
          offset.value = -damped;
          const isNowArmed = pull >= threshold;
          if (isNowArmed && !armed.value) {
            runOnJS(triggerHaptic)();
          }
          armed.value = isNowArmed;
        })
        .onEnd((_, success) => {
          const isBlocked = blockSwipeShared ? blockSwipeShared.value : blocked.value;
          if (success && armed.value && !isBlocked) {
            runOnJS(triggerReply)();
          }
        })
        .onFinalize(() => {
          armed.value = false;
          blocked.value = false;
          offset.value = reduceMotionShared.value ? 0 : withSpring(0, springBack);
        }),
    [
      armed,
      blocked,
      blockSwipeShared,
      hasBlockSwipeRef,
      hasReply,
      offset,
      reduceMotionShared,
      syncBlockSwipe,
      triggerHaptic,
      triggerReply,
    ],
  );

  const iconAnimatedStyle = useAnimatedStyle(() => {
    const opacity = interpolate(
      offset.value,
      [-threshold, -10, 0],
      [1, 0.25, 0],
      Extrapolation.CLAMP,
    );
    const scale = reduceMotionShared.value
      ? 1
      : interpolate(
          offset.value,
          [-maxDistance, -threshold, -16, 0],
          [1.14, 1.06, 0.78, 0.65],
          Extrapolation.CLAMP,
        );
    return {
      opacity,
      transform: [{ scale }],
    };
  });

  const contentAnimatedStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: offset.value }],
  }));

  return (
    <View>
      <Animated.View
        pointerEvents="none"
        style={[styles.icon, iconAnimatedStyle]}
      >
        <Ionicons name="arrow-undo" size={22} color={colors.onSurfaceVariant} />
      </Animated.View>
      <GestureDetector gesture={gesture}>
        <Animated.View style={contentAnimatedStyle}>{children}</Animated.View>
      </GestureDetector>
    </View>
  );
});

const styles = StyleSheet.create({
  icon: { position: 'absolute', right: 18, top: '40%' },
});
