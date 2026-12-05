import { Ionicons } from '@expo/vector-icons';
import { buzzRadii, buzzTypography } from '@buzz-botmux/design-tokens';
import { Stack, useRouter } from 'expo-router';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { CommunityMembers } from '@/components/CommunityMembers';
import { RoundClose, useCloseProfileScreen } from '@/components/ProfileSurface';
import { useBubai } from '@/store/BubaiProvider';
import { useBuzzTheme } from '@/theme/ThemeProvider';

export default function CommunityRoster() {
  const { colors } = useBuzzTheme();
  const { authToken, activeOrgId } = useBubai();
  const close = useCloseProfileScreen();
  const router = useRouter();
  return (
    <SafeAreaView style={[styles.root, { backgroundColor: colors.surface }]}>
      <Stack.Screen options={{ headerShown: false }} />
      <View style={styles.header}>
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
        contentContainerStyle={styles.scroll}
      >
        {authToken && activeOrgId ? (
          <View
            style={[
              styles.card,
              {
                backgroundColor: colors.surfaceContainerLowest,
                borderColor: colors.outlineVariant,
              },
            ]}
          >
            <CommunityMembers initiallyExpanded />
          </View>
        ) : (
          <View
            style={[
              styles.emptyCard,
              {
                backgroundColor: colors.surfaceContainerLowest,
                borderColor: colors.outlineVariant,
              },
            ]}
          >
            <View style={[styles.emptyIcon, { backgroundColor: colors.surfaceContainerLow }]}>
              <Ionicons name="people-outline" size={24} color={colors.onSurface} />
            </View>
            <Text style={[buzzTypography.titleSmall, { color: colors.onSurface, textAlign: 'center' }]}>
              {authToken ? '请先选择一个社区' : '登录后查看社区成员'}
            </Text>
            <Text style={[buzzTypography.caption, { color: colors.onSurfaceVariant, textAlign: 'center' }]}>
              {authToken
                ? '切换或加入社区后即可管理成员与邀请记录。'
                : '登录账号后即可查看成员列表、角色与待处理邀请。'}
            </Text>
            {!authToken && (
              <Pressable
                accessibilityRole="button"
                onPress={() => router.push('/connect?resume=1')}
                style={({ pressed }) => [
                  styles.primaryBtn,
                  { backgroundColor: colors.primary, opacity: pressed ? 0.85 : 1 },
                ]}
              >
                <Text style={[buzzTypography.label, { color: colors.onPrimary }]}>
                  前往登录
                </Text>
              </Pressable>
            )}
          </View>
        )}
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 16,
    minHeight: 58,
  },
  scroll: {
    paddingHorizontal: 16,
    paddingTop: 8,
    paddingBottom: 28,
  },
  card: {
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  emptyCard: {
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 24,
    paddingVertical: 32,
    alignItems: 'center',
    gap: 10,
  },
  emptyIcon: {
    width: 52,
    height: 52,
    borderRadius: 26,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 2,
  },
  primaryBtn: {
    minHeight: 42,
    paddingHorizontal: 22,
    borderRadius: buzzRadii.pill,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 6,
  },
});
