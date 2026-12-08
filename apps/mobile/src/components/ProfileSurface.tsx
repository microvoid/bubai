import { buzzGrid, buzzTypography } from '@bubai/design-tokens';
import { Ionicons } from '@expo/vector-icons';
import { useRouter } from 'expo-router';
import React, { memo, type ReactNode, useCallback, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  type PressableStateCallbackType,
} from 'react-native';
import { useBuzzTheme } from '@/theme/ThemeProvider';
import { BuzzBottomSheet, useSheetScrollOffset } from './BuzzBottomSheet';
import { NavigationGlass } from './NavigationGlass';
import { SecondarySheetHeader, useSecondaryTokens } from './SecondarySurface';

export const RoundClose = memo(function RoundClose({
  onPress,
  background,
  testID = 'workspace-back',
}: {
  onPress: () => void;
  background?: string;
  testID?: string;
}) {
  const { t } = useTranslation();
  const { colors, mode } = useBuzzTheme();
  const pressableStyle = useCallback(
    ({ pressed }: PressableStateCallbackType) => [
      styles.round,
      Platform.OS !== 'ios' && pressed && styles.pressedFade,
    ],
    [],
  );

  return (
    <NavigationGlass
      appearance={mode}
      fallbackColor={background ?? colors.surfaceContainerHigh}
      style={styles.roundGlass}
    >
      <Pressable
        onPress={onPress}
        accessibilityRole="button"
        accessibilityLabel={t('common:actions.close')}
        testID={testID}
        hitSlop={5}
        style={pressableStyle}
      >
        <Ionicons name="close" color={colors.onSurface} size={22} />
      </Pressable>
    </NavigationGlass>
  );
});

export function useCloseProfileScreen() {
  const router = useRouter();
  return useCallback(
    () => (router.canGoBack() ? router.back() : router.replace('/')),
    [router],
  );
}

export const ProfileSheet = memo(function ProfileSheet({
  children,
  onClose,
  closeButton = true,
  title,
  testID,
}: {
  children: ReactNode;
  onClose: () => void;
  closeButton?: boolean;
  title?: string;
  testID: string;
}) {
  const { t } = useTranslation();
  const tokens = useSecondaryTokens();
  const sheetScroll = useSheetScrollOffset();
  const showHeader = closeButton || Boolean(title);

  return (
    <BuzzBottomSheet
      visible
      mode="embedded"
      onClose={onClose}
      testID={testID}
      backdropLabel={t('common:actions.closePanel', 'Close panel')}
      scrollOffsetRef={sheetScroll.scrollOffsetRef}
      scrollAtTop={sheetScroll.atTop}
      surfaceColor={tokens.sheetBg}
      bottomPadding={4}
      header={
        showHeader ? (
          <SecondarySheetHeader
            title={title}
            onClose={closeButton ? onClose : undefined}
            closeTestID="sheet-close"
            showBorder={Boolean(title)}
          />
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
});

export const PresenceBadge = memo(function PresenceBadge({
  online,
}: {
  online: boolean;
}) {
  const { t } = useTranslation();
  const { colors } = useBuzzTheme();
  const dynamicStyles = useMemo(
    () => ({
      container: {
        backgroundColor: online
          ? `${colors.success}28`
          : colors.surfaceContainerHigh,
      },
      label: {
        color: online ? colors.success : colors.onSurface,
      },
    }),
    [colors.onSurface, colors.success, colors.surfaceContainerHigh, online],
  );

  return (
    <View style={[styles.badge, dynamicStyles.container]}>
      <Text style={[buzzTypography.caption, dynamicStyles.label]}>
        {online ? t('common:status.online') : t('common:status.offline')}
      </Text>
    </View>
  );
});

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
  pressedFade: {
    opacity: 0.7,
  },
  sheetContent: {
    paddingHorizontal: buzzGrid.gutter,
    paddingBottom: buzzGrid.twelve,
  },
  badge: {
    alignSelf: 'center',
    paddingHorizontal: buzzGrid.twelve,
    paddingVertical: buzzGrid.half,
    borderRadius: 18,
  },
});
