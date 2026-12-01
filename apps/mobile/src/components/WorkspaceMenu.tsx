import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import type { ComponentProps } from 'react';
import React, { useCallback, useEffect, useRef } from 'react';
import {
  Animated,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
} from 'react-native';
import { ScrollView as GestureScrollView } from 'react-native-gesture-handler';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { BUZZ_EASING, BUZZ_MOTION, useReduceMotion } from '@/theme/motion';
import { useBuzzTheme } from '@/theme/ThemeProvider';
import { BuzzBottomSheet, useSheetScrollOffset } from './BuzzBottomSheet';

export const iosWorkspaceDockHeight = 56;

export type WorkspaceMenuItem = {
  label: string;
  icon?: ComponentProps<typeof Ionicons>['name'];
  onPress?: () => void;
  id?: string;
  hint?: string;
  selected?: boolean;
};
export type MenuPosition = 'top-left' | 'top-right' | 'bottom' | 'sheet' | { left: number; top: number };

export function WorkspaceMenu({
  items,
  position,
  close,
  title,
}: {
  items: WorkspaceMenuItem[];
  position: MenuPosition;
  close: () => void;
  title?: string;
}) {
  const { colors } = useBuzzTheme();
  const { width, height } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const reduceMotion = useReduceMotion();
  const sheetScroll = useSheetScrollOffset();
  const progress = useRef(new Animated.Value(reduceMotion ? 1 : 0)).current;
  const closingRef = useRef(false);
  const closeRef = useRef(close);
  closeRef.current = close;

  const sheet = position === 'sheet';

  useEffect(() => {
    if (sheet) return;
    closingRef.current = false;
    if (reduceMotion) {
      progress.stopAnimation();
      progress.setValue(1);
      return;
    }
    progress.stopAnimation();
    progress.setValue(0);
    const fallback = setTimeout(() => {
      if (!closingRef.current) progress.setValue(1);
    }, BUZZ_MOTION.popover.enterDurationMs + 80);
    Animated.timing(progress, {
      toValue: 1,
      duration: BUZZ_MOTION.popover.enterDurationMs,
      easing: BUZZ_EASING.popoverEnter,
      useNativeDriver: true,
    }).start(() => {
      clearTimeout(fallback);
    });
    return () => clearTimeout(fallback);
  }, [progress, reduceMotion, sheet]);

  const animateClose = useCallback(() => {
    if (closingRef.current) return;
    closingRef.current = true;
    if (reduceMotion) {
      closeRef.current();
      return;
    }
    Animated.timing(progress, {
      toValue: 0,
      duration: BUZZ_MOTION.popover.exitDurationMs,
      easing: BUZZ_EASING.popoverExit,
      useNativeDriver: true,
    }).start(() => {
      closeRef.current();
    });
  }, [progress, reduceMotion]);

  const renderRows = (inSheet: boolean) => {
    const ListScroll = inSheet ? GestureScrollView : ScrollView;
    return (
      <>
        {title && <Text style={[styles.title, { color: colors.onSurfaceVariant }]}>{title}</Text>}
        <ListScroll
          bounces={false}
          keyboardShouldPersistTaps="handled"
          onScroll={inSheet ? sheetScroll.onScroll : undefined}
          scrollEventThrottle={inSheet ? sheetScroll.scrollEventThrottle : undefined}
        >
          {items.map((item) => (
            <Pressable
              key={item.id ?? item.label}
              testID={item.id}
              accessibilityRole="button"
              accessibilityLabel={item.label}
              accessibilityHint={item.hint}
              accessibilityState={{ disabled: !item.onPress, selected: item.selected }}
              disabled={!item.onPress}
              onPress={() => {
                void Haptics.selectionAsync().catch(() => {});
                item.onPress?.();
              }}
              style={({ pressed }) => [
                styles.row,
                {
                  opacity: !item.onPress ? 0.4 : 1,
                  backgroundColor: pressed ? colors.surfaceContainerHighest : 'transparent',
                },
              ]}
            >
              {item.icon && <Ionicons name={item.icon} size={19} color={colors.onSurface} />}
              <Text numberOfLines={2} style={[styles.label, { color: colors.onSurface }]}>
                {item.label}
              </Text>
              {item.selected && <Ionicons name="checkmark" size={18} color={colors.onSurface} />}
            </Pressable>
          ))}
        </ListScroll>
      </>
    );
  };

  if (sheet) {
    return (
      <BuzzBottomSheet
        visible
        onClose={close}
        backdropLabel="关闭菜单"
        scrollOffsetRef={sheetScroll.scrollOffsetRef}
        scrollAtTop={sheetScroll.atTop}
        surfaceColor={colors.surfaceContainerHigh}
        bottomPadding={6}
      >
        {renderRows(true)}
      </BuzzBottomSheet>
    );
  }

  const menuWidth = Math.min(width - 32, 240);
  const fromBottom = position === 'bottom';
  const placement =
    typeof position === 'object'
      ? {
          left: Math.max(8, Math.min(position.left, width - menuWidth - 8)),
          top: Math.max(insets.top, Math.min(position.top, height / 2)),
        }
      : fromBottom
        ? {
            // Keep the New capsule visible as its two neighbors merge into it.
            bottom:
              Platform.OS === 'ios'
                ? Math.max(4, insets.bottom) + iosWorkspaceDockHeight + 8
                : Math.max(8, insets.bottom),
            left: (width - menuWidth) / 2,
          }
        : { top: insets.top + 4, ...(position === 'top-right' ? { right: 16 } : { left: 16 }) };

  const scale = progress.interpolate({
    inputRange: [0, 1],
    outputRange: [BUZZ_MOTION.popover.startScale, 1],
  });
  const travel = fromBottom ? BUZZ_MOTION.popover.travelOffset : -BUZZ_MOTION.popover.travelOffset;
  const translateY = progress.interpolate({
    inputRange: [0, 1],
    outputRange: [travel, 0],
  });

  return (
    <Modal
      visible
      transparent
      statusBarTranslucent
      navigationBarTranslucent
      animationType="none"
      onRequestClose={animateClose}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="关闭菜单"
        onPress={animateClose}
        style={StyleSheet.absoluteFill}
      />
      <Animated.View
        accessibilityViewIsModal
        style={[
          styles.popup,
          placement,
          {
            width: menuWidth,
            maxHeight: height * 0.75,
            backgroundColor: colors.surfaceContainerHigh,
            borderColor: colors.outline,
            opacity: progress,
            transform: [{ translateY }, { scale }],
          },
        ]}
      >
        {renderRows(false)}
      </Animated.View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  popup: {
    position: 'absolute',
    borderRadius: 22,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
    paddingVertical: 6,
    shadowColor: '#000',
    shadowOpacity: 0.18,
    shadowRadius: 16,
    shadowOffset: { width: 0, height: 8 },
    elevation: 8,
  },
  title: { fontSize: 13, fontWeight: '600', paddingHorizontal: 20, paddingTop: 12, paddingBottom: 6 },
  row: {
    minHeight: 48,
    paddingHorizontal: 20,
    paddingVertical: 8,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 16,
  },
  label: { flex: 1, fontSize: 15 },
});
