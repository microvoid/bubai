import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import React, { useRef } from 'react';
import { Animated, StyleSheet, View } from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import { BUZZ_MOTION, rubberBandDistance } from '../theme/motion';
import { useBuzzTheme } from '../theme/ThemeProvider';

const { threshold, maxDistance, springBack } = BUZZ_MOTION.swipeReply;

export function SwipeReply({
  onReply,
  blockSwipeRef,
  children,
}: {
  onReply?: () => void;
  /** When true (e.g. horizontal scrolling inside a Markdown table), suppresses swipe-to-reply. */
  blockSwipeRef?: React.MutableRefObject<boolean>;
  children: React.ReactNode;
}) {
  const { colors } = useBuzzTheme();
  const offset = useRef(new Animated.Value(0)).current;
  const armed = useRef(false);

  const gesture = Gesture.Pan()
    .enabled(Boolean(onReply))
    .runOnJS(true)
    .activeOffsetX(-14)
    .failOffsetY([-12, 12])
    .onUpdate(({ translationX }) => {
      if (blockSwipeRef?.current) {
        armed.current = false;
        offset.setValue(0);
        return;
      }
      const pull = Math.max(0, -translationX);
      const damped = rubberBandDistance(pull, threshold, maxDistance);
      offset.setValue(-damped);
      const isNowArmed = pull >= threshold;
      if (isNowArmed && !armed.current) {
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
      }
      armed.current = isNowArmed;
    })
    .onEnd((_, success) => {
      if (success && armed.current && !blockSwipeRef?.current) onReply?.();
    })
    .onFinalize(() => {
      armed.current = false;
      Animated.spring(offset, {
        toValue: 0,
        ...springBack,
        useNativeDriver: true,
      }).start();
    });

  const iconOpacity = offset.interpolate({
    inputRange: [-threshold, -10, 0],
    outputRange: [1, 0.25, 0],
    extrapolate: 'clamp',
  });

  const iconScale = offset.interpolate({
    inputRange: [-maxDistance, -threshold, -16, 0],
    outputRange: [1.14, 1.06, 0.78, 0.65],
    extrapolate: 'clamp',
  });

  return (
    <View>
      <Animated.View
        pointerEvents="none"
        style={[
          styles.icon,
          {
            opacity: iconOpacity,
            transform: [{ scale: iconScale }],
          },
        ]}
      >
        <Ionicons name="arrow-undo" size={22} color={colors.onSurfaceVariant} />
      </Animated.View>
      <GestureDetector gesture={gesture}>
        <Animated.View style={{ transform: [{ translateX: offset }] }}>{children}</Animated.View>
      </GestureDetector>
    </View>
  );
}

const styles = StyleSheet.create({
  icon: { position: 'absolute', right: 18, top: '40%' },
});
