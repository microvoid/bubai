import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Animated,
  KeyboardAvoidingView,
  Modal,
  PanResponder,
  Platform,
  Pressable,
  StyleSheet,
  View,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type StyleProp,
  type ViewStyle,
  useWindowDimensions,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  BUZZ_EASING,
  BUZZ_MOTION,
  mapSheetDragOffset,
  shouldDismissSheet,
  useReduceMotion,
} from '../theme/motion';
import { useBuzzTheme } from '../theme/ThemeProvider';

export interface BuzzBottomSheetProps {
  /** Whether the sheet is open. */
  visible: boolean;
  /** Called when the user dismisses the sheet (after exit animation finishes). */
  onClose: () => void;
  /** Called after the modal has completely finished exiting and unmounted. */
  onDismissed?: () => void;
  /**
   * 'modal' wraps in a transparent RN Modal (default).
   * 'embedded' renders directly inside an existing transparentModal route.
   */
  mode?: 'modal' | 'embedded';
  /** Accessibility label for the scrim dismiss target. */
  backdropLabel?: string;
  /** Optional testID applied to the sheet surface container. */
  testID?: string;
  /** Show the top drag handle bar. Defaults to true. */
  showHandle?: boolean;
  /** Allow dragging down to dismiss. Defaults to true. */
  enableDrag?: boolean;
  /**
   * Allow starting drag-to-dismiss anywhere on the sheet when content is at top.
   * Defaults to true so sheets feel naturally draggable from both handle and body.
   */
  dragAnywhere?: boolean;
  /** Optional ref tracking inner ScrollView vertical offset (px). Drag-from-body activates only when <= 2. */
  scrollOffsetRef?: React.MutableRefObject<number>;
  /** Wrap content in KeyboardAvoidingView (iOS padding). Defaults to false. */
  keyboardAvoiding?: boolean;
  /** Custom sheet surface background color (defaults to theme surface). */
  surfaceColor?: string;
  /** Additional style for the sheet surface container. */
  sheetStyle?: StyleProp<ViewStyle>;
  /** Extra bottom padding in addition to safe area bottom inset. Defaults to 8. */
  bottomPadding?: number;
  /** Optional header slot rendered inside the drag-handle zone (e.g. close button / title bar). */
  header?: React.ReactNode;
  children: React.ReactNode;
}

/**
 * Helper to bind a ScrollView's vertical scroll offset to a BuzzBottomSheet scrollOffsetRef.
 */
export function useSheetScrollOffset() {
  const scrollOffsetRef = useRef(0);
  const onScroll = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    scrollOffsetRef.current = event.nativeEvent.contentOffset.y;
  }, []);
  return { scrollOffsetRef, onScroll, scrollEventThrottle: 16 as const };
}

