import { CopyFeedbackProvider, useCopyFeedback, useToast } from '@/components/CopyFeedback';
import { Ionicons } from '@expo/vector-icons';
import { buzzTypography } from '@buzz-botmux/design-tokens';
import { useQuery } from '@tanstack/react-query';
import { useLocalSearchParams, useRouter } from 'expo-router';
import React, { useState } from 'react';
import {
  ActivityIndicator,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
} from 'react-native';
import { BuzzAvatar } from '@/components/BuzzAvatar';
import {
  PresenceBadge,
  ProfileSheet,
  useCloseProfileScreen,
} from '@/components/ProfileSurface';
import { useBubai } from '@/store/BubaiProvider';
import { useBuzzTheme } from '@/theme/ThemeProvider';

export default function AgentProfile() {
  // Android presents this screen in a separate native modal layer above the app's toast host.
  if (Platform.OS === 'android') {
    return <CopyFeedbackProvider><AgentProfileContent /></CopyFeedbackProvider>;
  }
  return <AgentProfileContent />;
}

function AgentProfileContent() {
  const { id, channelId } = useLocalSearchParams<{
    id: string;
    channelId?: string;
  }>();
  const router = useRouter();
  const close = useCloseProfileScreen();
  const { colors } = useBuzzTheme();
  const { width } = useWindowDimensions();
  const {
    client,
    currentUserId,
    participants,
    refreshBootstrap,
    serverUrl,
    activeOrgId,
  } = useBubai();
  const [opening, setOpening] = useState(false);
  const copy = useCopyFeedback();
  const toast = useToast();
  const details = useQuery({
    queryKey: ['agent-profile', serverUrl, activeOrgId, currentUserId, id],
    queryFn: async () =>
      (await client!.getAgentDetail(id, currentUserId)).agent,
    enabled: Boolean(client && id),
  });
  const agent =
    details.data ??
    participants.find((item) => item.role === 'agent' && item.id === id);
  async function message() {
    if (!agent || !client || opening) return;
    setOpening(true);
    try {
      const result = await client.openDm({
        userId: currentUserId,
        targetId: agent.id,
        targetRole: 'agent',
        targetName: agent.name,
      });
      void refreshBootstrap();
      router.replace({
        pathname: '/channel/[id]',
        params: { id: result.channel.id },
      });
    } catch (err) {
      toast(`打开私聊失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setOpening(false);
    }
  }
  return (
    <ProfileSheet onClose={close} testID="agent-profile-sheet">
      {agent ? (
        <>
          <View style={styles.identity}>
            <BuzzAvatar
              name={agent.name}
              uri={agent.avatarUrl}
              size={Math.min((width - 40) / 2, 192)}
              isAgent
              backgroundColor={colors.surfaceContainerLow}
            />
            <View style={styles.status}>
              <PresenceBadge online={agent.status === 'online'} />
            </View>
          </View>
          <Text
            style={[
              buzzTypography.title,
              styles.name,
              { color: colors.onSurface },
            ]}
          >
            {agent.name}
          </Text>
          {!!agent.description && (
            <Text
              style={[
                buzzTypography.body,
                styles.description,
                { color: colors.onSurfaceVariant },
              ]}
            >
              {agent.description}
            </Text>
          )}
          <View style={styles.actions}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="发消息"
              testID="agent-message"
              disabled={opening}
              onPress={() => void message()}
              style={[
                styles.tile,
                { backgroundColor: colors.surfaceContainerHigh },
              ]}
            >
              <Ionicons
                name="chatbubble-outline"
                size={23}
                color={colors.onSurface}
              />
              <Text style={[buzzTypography.label, { color: colors.onSurface }]}>
                {opening ? '正在打开…' : '发消息'}
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="复制智能体 ID"
              testID="agent-copy-id"
              onPress={() => copy(agent.id, '已复制智能体 ID')}
              style={[
                styles.tile,
                { backgroundColor: colors.surfaceContainerHigh },
              ]}
            >
              <Ionicons
                name="copy-outline"
                size={23}
                color={colors.onSurface}
              />
              <Text style={[buzzTypography.label, { color: colors.onSurface }]}>
                复制 ID
              </Text>
            </Pressable>
          </View>
          <View style={styles.options}>
            <Pressable
              accessibilityRole="button"
              onPress={() =>
                router.push({
                  pathname: '/agent/activity/[id]',
                  params: channelId ? { id, channelId } : { id },
                })
              }
              testID="agent-activity"
              style={styles.manage}
            >
              <Text
                style={[
                  buzzTypography.label,
                  { color: colors.onSurfaceVariant },
                ]}
              >
                查看活动
              </Text>
              <Ionicons
                name="pulse"
                size={16}
                color={colors.onSurfaceVariant}
              />
            </Pressable>
            <Pressable
              accessibilityRole="button"
              onPress={() =>
                router.replace({
                  pathname: '/agent/manage/[id]',
                  params: channelId ? { id, channelId } : { id },
                })
              }
              testID="agent-manage"
              style={styles.manage}
            >
              <Text
                style={[
                  buzzTypography.label,
                  { color: colors.onSurfaceVariant },
                ]}
              >
                管理与运行记录
              </Text>
              <Ionicons
                name="chevron-forward"
                size={16}
                color={colors.onSurfaceVariant}
              />
            </Pressable>
          </View>
        </>
      ) : details.isLoading ? (
        <ActivityIndicator style={{ margin: 32 }} />
      ) : (
        <Pressable onPress={() => void details.refetch()}>
          <Text style={{ color: colors.onSurface, padding: 20 }}>
            无法加载智能体，点按重试
          </Text>
        </Pressable>
      )}
    </ProfileSheet>
  );
}
const styles = StyleSheet.create({
  identity: { alignItems: 'center', paddingTop: 8, paddingBottom: 14 },
  status: { position: 'absolute', bottom: 0 },
  name: { marginTop: 12, textAlign: 'center', fontWeight: '700' },
  description: { textAlign: 'center', marginTop: 6 },
  actions: { flexDirection: 'row', gap: 8, marginTop: 16 },
  tile: {
    minHeight: 80,
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 7,
    borderRadius: 20,
  },
  options: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 12,
    justifyContent: 'center',
  },
  manage: {
    minHeight: 44,
    flexDirection: 'row',
    gap: 5,
    justifyContent: 'center',
    alignItems: 'center',
    marginTop: 2,
  },
});
