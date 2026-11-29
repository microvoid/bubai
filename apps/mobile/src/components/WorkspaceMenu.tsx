import { Ionicons } from '@expo/vector-icons';
import type { ComponentProps } from 'react';
import { Modal, Platform, Pressable, ScrollView, StyleSheet, Text, View, useWindowDimensions } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useBuzzTheme } from '@/theme/ThemeProvider';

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
  const sheet = position === 'sheet';
  const menuWidth = sheet ? width : Math.min(width - 32, 240);
  const placement =
    typeof position === 'object'
      ? {
          left: Math.max(8, Math.min(position.left, width - menuWidth - 8)),
          top: Math.max(insets.top, Math.min(position.top, height / 2)),
        }
      : position === 'bottom'
        ? {
            // Keep the New capsule visible as its two neighbors merge into it.
            bottom: Platform.OS === 'ios' ? Math.max(4, insets.bottom) + iosWorkspaceDockHeight + 8 : Math.max(8, insets.bottom),
            left: (width - menuWidth) / 2,
          }
        : sheet
          ? { bottom: 0, left: 0 }
          : { top: insets.top + 4, ...(position === 'top-right' ? { right: 16 } : { left: 16 }) };
  return (
    <Modal
      transparent
      statusBarTranslucent
      navigationBarTranslucent
      animationType="fade"
      onRequestClose={close}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="关闭菜单"
        onPress={close}
        style={[StyleSheet.absoluteFill, { backgroundColor: sheet ? colors.scrim : 'transparent' }]}
      />
      <View
        accessibilityViewIsModal
        style={[
          styles.popup,
          placement,
          {
            width: menuWidth,
            maxHeight: height * 0.75,
            backgroundColor: colors.surfaceContainerHigh,
            paddingBottom: sheet ? Math.max(10, insets.bottom) : 6,
          },
        ]}
      >
        {title && <Text style={[styles.title, { color: colors.onSurfaceVariant }]}>{title}</Text>}
        <ScrollView bounces={false} keyboardShouldPersistTaps="handled">
          {items.map((item) => (
            <Pressable
              key={item.id ?? item.label}
              testID={item.id}
              accessibilityRole="button"
              accessibilityLabel={item.label}
              accessibilityHint={item.hint}
              accessibilityState={{ disabled: !item.onPress, selected: item.selected }}
              disabled={!item.onPress}
              onPress={item.onPress}
              style={({ pressed }) => [styles.row, { opacity: !item.onPress ? 0.4 : pressed ? 0.65 : 1 }]}
            >
              {item.icon && <Ionicons name={item.icon} size={19} color={colors.onSurface} />}
              <Text numberOfLines={2} style={[styles.label, { color: colors.onSurface }]}>
                {item.label}
              </Text>
              {item.selected && <Ionicons name="checkmark" size={18} color={colors.onSurface} />}
            </Pressable>
          ))}
        </ScrollView>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  popup: { position: 'absolute', borderRadius: 24, overflow: 'hidden', paddingVertical: 6 },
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
