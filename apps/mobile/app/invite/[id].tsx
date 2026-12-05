import { buzzTypography } from '@buzz-botmux/design-tokens';
import { Ionicons } from '@expo/vector-icons';
import { useQuery } from '@tanstack/react-query';
import { useLocalSearchParams, useRouter } from 'expo-router';
import React, { useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useToast } from '@/components/CopyFeedback';
import {
  ProfileSheet,
  useCloseProfileScreen,
} from '@/components/ProfileSurface';
import { mobileGetInvite, mobileInviteDecision } from '@/services/auth';
import { useBubai } from '@/store/BubaiProvider';
import { useBuzzTheme } from '@/theme/ThemeProvider';

export default function Invite() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const {
    authToken,
    serverUrl,
    reloadAccount,
    activeOrgId,
    switchOrganization,
    currentUserId,
    authUser,
  } = useBubai();
  const { colors } = useBuzzTheme();
  const toast = useToast();
  const router = useRouter();
  const close = useCloseProfileScreen();
  const [refreshNeeded, setRefreshNeeded] = useState(false);
  const [joined, setJoined] = useState<{ id: string; name: string } | null>(
    null,
  );
  const [pending, setPending] = useState<'accept' | 'decline' | null>(null);
  const invite = useQuery({
    queryKey: ['invite', serverUrl, currentUserId, id],
    enabled: Boolean(authToken && serverUrl && id),
    queryFn: () => mobileGetInvite(serverUrl!, authToken!, id),
  });
  async function decide(accept: boolean) {
    if (!serverUrl || !authToken || !invite.data || pending) return;
    setPending(accept ? 'accept' : 'decline');
    try {
      await mobileInviteDecision(serverUrl, authToken, id, accept);
      if (!accept) {
        router.dismissTo('/(tabs)');
        return;
      }
      setJoined({
        id: invite.data.organizationId,
        name: invite.data.organizationName || '社区',
      });
      try {
        await reloadAccount();
      } catch {
        setRefreshNeeded(true);
      }
    } catch (error) {
      toast(`处理邀请失败：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setPending(null);
    }
  }
  let host = '';
  if (serverUrl) {
    try {
      host = new URL(serverUrl).host;
    } catch {
      host = serverUrl;
    }
  }
  const actionDisabled = Boolean(pending || !invite.data);
  if (joined) {
    const enter = async () => {
      if (pending) return;
      setPending('accept');
      try {
        if (refreshNeeded) await reloadAccount();
        if (joined.id !== activeOrgId) await switchOrganization(joined.id);
        router.dismissTo('/(tabs)');
      } catch (err) {
        toast(`已加入社区，刷新失败：${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setPending(null);
      }
    };
    return (
      <ProfileSheet
        closeButton={false}
        onClose={() => void enter()}
        testID="invite-joined-sheet"
      >
        <View style={styles.header}>
          <Ionicons
            name="checkmark-circle-outline"
            size={48}
            color={colors.onSurface}
          />
        </View>
        <Text
          accessibilityRole="header"
          style={[buzzTypography.title, { color: colors.onSurface }]}
        >
          已加入 {joined.name}
        </Text>
        <Pressable
          accessibilityRole="button"
          testID="enter-community"
          disabled={!!pending}
          onPress={() => void enter()}
          style={[
            styles.continue,
            { backgroundColor: colors.surfaceContainerLow },
          ]}
        >
          <Text style={[buzzTypography.label, { color: colors.onSurface }]}>
            进入社区
          </Text>
        </Pressable>
      </ProfileSheet>
    );
  }
  return (
    <ProfileSheet
      closeButton={false}
      onClose={() => {
        if (!pending) close();
      }}
      testID="invite-sheet"
    >
      <View style={styles.header}>
        <Ionicons
          name="person-add-outline"
          color={colors.onSurface}
          size={40}
        />
      </View>
      <Text
        accessibilityRole="header"
        style={[buzzTypography.title, { color: colors.onSurface }]}
      >
        {authToken ? '加入这个社区？' : '社区邀请'}
      </Text>
      {!!invite.data?.organizationName && (
        <Text style={[buzzTypography.body, { color: colors.onSurface }]}>
          {invite.data.organizationName}
        </Text>
      )}
      {!!host && (
        <>
          <Text
            style={[
              buzzTypography.body,
              styles.explanation,
              { color: colors.onSurfaceVariant },
            ]}
          >
            加入前，请核对社区服务器地址。
          </Text>
          <View
            style={[
              styles.host,
              {
                backgroundColor: colors.surfaceContainerLowest,
                borderColor: colors.outlineVariant,
              },
            ]}
          >
            <Ionicons name="globe-outline" size={16} color={colors.onSurfaceVariant} />
            <Text
              selectable
              numberOfLines={1}
              style={[styles.hostText, { color: colors.onSurface }]}
            >
              {host}
            </Text>
          </View>
        </>
      )}
      {!!authUser && (
        <Text
          style={[buzzTypography.bodySmall, { color: colors.onSurfaceVariant }]}
        >
          你将以 {authUser.name} 的身份加入。
        </Text>
      )}
      {invite.error && (
        <Pressable
          accessibilityRole="button"
          onPress={() => void invite.refetch()}
        >
          <Text style={[buzzTypography.bodySmall, { color: colors.error }]}>
            {invite.error.message} · 重试
          </Text>
        </Pressable>
      )}
      {invite.isLoading && <ActivityIndicator />}
      <View style={styles.actions}>
        <Pressable
          accessibilityRole="button"
          disabled={!!pending}
          style={({ pressed }) => [
            styles.button,
            {
              backgroundColor: pressed ? colors.surfaceContainerLow : colors.surfaceContainerLowest,
              borderColor: colors.outlineVariant,
              borderWidth: StyleSheet.hairlineWidth,
            },
          ]}
          onPress={close}
        >
          <Text style={[buzzTypography.label, { color: colors.onSurface }]}>
            取消
          </Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={authToken ? '接受邀请' : '登录后查看邀请'}
          disabled={authToken ? actionDisabled : false}
          onPress={() =>
            authToken ? void decide(true) : router.push('/connect?resume=1')
          }
          style={({ pressed }) => [
            styles.button,
            {
              backgroundColor: colors.primary,
              opacity: authToken && actionDisabled ? 0.45 : pressed ? 0.85 : 1,
            },
          ]}
        >
          {authToken && (
            <Ionicons name="checkmark" size={18} color={colors.onPrimary} />
          )}
          <Text style={[buzzTypography.label, { color: colors.onPrimary }]}>
            {authToken
              ? pending === 'accept'
                ? '正在加入…'
                : '加入'
              : '登录后查看邀请'}
          </Text>
        </Pressable>
      </View>
      {authToken && (
        <Pressable
          accessibilityRole="button"
          disabled={actionDisabled}
          style={styles.decline}
          onPress={() =>
            Alert.alert('拒绝此邀请？', undefined, [
              { text: '取消', style: 'cancel' },
              {
                text: '拒绝',
                style: 'destructive',
                onPress: () => void decide(false),
              },
            ])
          }
        >
          <Text
            style={[buzzTypography.caption, { color: colors.onSurfaceVariant }]}
          >
            拒绝邀请
          </Text>
        </Pressable>
      )}
    </ProfileSheet>
  );
}
const styles = StyleSheet.create({
  header: { paddingTop: 20, paddingBottom: 16, alignItems: 'center' },
  explanation: { marginTop: 8 },
  host: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    marginVertical: 10,
  },
  hostText: {
    fontSize: 14,
    fontWeight: '600',
    flex: 1,
  },
  actions: { flexDirection: 'row', gap: 12, marginTop: 24 },
  button: {
    flex: 1,
    borderRadius: 12,
    minHeight: 44,
    flexDirection: 'row',
    gap: 6,
    alignItems: 'center',
    justifyContent: 'center',
  },
  continue: {
    minHeight: 48,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 24,
    borderRadius: 12,
  },
  decline: { minHeight: 44, alignItems: 'center', justifyContent: 'center' },
});
