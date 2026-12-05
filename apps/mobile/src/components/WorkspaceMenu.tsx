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
  View,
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
  const { colors, mode } = useBuzzTheme();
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
    const rows = items.map((item, idx) => (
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
          inSheet ? styles.sheetRow : styles.row,
          inSheet &&
            idx > 0 && {
              borderTopWidth: StyleSheet.hairlineWidth,
              borderTopColor: colors.outline,
            },
          {
            opacity: !item.onPress ? 0.4 : 1,
            backgroundColor: pressed
              ? mode === 'dark'
                ? colors.surfaceContainerHighest
                : colors.surfaceContainerHigh
              : 'transparent',
          },
        ]}
      >
        {item.icon && (
          <Ionicons
            name={item.icon}
            size={19}
            color={item.selected ? colors.primary : colors.onSurface}
          />
        )}
        <Text
          numberOfLines={2}
          style={[
            styles.label,
            {
              color: item.selected ? colors.primary : colors.onSurface,
              fontWeight: item.selected ? '600' : '400',
            },
          ]}
        >
          {item.label}
        </Text>
        {item.selected && <Ionicons name="checkmark" size={18} color={colors.primary} />}
      </Pressable>
    ));

    return (
      <>
        {title && (
          <Text
            style={[
              styles.title,
              inSheet && styles.sheetTitle,
              { color: colors.onSurfaceVariant },
            ]}
          >
            {title}
          </Text>
        )}
        <ListScroll
          bounces={false}
          keyboardShouldPersistTaps="handled"
          onScroll={inSheet ? sheetScroll.onScroll : undefined}
          scrollEventThrottle={inSheet ? sheetScroll.scrollEventThrottle : undefined}
          contentContainerStyle={inSheet ? styles.sheetListContent : undefined}
        >
          {inSheet ? (
            <View
              style={[
                styles.sheetCard,
                {
                  backgroundColor: colors.surfaceContainerLow,
                  borderColor: colors.outline,
                },
              ]}
            >
              {rows}
            </View>
          ) : (
            rows
          )}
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
        bottomPadding={10}
      >
        {renderRows(true)}
      </BuzzBottomSheet>
    );
  }

  const menuWidth = Math.min(width - 32, 240);
  const fromBottom = position === 'bottom';
  const fromTopRight = position === 'top-right';
  const fromTopLeft = position === 'top-left';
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
        : { top: insets.top + 4, ...(fromTopRight ? { right: 16 } : { left: 16 }) };

  const scale = progress.interpolate({
    inputRange: [0, 1],
    outputRange: [BUZZ_MOTION.popover.startScale, 1],
  });
  const travel = fromBottom ? BUZZ_MOTION.popover.travelOffset : -BUZZ_MOTION.popover.travelOffset;
  const translateY = progress.interpolate({
    inputRange: [0, 1],
    outputRange: [travel, 0],
  });
  const anchorShiftX = fromTopRight ? 10 : fromTopLeft ? -10 : 0;
  const translateX = progress.interpolate({
    inputRange: [0, 1],
    outputRange: [anchorShiftX, 0],
  });
  const popoverSurface =
    mode === 'dark' ? colors.surfaceContainerHigh : colors.surfaceContainerLowest;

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
          styles.popupShadow,
          placement,
          {
            width: menuWidth,
            maxHeight: height * 0.75,
            shadowOpacity: mode === 'dark' ? 0.42 : 0.14,
            opacity: progress,
            transform: [{ translateX }, { translateY }, { scale }],
          },
        ]}
      >
        <View
          style={[
            styles.popupSurface,
            {
              backgroundColor: popoverSurface,
              borderColor: colors.outline,
            },
          ]}
        >
          {renderRows(false)}
        </View>
      </Animated.View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  popupShadow: {
    position: 'absolute',
    borderRadius: 18,
    shadowColor: '#000',
    shadowRadius: 20,
    shadowOffset: { width: 0, height: 10 },
    elevation: 12,
  },
  popupSurface: {
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
    paddingVertical: 6,
  },
  title: {
    fontSize: 13,
    fontWeight: '600',
    paddingHorizontal: 18,
    paddingTop: 10,
    paddingBottom: 6,
  },
  sheetTitle: {
    paddingHorizontal: 20,
    paddingTop: 2,
    paddingBottom: 10,
  },
  sheetListContent: {
    paddingHorizontal: 16,
    paddingBottom: 4,
  },
  sheetCard: {
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  row: {
    minHeight: 46,
    marginHorizontal: 6,
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 10,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
  },
  sheetRow: {
    minHeight: 50,
    paddingHorizontal: 16,
    paddingVertical: 10,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
  },
  label: { flex: 1, fontSize: 15 },
});
