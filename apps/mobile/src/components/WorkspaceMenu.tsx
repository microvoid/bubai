import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import type { ComponentProps } from 'react';
import React, { useCallback, useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import {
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
import Animated, {
  cancelAnimation,
  interpolate,
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { BUZZ_MOTION, BUZZ_REANIMATED_EASING, useReduceMotion } from '@/theme/motion';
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

const WorkspaceMenuRow = React.memo(function WorkspaceMenuRow({
  item,
  inSheet,
  showDivider,
  outlineColor,
  primaryColor,
  onSurfaceColor,
  pressedBgColor,
}: {
  item: WorkspaceMenuItem;
  inSheet: boolean;
  showDivider: boolean;
  outlineColor: string;
  primaryColor: string;
  onSurfaceColor: string;
  pressedBgColor: string;
}) {
  const handlePress = useCallback(() => {
    void Haptics.selectionAsync().catch(() => {});
    item.onPress?.();
  }, [item]);

  return (
    <Pressable
      testID={item.id}
      accessibilityRole="button"
      accessibilityLabel={item.label}
      accessibilityHint={item.hint}
      accessibilityState={{ disabled: !item.onPress, selected: item.selected }}
      disabled={!item.onPress}
      onPress={handlePress}
      style={({ pressed }) => [
        inSheet ? styles.sheetRow : styles.row,
        showDivider && {
          borderTopWidth: StyleSheet.hairlineWidth,
          borderTopColor: outlineColor,
        },
        {
          opacity: !item.onPress ? 0.4 : 1,
          backgroundColor: pressed ? pressedBgColor : 'transparent',
        },
      ]}
    >
      {item.icon && (
        <Ionicons
          name={item.icon}
          size={19}
          color={item.selected ? primaryColor : onSurfaceColor}
        />
      )}
      <Text
        numberOfLines={2}
        style={[
          styles.label,
          {
            color: item.selected ? primaryColor : onSurfaceColor,
            fontWeight: item.selected ? '600' : '400',
          },
        ]}
      >
        {item.label}
      </Text>
      {item.selected && <Ionicons name="checkmark" size={18} color={primaryColor} />}
    </Pressable>
  );
});

export const WorkspaceMenu = React.memo(function WorkspaceMenu({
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
  const { t } = useTranslation();
  const { colors, mode } = useBuzzTheme();
  const { width, height } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const reduceMotion = useReduceMotion();
  const sheetScroll = useSheetScrollOffset();
  const progress = useSharedValue(reduceMotion ? 1 : 0);
  const closingRef = useRef(false);
  const closeFallbackRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const closeRef = useRef(close);
  closeRef.current = close;

  const sheet = position === 'sheet';
  const fromBottom = position === 'bottom';
  const fromTopRight = position === 'top-right';
  const fromTopLeft = position === 'top-left';
  const travel = fromBottom ? BUZZ_MOTION.popover.travelOffset : -BUZZ_MOTION.popover.travelOffset;
  const anchorShiftX = fromTopRight ? 10 : fromTopLeft ? -10 : 0;

  const finishClose = useCallback(() => {
    if (closeFallbackRef.current) {
      clearTimeout(closeFallbackRef.current);
      closeFallbackRef.current = null;
    }
    closeRef.current();
  }, []);

  useEffect(() => {
    if (sheet) return;
    closingRef.current = false;
    cancelAnimation(progress);
    if (reduceMotion) {
      progress.value = 1;
      return;
    }
    progress.value = 0;
    let enterFallback: ReturnType<typeof setTimeout> | null = setTimeout(() => {
      enterFallback = null;
      if (!closingRef.current) progress.value = 1;
    }, BUZZ_MOTION.popover.enterDurationMs + 80);
    const clearEnterFallback = () => {
      if (enterFallback) {
        clearTimeout(enterFallback);
        enterFallback = null;
      }
    };
    progress.value = withTiming(
      1,
      {
        duration: BUZZ_MOTION.popover.enterDurationMs,
        easing: BUZZ_REANIMATED_EASING.popoverEnter,
      },
      () => {
        runOnJS(clearEnterFallback)();
      },
    );
    return () => {
      clearEnterFallback();
      if (closeFallbackRef.current) {
        clearTimeout(closeFallbackRef.current);
        closeFallbackRef.current = null;
      }
    };
  }, [progress, reduceMotion, sheet]);

  const animateClose = useCallback(() => {
    if (closingRef.current) return;
    closingRef.current = true;
    cancelAnimation(progress);
    if (reduceMotion) {
      finishClose();
      return;
    }
    let completed = false;
    const done = () => {
      if (completed) return;
      completed = true;
      finishClose();
    };
    closeFallbackRef.current = setTimeout(done, BUZZ_MOTION.popover.exitDurationMs + 80);
    progress.value = withTiming(
      0,
      {
        duration: BUZZ_MOTION.popover.exitDurationMs,
        easing: BUZZ_REANIMATED_EASING.popoverExit,
      },
      () => {
        runOnJS(done)();
      },
    );
  }, [finishClose, progress, reduceMotion]);

  const popoverAnimatedStyle = useAnimatedStyle(() => {
    const scale = interpolate(progress.value, [0, 1], [BUZZ_MOTION.popover.startScale, 1]);
    const translateY = interpolate(progress.value, [0, 1], [travel, 0]);
    const translateX = interpolate(progress.value, [0, 1], [anchorShiftX, 0]);
    return {
      opacity: progress.value,
      transform: [{ translateX }, { translateY }, { scale }],
    };
  }, [anchorShiftX, travel]);

  const pressedBgColor =
    mode === 'dark' ? colors.surfaceContainerHighest : colors.surfaceContainerHigh;

  const renderRows = (inSheet: boolean) => {
    const ListScroll = inSheet ? GestureScrollView : ScrollView;
    const rows = items.map((item, idx) => (
      <WorkspaceMenuRow
        key={item.id ?? item.label}
        item={item}
        inSheet={inSheet}
        showDivider={inSheet && idx > 0}
        outlineColor={colors.outline}
        primaryColor={colors.primary}
        onSurfaceColor={colors.onSurface}
        pressedBgColor={pressedBgColor}
      />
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
        backdropLabel={t('common:actions.closeMenu', 'Close menu')}
        scrollOffsetRef={sheetScroll.scrollOffsetRef}
        scrollAtTop={sheetScroll.atTop}
        bottomPadding={10}
      >
        {renderRows(true)}
      </BuzzBottomSheet>
    );
  }

  const menuWidth = Math.min(width - 32, 240);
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
        accessibilityLabel={t('common:actions.closeMenu', 'Close menu')}
        onPress={animateClose}
        style={StyleSheet.absoluteFill}
      />
      <Animated.View
        accessibilityViewIsModal
        onAccessibilityEscape={animateClose}
        style={[
          styles.popupShadow,
          placement,
          {
            width: menuWidth,
            maxHeight: height * 0.75,
            shadowOpacity: mode === 'dark' ? 0.42 : 0.14,
          },
          popoverAnimatedStyle,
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
});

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
