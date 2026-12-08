import { Ionicons } from '@expo/vector-icons';
import { useCallback, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { Pressable } from 'react-native';
import { Stack, useRouter } from 'expo-router';
import { useBuzzTheme } from '@/theme/ThemeProvider';

const backButtonStyle = {
  width: 44,
  height: 44,
  alignItems: 'flex-start',
  justifyContent: 'center',
} as const;

export default function WorkspaceLayout() {
  const { t } = useTranslation();
  const router = useRouter();
  const { colors } = useBuzzTheme();
  const indexScreenOptions = useMemo(
    () => ({ headerShown: false, title: t('chat:messages.title', 'Messages') }),
    [t],
  );
  const handleBack = useCallback(() => {
    if (router.canGoBack()) router.back();
    else router.replace('/');
  }, [router]);
  const headerLeft = useCallback(
    () => (
      <Pressable
        testID="workspace-back"
        accessibilityRole="button"
        accessibilityLabel={t('chat:messages.backToMessages', 'Back to Messages')}
        onPress={handleBack}
        hitSlop={8}
        style={backButtonStyle}
      >
        <Ionicons name="chevron-back" color={colors.onSurface} size={24} />
      </Pressable>
    ),
    [colors.onSurface, handleBack, t],
  );
  const screenOptions = useMemo(
    () => ({
      headerTitle: '',
      headerLeft,
      headerBackTitle: t('chat:messages.title', 'Messages'),
      headerShadowVisible: false,
      headerTintColor: colors.onSurface,
      headerStyle: { backgroundColor: colors.surface },
    }),
    [colors.onSurface, colors.surface, headerLeft, t],
  );
  return (
    <Stack screenOptions={screenOptions}>
      <Stack.Screen name="index" options={indexScreenOptions} />
      <Stack.Screen name="activity" />
      <Stack.Screen name="agents" />
    </Stack>
  );
}
