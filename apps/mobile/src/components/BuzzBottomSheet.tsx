import { buzzRadii } from '@buzz-botmux/design-tokens';
import * as Haptics from 'expo-haptics';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Animated,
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
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  BUZZ_EASING,
  BUZZ_MOTION,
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
  scrollAtTop = true,
  keyboardAvoiding = false,
  surfaceColor,
  sheetStyle,
  bottomPadding = 8,
  header,
  children,
}: BuzzBottomSheetProps) {
  const { colors, mode: themeMode } = useBuzzTheme();
  const insets = useSafeAreaInsets();
  const { height: windowHeight } = useWindowDimensions();
  const reduceMotion = useReduceMotion();
  const reduceMotionRef = useRef(reduceMotion);
  reduceMotionRef.current = reduceMotion;

  const [mounted, setMounted] = useState(visible);
  const [modalVisible, setModalVisible] = useState(visible);
  const progress = useRef(new Animated.Value(visible && reduceMotion ? 1 : 0)).current;
  const dragY = useRef(new Animated.Value(0)).current;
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
  const fallbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dismissTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const onDismissedRef = useRef(onDismissed);
  onDismissedRef.current = onDismissed;

  const offscreenY = Math.max(windowHeight * 0.7, 420);

  const clearTimers = useCallback(() => {
    if (fallbackTimerRef.current) {
      clearTimeout(fallbackTimerRef.current);
      fallbackTimerRef.current = null;
    }
    if (dismissTimerRef.current) {
      clearTimeout(dismissTimerRef.current);
      dismissTimerRef.current = null;
    }
  }, []);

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
      if (fallbackTimerRef.current) {
        clearTimeout(fallbackTimerRef.current);
        fallbackTimerRef.current = null;
      }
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
    [fireDismissedOnce, mode],
  );

  const animateIn = useCallback(() => {
    clearTimers();
    pendingDismissedRef.current = false;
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
      if (fallbackTimerRef.current) {
        clearTimeout(fallbackTimerRef.current);
        fallbackTimerRef.current = null;
      }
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
  }, [clearTimers, dragY, progress]);

  const animateOut = useCallback(
    (notifyClose: boolean) => {
      if (closingRef.current) return;
      closingRef.current = true;
      clearTimers();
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
    [clearTimers, dragY, finishClose, progress],
  );

  // If reduceMotion turns on while visible, snap open immediately.
  useEffect(() => {
    if (reduceMotion && visible && !closingRef.current) {
      clearTimers();
      progress.stopAnimation();
      progress.setValue(1);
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

  const handleDragEnd = useCallback(
    (translationY: number, velocityY: number) => {
      const dismissDistance = computeSheetDismissDistance(sheetHeightRef.current);
      const vyPerMs = velocityY / 1000;
      if (shouldDismissSheet(translationY, vyPerMs, dismissDistance)) {
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
        if (reduceMotionRef.current) {
          finishClose(true);
          return;
        }
        closingRef.current = true;
        clearTimers();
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
    [clearTimers, dragY, finishClose, offscreenY, progress],
  );

  const handleDragEndRef = useRef(handleDragEnd);
  handleDragEndRef.current = handleDragEnd;

  // Native RNGH pan gesture on the drag handle/header zone (always active regardless of scroll).
  const handlePan = useMemo(
    () =>
      Gesture.Pan()
        .enabled(enableDrag)
        .runOnJS(true)
        .shouldCancelWhenOutside(false)
        .activeOffsetY(6)
        .failOffsetX([-20, 20])
        .onStart(() => {
          Keyboard.dismiss();
        })
        .onUpdate(({ translationY }) => {
          dragY.setValue(mapSheetDragOffset(translationY));
        })
        .onEnd(({ translationY, velocityY }) => {
          handleDragEnd(translationY, velocityY);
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
    [dragY, enableDrag, handleDragEnd],
  );

  // Native RNGH pan gesture on the body area (activates exclusively when scroll is at top,
  // cancelling child Pressable/ScrollView touches on downward drag while allowing taps & upward scroll).
  const bodyPan = useMemo(
    () =>
      Gesture.Pan()
        .enabled(enableDrag && dragAnywhere && scrollAtTop)
        .runOnJS(true)
        .shouldCancelWhenOutside(false)
        .activeOffsetY(4)
        .failOffsetX([-20, 20])
        .onStart(() => {
          rnghBodyActiveRef.current = true;
          if (!scrollOffsetRef || scrollOffsetRef.current <= 2) {
            Keyboard.dismiss();
          }
        })
        .onUpdate(({ translationY }) => {
          if (scrollOffsetRef && scrollOffsetRef.current > 2) return;
          dragY.setValue(mapSheetDragOffset(translationY));
        })
        .onEnd(({ translationY, velocityY }) => {
          if (scrollOffsetRef && scrollOffsetRef.current > 2) {
            dragY.setValue(0);
            return;
          }
          handleDragEnd(translationY, velocityY);
        })
        .onFinalize((_, success) => {
          rnghBodyActiveRef.current = false;
          if (!success && !closingRef.current && !fallbackActiveRef.current) {
            Animated.spring(dragY, {
              toValue: 0,
              ...BUZZ_MOTION.sheet.springBack,
              useNativeDriver: true,
            }).start();
          }
        }),
    [dragAnywhere, dragY, enableDrag, handleDragEnd, scrollAtTop, scrollOffsetRef],
  );

  // Android fallback for sheets with TextInput (keyboardAvoiding=true):
  // ReactEditText calls requestDisallowInterceptTouchEvent(true) on ACTION_DOWN,
  // cancelling RNGH handlers, then releases disallowIntercept on ACTION_MOVE.
  // Only attached when keyboardAvoiding is enabled so non-input sheets (e.g. WorkspaceMenu)
  // have zero PanResponder race on fast ~100ms flicks.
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
              Keyboard.dismiss();
            },
            onPanResponderMove: (_, g) => {
              dragY.setValue(mapSheetDragOffset(g.dy));
            },
            onPanResponderRelease: (_, g) => {
              fallbackActiveRef.current = false;
              handleDragEndRef.current(g.dy, g.vy * 1000);
            },
            onPanResponderTerminate: () => {
              fallbackActiveRef.current = false;
              if (!closingRef.current) {
                Animated.spring(dragY, {
                  toValue: 0,
                  ...BUZZ_MOTION.sheet.springBack,
                  useNativeDriver: true,
                }).start();
              }
            },
          })
        : null,
    [dragY, keyboardAvoiding],
  );

  const handleSheetLayout = useCallback((event: LayoutChangeEvent) => {
    sheetHeightRef.current = event.nativeEvent.layout.height;
  }, []);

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
      accessibilityViewIsModal={visible}
      onLayout={handleSheetLayout}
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
}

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