export function BuzzBottomSheet({
  visible,
  onClose,
  onDismissed,
  mode = 'modal',
  backdropLabel = '关闭弹窗',
  testID,
  showHandle = true,
  enableDrag = true,
  dragAnywhere = true,
  scrollOffsetRef,
  keyboardAvoiding = false,
  surfaceColor,
  sheetStyle,
  bottomPadding = 8,
  header,
  children,
}: BuzzBottomSheetProps) {
  const { colors } = useBuzzTheme();
  const insets = useSafeAreaInsets();
  const { height: windowHeight } = useWindowDimensions();
  const reduceMotion = useReduceMotion();
  const reduceMotionRef = useRef(reduceMotion);
  reduceMotionRef.current = reduceMotion;

  const [mounted, setMounted] = useState(visible);
  const progress = useRef(new Animated.Value(visible && reduceMotion ? 1 : 0)).current;
  const dragY = useRef(new Animated.Value(0)).current;
  const closingRef = useRef(false);
  const wasVisibleRef = useRef(false);
  const fallbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const onDismissedRef = useRef(onDismissed);
  onDismissedRef.current = onDismissed;

  const offscreenY = Math.max(windowHeight * 0.7, 420);

  const clearFallbackTimer = useCallback(() => {
    if (fallbackTimerRef.current) {
      clearTimeout(fallbackTimerRef.current);
      fallbackTimerRef.current = null;
    }
  }, []);

  const finishClose = useCallback(
    (notifyClose: boolean) => {
      clearFallbackTimer();
      setMounted(false);
      if (notifyClose) onCloseRef.current();
      onDismissedRef.current?.();
    },
    [clearFallbackTimer],
  );

  const animateIn = useCallback(() => {
    clearFallbackTimer();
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
      duration: BUZZ_MOTION.sheet.enterDurationMs,
      easing: BUZZ_EASING.sheetEnter,
      useNativeDriver: true,
    }).start(({ finished }) => {
      clearFallbackTimer();
      if (finished && !closingRef.current) {
        progress.setValue(1);
      }
    });
    // Safety net for Android when system animator duration scale is 0.
    fallbackTimerRef.current = setTimeout(() => {
      if (!closingRef.current) {
        progress.setValue(1);
      }
    }, BUZZ_MOTION.sheet.enterDurationMs + 90);
  }, [clearFallbackTimer, dragY, progress]);

  const animateOut = useCallback(
    (notifyClose: boolean) => {
      if (closingRef.current) return;
      closingRef.current = true;
      clearFallbackTimer();
      if (reduceMotionRef.current) {
        progress.stopAnimation();
        progress.setValue(0);
        dragY.setValue(0);
        finishClose(notifyClose);
        return;
      }
      progress.stopAnimation();
      let completed = false;
      const done = () => {
        if (completed) return;
        completed = true;
        finishClose(notifyClose);
      };
      Animated.parallel([
        Animated.timing(progress, {
          toValue: 0,
          duration: BUZZ_MOTION.sheet.exitDurationMs,
          easing: BUZZ_EASING.sheetExit,
          useNativeDriver: true,
        }),
        Animated.timing(dragY, {
          toValue: 0,
          duration: BUZZ_MOTION.sheet.exitDurationMs,
          easing: BUZZ_EASING.sheetExit,
          useNativeDriver: true,
        }),
      ]).start(done);
      fallbackTimerRef.current = setTimeout(done, BUZZ_MOTION.sheet.exitDurationMs + 90);
    },
    [clearFallbackTimer, dragY, finishClose, progress],
  );

  // If reduceMotion turns on while visible, snap open immediately.
  useEffect(() => {
    if (reduceMotion && visible && !closingRef.current) {
      clearFallbackTimer();
      progress.stopAnimation();
      progress.setValue(1);
    }
  }, [clearFallbackTimer, progress, reduceMotion, visible]);

  useEffect(() => {
    if (visible && !wasVisibleRef.current) {
      wasVisibleRef.current = true;
      setMounted(true);
      animateIn();
    } else if (!visible && wasVisibleRef.current) {
      wasVisibleRef.current = false;
      animateOut(false);
    }
  }, [visible, animateIn, animateOut]);

  useEffect(() => () => clearFallbackTimer(), [clearFallbackTimer]);

  const requestClose = useCallback(() => {
    animateOut(true);
  }, [animateOut]);

  const createDragResponder = useCallback(
    (allowWhenScrolled: boolean) =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => false,
        onStartShouldSetPanResponderCapture: () => false,
        onMoveShouldSetPanResponder: (_, gesture) => {
          if (!enableDrag) return false;
          if (!allowWhenScrolled && scrollOffsetRef && scrollOffsetRef.current > 2) return false;
          return gesture.dy > 8 && Math.abs(gesture.dy) > Math.abs(gesture.dx) * 1.15;
        },
        onMoveShouldSetPanResponderCapture: (_, gesture) => {
          if (!enableDrag) return false;
          if (!allowWhenScrolled && scrollOffsetRef && scrollOffsetRef.current > 2) return false;
          return gesture.dy > 10 && Math.abs(gesture.dy) > Math.abs(gesture.dx) * 1.25;
        },
        onPanResponderMove: (_, gesture) => {
          dragY.setValue(mapSheetDragOffset(gesture.dy));
        },
        onPanResponderRelease: (_, gesture) => {
          if (shouldDismissSheet(gesture.dy, gesture.vy)) {
            if (reduceMotionRef.current) {
              finishClose(true);
              return;
            }
            closingRef.current = true;
            clearFallbackTimer();
            let completed = false;
            const done = () => {
              if (completed) return;
              completed = true;
              finishClose(true);
            };
            Animated.parallel([
              Animated.timing(dragY, {
                toValue: offscreenY,
                duration: BUZZ_MOTION.sheet.exitDurationMs,
                easing: BUZZ_EASING.sheetExit,
                useNativeDriver: true,
              }),
              Animated.timing(progress, {
                toValue: 0,
                duration: BUZZ_MOTION.sheet.exitDurationMs,
                easing: BUZZ_EASING.sheetExit,
                useNativeDriver: true,
              }),
            ]).start(done);
            fallbackTimerRef.current = setTimeout(done, BUZZ_MOTION.sheet.exitDurationMs + 90);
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
    [clearFallbackTimer, dragY, enableDrag, finishClose, offscreenY, progress, scrollOffsetRef],
  );

  const headerResponder = useMemo(() => createDragResponder(true), [createDragResponder]);
  const bodyResponder = useMemo(() => createDragResponder(false), [createDragResponder]);

  if (!mounted) return null;

  const enterTranslateY = progress.interpolate({
    inputRange: [0, 1],
    outputRange: [offscreenY, 0],
  });

  const dragBackdropFade = dragY.interpolate({
    inputRange: [0, offscreenY * 0.7],
    outputRange: [1, 0.25],
    extrapolate: 'clamp',
  });

  const backdropOpacity = Animated.multiply(progress, dragBackdropFade);

  const sheetNode = (
    <Animated.View
      testID={testID}
      accessibilityViewIsModal
      {...(enableDrag && dragAnywhere ? bodyResponder.panHandlers : {})}
      style={[
        styles.sheet,
        {
          backgroundColor: surfaceColor ?? colors.surface,
          borderColor: colors.outline,
          maxHeight: windowHeight * 0.88,
          paddingBottom: Math.max(insets.bottom, 12) + bottomPadding,
          transform: [{ translateY: Animated.add(enterTranslateY, dragY) }],
        },
        sheetStyle,
      ]}
    >
      {(showHandle || header) && (
        <View {...(enableDrag ? headerResponder.panHandlers : {})} style={styles.dragZone}>
          {showHandle && (
            <View
              testID="sheet-drag-handle"
              style={[styles.handle, { backgroundColor: colors.onSurface }]}
            />
          )}
          {header}
        </View>
      )}
      {children}
    </Animated.View>
  );

  const overlay = (
    <View style={styles.root} pointerEvents="box-none">
      <Animated.View
        pointerEvents="none"
        style={[
          StyleSheet.absoluteFill,
          { backgroundColor: colors.scrim, opacity: backdropOpacity },
        ]}
      />
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={backdropLabel}
        onPress={requestClose}
        style={StyleSheet.absoluteFill}
      />
      {keyboardAvoiding ? (
        <KeyboardAvoidingView
          behavior={Platform.OS === 'ios' ? 'padding' : undefined}
          style={styles.keyboardContainer}
          pointerEvents="box-none"
        >
          {sheetNode}
        </KeyboardAvoidingView>
      ) : (
        sheetNode
      )}
    </View>
  );

  if (mode === 'embedded') {
    return overlay;
  }

  return (
    <Modal
      visible={mounted}
      transparent
      statusBarTranslucent
      navigationBarTranslucent
      animationType="none"
      onRequestClose={requestClose}
    >
      {overlay}
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    justifyContent: 'flex-end',
  },
  keyboardContainer: {
    flex: 1,
    justifyContent: 'flex-end',
  },
  sheet: {
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    borderTopWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  dragZone: {
    paddingTop: 12,
    paddingBottom: 6,
  },
  handle: {
    width: 38,
    height: 4,
    borderRadius: 2,
    alignSelf: 'center',
    marginBottom: 6,
    opacity: 0.28,
  },
});
