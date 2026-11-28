import { Ionicons } from '@expo/vector-icons';
import { buzzTypography } from '@buzz-botmux/design-tokens';
import { useRouter } from 'expo-router';
import React, { type ReactNode, useMemo } from 'react';
import {
  PanResponder,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useBuzzTheme } from '@/theme/ThemeProvider';

export function RoundClose({
  onPress,
  background,
  testID = 'workspace-back',
}: {
  onPress: () => void;
  background?: string;
  testID?: string;
}) {
  const { colors } = useBuzzTheme();
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel="关闭"
      testID={testID}
      hitSlop={5}
      style={({ pressed }) => [
        styles.round,
        {
          backgroundColor: background ?? colors.surfaceContainerHigh,
          opacity: pressed ? 0.7 : 1,
        },
      ]}
    >
      <Ionicons name="close" color={colors.onSurface} size={22} />
    </Pressable>
  );
}

export function useCloseProfileScreen() {
  const router = useRouter();
  return () => (router.canGoBack() ? router.back() : router.replace('/'));
}

export function ProfileSheet({
  children,
  onClose,
  closeButton = true,
  testID,
}: {
  children: ReactNode;
  onClose: () => void;
  closeButton?: boolean;
  testID: string;
}) {
  const { colors } = useBuzzTheme();
  const insets = useSafeAreaInsets();
  const pan = useMemo(
    () =>
      PanResponder.create({
        onMoveShouldSetPanResponder: (_, gesture) =>
          gesture.dy > 12 && Math.abs(gesture.dx) < gesture.dy,
        onPanResponderRelease: (_, gesture) => {
          if (gesture.dy > 36 || gesture.vy > 0.8) onClose();
        },
      }),
    [onClose],
  );
  return (
    <View style={styles.overlay} accessibilityViewIsModal>
      <Pressable
        accessible={false}
        onPress={onClose}
        style={[StyleSheet.absoluteFill, { backgroundColor: colors.scrim }]}
      />
      <View
        testID={testID}
        style={[
          styles.sheet,
          {
            backgroundColor: colors.surfaceContainer,
            paddingBottom: Math.max(insets.bottom, 8),
          },
        ]}
      >
        {closeButton && (
          <View style={styles.sheetHeader} {...pan.panHandlers}>
            <RoundClose onPress={onClose} testID="sheet-close" />
          </View>
        )}
        <ScrollView
          bounces={false}
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={styles.sheetContent}
        >
          {children}
        </ScrollView>
      </View>
    </View>
  );
}

export function PresenceBadge({ online }: { online: boolean }) {
  const { colors } = useBuzzTheme();
  return (
    <View
      style={[
        styles.badge,
        {
          backgroundColor: online
            ? colors.success + '28'
            : colors.surfaceContainerHigh,
        },
      ]}
    >
      <Text
        style={[
          buzzTypography.caption,
          { color: online ? colors.success : colors.onSurface },
        ]}
      >
        {online ? '在线' : '离线'}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  round: {
    width: 44,
    height: 44,
    borderRadius: 22,
    alignItems: 'center',
    justifyContent: 'center',
  },
  overlay: { flex: 1, justifyContent: 'flex-end' },
  sheet: {
    borderTopLeftRadius: 28,
    borderTopRightRadius: 28,
    maxHeight: '88%',
    overflow: 'hidden',
  },
  sheetHeader: {
    height: 60,
    paddingTop: 12,
    paddingHorizontal: 12,
    alignItems: 'flex-end',
  },
  sheetContent: { paddingHorizontal: 20, paddingBottom: 12 },
  badge: {
    alignSelf: 'center',
    paddingHorizontal: 12,
    paddingVertical: 4,
    borderRadius: 18,
  },
});
