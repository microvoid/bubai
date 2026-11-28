import { buzzTypography } from '@buzz-botmux/design-tokens';
import { Stack, useRouter } from 'expo-router';
import { ScrollView, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { CommunityMembers } from '@/components/CommunityMembers';
import { BuzzButton } from '@/components/BuzzComponents';
import { RoundClose, useCloseProfileScreen } from '@/components/ProfileSurface';
import { useBubai } from '@/store/BubaiProvider';
import { useBuzzTheme } from '@/theme/ThemeProvider';

export default function CommunityRoster() {
  const { colors } = useBuzzTheme();
  const { authToken, activeOrgId } = useBubai();
  const close = useCloseProfileScreen();
  const router = useRouter();
  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: colors.surfaceContainer }}>
      <Stack.Screen options={{ headerShown: false }} />
      <View
        style={{
          flexDirection: 'row',
          alignItems: 'center',
          gap: 10,
          paddingHorizontal: 16,
          minHeight: 64,
        }}
      >
        <RoundClose onPress={close} />
        <Text
          accessibilityRole="header"
          style={[buzzTypography.title, { color: colors.onSurface }]}
        >
          社区成员
        </Text>
      </View>
      <ScrollView
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ paddingHorizontal: 8, paddingBottom: 20 }}
      >
        {authToken && activeOrgId ? (
          <CommunityMembers initiallyExpanded />
        ) : authToken ? (
          <Text style={{ color: colors.onSurfaceVariant, padding: 16 }}>
            选择社区后即可查看成员。
          </Text>
        ) : (
          <BuzzButton
            title="登录后查看社区成员"
            onPress={() => router.push('/connect?resume=1')}
          />
        )}
      </ScrollView>
    </SafeAreaView>
  );
}
