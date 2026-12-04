import { Ionicons } from '@expo/vector-icons';
import { buzzTypography } from '@buzz-botmux/design-tokens';
import { useRouter } from 'expo-router';
import React, { type ReactNode } from 'react';
import {
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useBuzzTheme } from '@/theme/ThemeProvider';
import { BuzzBottomSheet, useSheetScrollOffset } from './BuzzBottomSheet';
import { NavigationGlass } from './NavigationGlass';

export function RoundClose({
  onPress,
  background,
  testID = 'workspace-back',
}: {
  onPress: () => void;
  background?: string;
  testID?: string;
}) {
  const { colors, mode } = useBuzzTheme();
  return (
    <NavigationGlass
      appearance={mode}
      fallbackColor={background ?? colors.surfaceContainerHigh}
      style={styles.roundGlass}
    >
      <Pressable
        onPress={onPress}
        accessibilityRole="button"
        accessibilityLabel="关闭"
        testID={testID}
        hitSlop={5}
        style={({ pressed }) => [
          styles.round,
          Platform.OS !== 'ios' && { opacity: pressed ? 0.7 : 1 },
        ]}
      >
        <Ionicons name="close" color={colors.onSurface} size={22} />
      </Pressable>
    </NavigationGlass>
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
  const sheetScroll = useSheetScrollOffset();
  return (
    <BuzzBottomSheet
      visible
      mode="embedded"
      onClose={onClose}
      testID={testID}
      backdropLabel="关闭面板"
      scrollOffsetRef={sheetScroll.scrollOffsetRef}
      scrollAtTop={sheetScroll.atTop}
      surfaceColor={colors.surfaceContainer}
      bottomPadding={4}
      header={
        closeButton ? (
          <View style={styles.sheetHeader}>
            <RoundClose onPress={onClose} testID="sheet-close" />
          </View>
        ) : undefined
      }
    >
      <ScrollView
        bounces={false}
        keyboardShouldPersistTaps="handled"
        onScroll={sheetScroll.onScroll}
        scrollEventThrottle={sheetScroll.scrollEventThrottle}
        contentContainerStyle={styles.sheetContent}
      >
        {children}
      </ScrollView>
    </BuzzBottomSheet>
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
  roundGlass: {
    alignSelf: 'flex-start',
  },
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
