import { buzzRadii } from '@bubai/design-tokens';
import * as Haptics from 'expo-haptics';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Keyboard,
  KeyboardAvoidingView,
  Modal,
  PanResponder,
  Platform,
  Pressable,
  StyleSheet,
  View,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type StyleProp,
  type ViewStyle,
  useWindowDimensions,
} from 'react-native';
import {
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
  computeSheetDismissDistance,
  mapSheetDragOffset,
  shouldDismissSheet,
  useReduceMotion,
} from '../theme/motion';
import { useBuzzTheme } from '../theme/ThemeProvider';
import { ToastModalHost } from './CopyFeedback';

export interface BuzzBottomSheetProps {
  /** Whether the sheet is open. */
  visible: boolean;
  /** Called when the user dismisses the sheet (after exit animation finishes). */
  onClose: () => void;
  /** Called after the modal has completely finished exiting and unmounted (safe to present next Modal on iOS). */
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
  /** Whether the inner ScrollView is currently at top (scrollY <= 2). Defaults to true. */
  scrollAtTop?: boolean;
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
  const [atTop, setAtTop] = useState(true);
  const atTopRef = useRef(true);
  const onScroll = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    const y = event.nativeEvent.contentOffset.y;
    scrollOffsetRef.current = y;
    const nextAtTop = y <= 2;
    if (nextAtTop !== atTopRef.current) {
      atTopRef.current = nextAtTop;
      setAtTop(nextAtTop);
    }
  }, []);
  return { scrollOffsetRef, atTop, onScroll, scrollEventThrottle: 16 as const };
}

