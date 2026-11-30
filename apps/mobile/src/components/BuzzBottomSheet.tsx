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
  /** Called after the exit animation finishes (or immediately if reduceMotion). */
  onClose: () => void;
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
  /** Allow starting drag-to-dismiss anywhere on the sheet (best for non-scrolling sheets). */
  dragAnywhere?: boolean;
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

export function BuzzBottomSheet({
  visible,
  onClose,
  mode = 'modal',
  backdropLabel = '关闭弹窗',
  testID,
  showHandle = true,
  enableDrag = true,
  dragAnywhere = false,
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

  const [mounted, setMounted] = useState(visible);
  const progress = useRef(new Animated.Value(0)).current;
  const dragY = useRef(new Animated.Value(0)).current;
  const closingRef = useRef(false);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const offscreenY = Math.max(windowHeight * 0.7, 420);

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
      duration: BUZZ_MOTION.sheet.enterDurationMs,
      easing: BUZZ_EASING.sheetEnter,
      useNativeDriver: true,
    }).start();
  }, [dragY, progress, reduceMotion]);

  const animateOut = useCallback(
    (notifyClose: boolean) => {
      if (closingRef.current) return;
      closingRef.current = true;
      if (reduceMotion) {
        progress.setValue(0);
        dragY.setValue(0);
        setMounted(false);
        if (notifyClose) onCloseRef.current();
        return;
      }
      progress.stopAnimation();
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
      ]).start(({ finished }) => {
        if (!finished && !closingRef.current) return;
        setMounted(false);
        if (notifyClose) onCloseRef.current();
      });
    },
    [dragY, progress, reduceMotion],
  );

  useEffect(() => {
    if (visible) {
      setMounted(true);
      animateIn();
    } else if (mounted) {
      animateOut(false);
    }
  }, [visible, mounted, animateIn, animateOut]);

  const requestClose = useCallback(() => {
    animateOut(true);
  }, [animateOut]);

  const panResponder = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => false,
        onMoveShouldSetPanResponder: (_, gesture) =>
          enableDrag && gesture.dy > 8 && Math.abs(gesture.dy) > Math.abs(gesture.dx) * 1.2,
        onPanResponderMove: (_, gesture) => {
          dragY.setValue(mapSheetDragOffset(gesture.dy));
        },
        onPanResponderRelease: (_, gesture) => {
          if (shouldDismissSheet(gesture.dy, gesture.vy)) {
            if (reduceMotion) {
              setMounted(false);
              onCloseRef.current();
              return;
            }
            closingRef.current = true;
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
            ]).start(() => {
              setMounted(false);
              onCloseRef.current();
            });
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
    [dragY, enableDrag, offscreenY, progress, reduceMotion],
  );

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

  const sheetPanHandlers = enableDrag && dragAnywhere ? panResponder.panHandlers : {};
  const headerPanHandlers = enableDrag && !dragAnywhere ? panResponder.panHandlers : {};

  const sheetNode = (
    <Animated.View
      testID={testID}
      accessibilityViewIsModal
      {...sheetPanHandlers}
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
        <View {...headerPanHandlers} style={styles.dragZone}>
          {showHandle && (
            <View style={[styles.handle, { backgroundColor: colors.outlineVariant }]} />
          )}
          {header}
        </View>
      )}
      {!showHandle && !header && enableDrag && !dragAnywhere ? (
        <View {...panResponder.panHandlers}>{children}</View>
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
    paddingTop: 10,
  },
  handle: {
    width: 36,
    height: 4,
    borderRadius: 2,
    alignSelf: 'center',
    marginBottom: 8,
  },
});