export const BuzzBottomSheet = React.memo(function BuzzBottomSheet({
  visible,
  onClose,
  onDismissed,
  mode = 'modal',
  backdropLabel,
  testID,
  showHandle = true,
  enableDrag = true,
  dragAnywhere = true,
  scrollOffsetRef,
  scrollAtTop = true,
  keyboardAvoiding = false,
  surfaceColor,
  sheetStyle,
  bottomPadding = 8,
  header,
  children,
}: BuzzBottomSheetProps) {
  const { t } = useTranslation();
  const { colors, mode: themeMode } = useBuzzTheme();
  const resolvedBackdropLabel = backdropLabel ?? t('common:actions.close');
  const insets = useSafeAreaInsets();
  const { height: windowHeight } = useWindowDimensions();
  const reduceMotion = useReduceMotion();
  const reduceMotionRef = useRef(reduceMotion);
  reduceMotionRef.current = reduceMotion;

  const offscreenY = Math.max(windowHeight * 0.7, 420);

  const [mounted, setMounted] = useState(visible);
  const [modalVisible, setModalVisible] = useState(visible);

  const progress = useSharedValue(visible && reduceMotion ? 1 : 0);
  const dragY = useSharedValue(0);
  const sheetHeight = useSharedValue(0);
  const offscreenYShared = useSharedValue(offscreenY);
  const closing = useSharedValue(false);
  const fallbackActive = useSharedValue(false);
  const bodyBlocked = useSharedValue(false);
  const reduceMotionShared = useSharedValue(reduceMotion);

  const closingRef = useRef(false);
  const wasVisibleRef = useRef(false);
  const rnghBodyActiveRef = useRef(false);
  const fallbackActiveRef = useRef(false);
  const sheetHeightRef = useRef(0);
  const dragConfigRef = useRef({ enableDrag, dragAnywhere, scrollAtTop });
  dragConfigRef.current = { enableDrag, dragAnywhere, scrollAtTop };
  const scrollOffsetRefLatest = useRef(scrollOffsetRef);
  scrollOffsetRefLatest.current = scrollOffsetRef;
  const pendingDismissedRef = useRef(false);
  const dragDismissCompletedRef = useRef(false);
  const fallbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dismissTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const onDismissedRef = useRef(onDismissed);
  onDismissedRef.current = onDismissed;

  useEffect(() => {
    offscreenYShared.value = offscreenY;
  }, [offscreenY, offscreenYShared]);

  useEffect(() => {
    reduceMotionShared.value = reduceMotion;
  }, [reduceMotion, reduceMotionShared]);

  const clearFallbackTimer = useCallback(() => {
    if (fallbackTimerRef.current) {
      clearTimeout(fallbackTimerRef.current);
      fallbackTimerRef.current = null;
    }
  }, []);

  const clearTimers = useCallback(() => {
    clearFallbackTimer();
    if (dismissTimerRef.current) {
      clearTimeout(dismissTimerRef.current);
      dismissTimerRef.current = null;
    }
  }, [clearFallbackTimer]);

  const fireDismissedOnce = useCallback(() => {
    if (!pendingDismissedRef.current) return;
    pendingDismissedRef.current = false;
    if (dismissTimerRef.current) {
      clearTimeout(dismissTimerRef.current);
      dismissTimerRef.current = null;
    }
    if (!wasVisibleRef.current) {
      setMounted(false);
    }
    if (mode === 'modal' && Platform.OS === 'ios') {
      // Let UIKit finish tearing down the previous Modal VC and restoring
      // UIAccessibility focus before presenting the next Modal.
      dismissTimerRef.current = setTimeout(() => {
        dismissTimerRef.current = null;
        onDismissedRef.current?.();
      }, 80);
    } else {
      onDismissedRef.current?.();
    }
  }, [mode]);

  const finishClose = useCallback(
    (notifyClose: boolean) => {
      clearFallbackTimer();
      pendingDismissedRef.current = true;
      setModalVisible(false);
      if (notifyClose) onCloseRef.current();
      if (mode === 'modal' && Platform.OS === 'ios') {
        // Keep the <Modal visible={false}> mounted until UIKit fires onDismiss
        // (with a safety fallback) before unmounting and presenting another Modal.
        dismissTimerRef.current = setTimeout(fireDismissedOnce, 320);
      } else {
        setMounted(false);
        fireDismissedOnce();
      }
    },
    [clearFallbackTimer, fireDismissedOnce, mode],
  );

  const completeDragDismiss = useCallback(() => {
    if (dragDismissCompletedRef.current) return;
    dragDismissCompletedRef.current = true;
    finishClose(true);
  }, [finishClose]);

  const beginDragDismiss = useCallback(
    (isReduceMotion: boolean) => {
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
      closingRef.current = true;
      clearTimers();
      dragDismissCompletedRef.current = false;
      if (isReduceMotion) {
        dragDismissCompletedRef.current = true;
        finishClose(true);
        return;
      }
      fallbackTimerRef.current = setTimeout(
        completeDragDismiss,
        BUZZ_MOTION.sheet.exitDurationMs + 90,
      );
    },
    [clearTimers, completeDragDismiss, finishClose],
  );

  const animateIn = useCallback(() => {
    clearTimers();
    pendingDismissedRef.current = false;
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
        duration: BUZZ_MOTION.sheet.enterDurationMs,
        easing: BUZZ_REANIMATED_EASING.sheetEnter,
      },
      (finished) => {
        if (finished) {
          runOnJS(clearFallbackTimer)();
        }
      },
    );
    // Safety net for Android when system animator duration scale is 0.
    fallbackTimerRef.current = setTimeout(() => {
      if (!closingRef.current) {
        progress.value = 1;
      }
    }, BUZZ_MOTION.sheet.enterDurationMs + 90);
  }, [clearFallbackTimer, clearTimers, closing, dragY, progress]);

  const animateOut = useCallback(
    (notifyClose: boolean) => {
      if (closingRef.current) return;
      closingRef.current = true;
      closing.value = true;
      clearTimers();
      cancelAnimation(progress);
      cancelAnimation(dragY);
      if (reduceMotionRef.current) {
        progress.value = 0;
        dragY.value = 0;
        finishClose(notifyClose);
        return;
      }
      let completed = false;
      const done = () => {
        if (completed) return;
        completed = true;
        finishClose(notifyClose);
      };
      dragY.value = withTiming(0, {
        duration: BUZZ_MOTION.sheet.exitDurationMs,
        easing: BUZZ_REANIMATED_EASING.sheetExit,
      });
      progress.value = withTiming(
        0,
        {
          duration: BUZZ_MOTION.sheet.exitDurationMs,
          easing: BUZZ_REANIMATED_EASING.sheetExit,
        },
        () => {
          runOnJS(done)();
        },
      );
      fallbackTimerRef.current = setTimeout(done, BUZZ_MOTION.sheet.exitDurationMs + 90);
    },
    [clearTimers, closing, dragY, finishClose, progress],
  );

  // If reduceMotion turns on while visible, snap open immediately.
  useEffect(() => {
    if (reduceMotion && visible && !closingRef.current) {
      clearTimers();
      cancelAnimation(progress);
      progress.value = 1;
    }
  }, [clearTimers, progress, reduceMotion, visible]);

  useEffect(() => {
    if (visible && !wasVisibleRef.current) {
      wasVisibleRef.current = true;
      setMounted(true);
      setModalVisible(true);
      animateIn();
    } else if (!visible && wasVisibleRef.current) {
      wasVisibleRef.current = false;
      animateOut(false);
    }
  }, [visible, animateIn, animateOut]);

  useEffect(() => () => clearTimers(), [clearTimers]);

  const requestClose = useCallback(() => {
    animateOut(true);
  }, [animateOut]);

  const dismissKeyboard = useCallback(() => {
    Keyboard.dismiss();
  }, []);

  const handleBodyGestureStart = useCallback(() => {
    rnghBodyActiveRef.current = true;
    const offsetRef = scrollOffsetRefLatest.current;
    if (offsetRef && offsetRef.current > 2) {
      bodyBlocked.value = true;
      return;
    }
    bodyBlocked.value = false;
    Keyboard.dismiss();
  }, [bodyBlocked]);

  const handleBodyGestureEnd = useCallback(() => {
    rnghBodyActiveRef.current = false;
  }, []);

  const handleFallbackDragEnd = useCallback(
    (translationY: number, velocityY: number) => {
      const dismissDistance = computeSheetDismissDistance(sheetHeightRef.current);
      const vyPerMs = velocityY / 1000;
      if (shouldDismissSheet(translationY, vyPerMs, dismissDistance)) {
        closing.value = true;
        const isReduceMotion = reduceMotionRef.current;
        beginDragDismiss(isReduceMotion);
        if (!isReduceMotion) {
          dragY.value = withTiming(offscreenY, {
            duration: BUZZ_MOTION.sheet.exitDurationMs,
            easing: BUZZ_REANIMATED_EASING.sheetExit,
          });
          progress.value = withTiming(
            0,
            {
              duration: BUZZ_MOTION.sheet.exitDurationMs,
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
    },
    [beginDragDismiss, closing, completeDragDismiss, dragY, offscreenY, progress],
  );

  const handleFallbackDragEndRef = useRef(handleFallbackDragEnd);
  handleFallbackDragEndRef.current = handleFallbackDragEnd;

  // Native RNGH pan gesture on the drag handle/header zone (120Hz UI thread worklet).
  const handlePan = useMemo(
    () =>
      Gesture.Pan()
        .enabled(enableDrag)
        .shouldCancelWhenOutside(false)
        .activeOffsetY(6)
        .failOffsetX([-20, 20])
        .onStart(() => {
          runOnJS(dismissKeyboard)();
        })
        .onUpdate(({ translationY }) => {
          dragY.value = mapSheetDragOffset(translationY);
        })
        .onEnd(({ translationY, velocityY }) => {
          const dismissDistance = computeSheetDismissDistance(sheetHeight.value);
          const vyPerMs = velocityY / 1000;
          if (shouldDismissSheet(translationY, vyPerMs, dismissDistance)) {
            closing.value = true;
            const isReduceMotion = reduceMotionShared.value;
            runOnJS(beginDragDismiss)(isReduceMotion);
            if (!isReduceMotion) {
              dragY.value = withTiming(offscreenYShared.value, {
                duration: BUZZ_MOTION.sheet.exitDurationMs,
                easing: BUZZ_REANIMATED_EASING.sheetExit,
              });
              progress.value = withTiming(
                0,
                {
                  duration: BUZZ_MOTION.sheet.exitDurationMs,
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
      dismissKeyboard,
      dragY,
      enableDrag,
      offscreenYShared,
      progress,
      reduceMotionShared,
      sheetHeight,
    ],
  );

  // Native RNGH pan gesture on the body area (120Hz UI thread worklet, activates when scroll is at top).
  const bodyPan = useMemo(
    () =>
      Gesture.Pan()
        .enabled(enableDrag && dragAnywhere && scrollAtTop)
        .shouldCancelWhenOutside(false)
        .activeOffsetY(4)
        .failOffsetX([-20, 20])
        .onStart(() => {
          runOnJS(handleBodyGestureStart)();
        })
        .onUpdate(({ translationY }) => {
          if (bodyBlocked.value) return;
          dragY.value = mapSheetDragOffset(translationY);
        })
        .onEnd(({ translationY, velocityY }) => {
          if (bodyBlocked.value) {
            dragY.value = 0;
            return;
          }
          const dismissDistance = computeSheetDismissDistance(sheetHeight.value);
          const vyPerMs = velocityY / 1000;
          if (shouldDismissSheet(translationY, vyPerMs, dismissDistance)) {
            closing.value = true;
            const isReduceMotion = reduceMotionShared.value;
            runOnJS(beginDragDismiss)(isReduceMotion);
            if (!isReduceMotion) {
              dragY.value = withTiming(offscreenYShared.value, {
                duration: BUZZ_MOTION.sheet.exitDurationMs,
                easing: BUZZ_REANIMATED_EASING.sheetExit,
              });
              progress.value = withTiming(
                0,
                {
                  duration: BUZZ_MOTION.sheet.exitDurationMs,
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
          bodyBlocked.value = false;
          runOnJS(handleBodyGestureEnd)();
          if (!success && !closing.value && !fallbackActive.value) {
            dragY.value = withSpring(0, BUZZ_MOTION.sheet.springBack);
          }
        }),
    [
      beginDragDismiss,
      bodyBlocked,
      closing,
      completeDragDismiss,
      dragAnywhere,
      dragY,
      enableDrag,
      fallbackActive,
      handleBodyGestureEnd,
      handleBodyGestureStart,
      offscreenYShared,
      progress,
      reduceMotionShared,
      scrollAtTop,
      sheetHeight,
    ],
  );

  // Android fallback for sheets with TextInput (keyboardAvoiding=true):
  // ReactEditText calls requestDisallowInterceptTouchEvent(true) on ACTION_DOWN,
  // cancelling RNGH handlers, then releases disallowIntercept on ACTION_MOVE.
  // Only attached when keyboardAvoiding is enabled so non-input sheets (e.g. WorkspaceMenu)
  // run purely on RNGH + Reanimated UI thread with zero PanResponder contention.
  const androidInputFallbackResponder = useMemo(
    () =>
      Platform.OS === 'android' && keyboardAvoiding
        ? PanResponder.create({
            onStartShouldSetPanResponder: () => false,
            onMoveShouldSetPanResponderCapture: (_, g) => {
              const cfg = dragConfigRef.current;
              if (!cfg.enableDrag || !cfg.dragAnywhere || !cfg.scrollAtTop) return false;
              if (rnghBodyActiveRef.current || closingRef.current) return false;
              const offsetRef = scrollOffsetRefLatest.current;
              if (offsetRef && offsetRef.current > 2) return false;
              return g.dy > 14 && Math.abs(g.dy) > Math.abs(g.dx) * 1.2;
            },
            onPanResponderGrant: () => {
              fallbackActiveRef.current = true;
              fallbackActive.value = true;
              Keyboard.dismiss();
            },
            onPanResponderMove: (_, g) => {
              dragY.value = mapSheetDragOffset(g.dy);
            },
            onPanResponderRelease: (_, g) => {
              fallbackActiveRef.current = false;
              fallbackActive.value = false;
              handleFallbackDragEndRef.current(g.dy, g.vy * 1000);
            },
            onPanResponderTerminate: () => {
              fallbackActiveRef.current = false;
              fallbackActive.value = false;
              if (!closingRef.current) {
                dragY.value = withSpring(0, BUZZ_MOTION.sheet.springBack);
              }
            },
          })
        : null,
    [dragY, fallbackActive, keyboardAvoiding],
  );

  const handleSheetLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const h = event.nativeEvent.layout.height;
      sheetHeightRef.current = h;
      sheetHeight.value = h;
    },
    [sheetHeight],
  );

  const sheetAnimatedStyle = useAnimatedStyle(() => {
    const enterTranslateY = interpolate(
      progress.value,
      [0, 1],
      [offscreenYShared.value, 0],
    );
    return {
      transform: [{ translateY: enterTranslateY + dragY.value }],
    };
  });

  const backdropAnimatedStyle = useAnimatedStyle(() => {
    const dragBackdropFade = interpolate(
      dragY.value,
      [0, Math.max(1, offscreenYShared.value * 0.7)],
      [1, 0.25],
      Extrapolation.CLAMP,
    );
    return {
      opacity: progress.value * dragBackdropFade,
    };
  });

  if (!mounted) return null;

  const sheetNode = (
    <Animated.View
      testID={testID}
      accessibilityViewIsModal={visible}
      onAccessibilityEscape={requestClose}
      onLayout={handleSheetLayout}
      style={[
        styles.sheet,
        {
          backgroundColor: surfaceColor ?? colors.surface,
          borderColor: colors.outline,
          maxHeight: windowHeight * 0.88,
          paddingBottom: Math.max(insets.bottom, 12) + bottomPadding,
        },
        sheetAnimatedStyle,
        sheetStyle,
      ]}
    >
      {(showHandle || header) && (
        <GestureDetector gesture={handlePan}>
          <View collapsable={false} style={styles.dragZone}>
            {showHandle && (
              <View
                testID="sheet-drag-handle"
                style={[
                  styles.handle,
                  {
                    backgroundColor: colors.onSurface,
                    opacity: themeMode === 'dark' ? 0.42 : 0.34,
                  },
                ]}
              />
            )}
            {header}
          </View>
        </GestureDetector>
      )}
      {enableDrag && dragAnywhere ? (
        <GestureDetector gesture={bodyPan}>
          <View
            collapsable={false}
            style={styles.bodyWrap}
            {...(androidInputFallbackResponder?.panHandlers ?? {})}
          >
            {children}
          </View>
        </GestureDetector>
      ) : (
        children
      )}
    </Animated.View>
  );

  const overlay = (
    <View
      style={styles.root}
      pointerEvents="box-none"
      onAccessibilityEscape={requestClose}
    >
      <Animated.View
        pointerEvents="none"
        style={[
          StyleSheet.absoluteFill,
          { backgroundColor: colors.scrim },
          backdropAnimatedStyle,
        ]}
      />
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={resolvedBackdropLabel}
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
      visible={modalVisible}
      transparent
      statusBarTranslucent
      navigationBarTranslucent
      animationType="none"
      onDismiss={fireDismissedOnce}
      onRequestClose={requestClose}
    >
      <GestureHandlerRootView style={styles.flexOne}>
        {overlay}
        {modalVisible && <ToastModalHost />}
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
    justifyContent: 'flex-end',
  },
  keyboardContainer: {
    flex: 1,
    justifyContent: 'flex-end',
  },
  sheet: {
    borderTopLeftRadius: buzzRadii.sheet,
    borderTopRightRadius: buzzRadii.sheet,
    borderTopWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  dragZone: {
    paddingTop: 14,
    paddingBottom: 10,
  },
  bodyWrap: {
    flexShrink: 1,
  },
  handle: {
    width: 36,
    height: 4,
    borderRadius: 2,
    alignSelf: 'center',
    marginBottom: 4,
  },
});
