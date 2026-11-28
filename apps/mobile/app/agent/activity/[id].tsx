import type { ChatMessage } from '@buzz-botmux/chat-client';
import { buzzTypography } from '@buzz-botmux/design-tokens';
import { Ionicons } from '@expo/vector-icons';
import { useLocalSearchParams } from 'expo-router';
import React, { useEffect, useState } from 'react';
import {
  Pressable,
  ActivityIndicator,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
} from 'react-native';
import {
  ProfileSheet,
  useCloseProfileScreen,
} from '@/components/ProfileSurface';
import { AgentProgressCard } from '@/components/AgentProgressCard';
import { useBubai } from '@/store/BubaiProvider';
import { useBuzzTheme } from '@/theme/ThemeProvider';

export default function AgentActivity() {
  const { id, channelId } = useLocalSearchParams<{
    id: string;
    channelId?: string;
  }>();
  const {
    client,
    participants,
    wsState,
    subscribeWsEvents,
    activeOrgId,
    serverUrl,
    currentUserId,
  } = useBubai();
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const { colors } = useBuzzTheme();
  const { height } = useWindowDimensions();
  const close = useCloseProfileScreen();
  const [historyError, setHistoryError] = useState(false);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let mounted = true;
    const live = new Map<string, ChatMessage | null>();
    let previous: ChatMessage[] = [];
    let loading = true;
    const display = () => {
      const merged = new Map(previous.map(msg => [msg.id, msg]));
      for (const [key, item] of live) {
        if (item) merged.set(key, item);
        else merged.delete(key);
      }
      const rows = [...merged.values()].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id)).slice(-100);
      if (!loading) { previous = rows; live.clear(); }
      setMessages(rows);
    };
    setMessages([]);
    setHistoryError(false);
    const unsubscribe = subscribeWsEvents(event => {
      if (event.type === 'message.deleted') {
        if (channelId && event.payload.channelId !== channelId) return;
        live.set(event.payload.id, null);
      } else if (event.type === 'message.created' || event.type === 'message.updated') {
        const msg = event.payload;
        if (msg.senderRole !== 'agent' || msg.senderId !== id || (channelId && msg.channelId !== channelId)) return;
        live.set(msg.id, msg);
      } else return;
      display();
    });
    if (client && id) {
      client.getAgentActivity(id, currentUserId, channelId).then(result => {
        if (!mounted) return;
        loading = false;
        previous = result.messages;
        display();
      }).catch(() => { loading = false; if (mounted) { setHistoryError(true); display(); } });
    }
    return () => { mounted = false; unsubscribe(); };
  }, [id, channelId, client, activeOrgId, serverUrl, currentUserId, wsState, retry, subscribeWsEvents]);
  const agent = participants.find((p) => p.id === id && p.role === 'agent');
  const connection = {
    open: { label: '实时', color: colors.success },
    connecting: { label: '连接中', color: colors.onSurfaceVariant },
    reconnecting: { label: '重新连接中', color: colors.onSurfaceVariant },
    closed: { label: '未连接', color: colors.onSurfaceVariant },
  }[wsState];
  return (
    <ProfileSheet onClose={close} testID="agent-activity-sheet">
      <View style={{ minHeight: height * 0.72 }}>
        <View style={styles.header}>
          <Ionicons
            name="hardware-chip-outline"
            size={18}
            color={colors.onSurface}
          />
          <Text
            accessibilityRole="header"
            style={[buzzTypography.title, { color: colors.onSurface, flex: 1 }]}
          >
            {agent?.name || '智能体活动'}
          </Text>
          <View
            style={[styles.badge, { backgroundColor: connection.color + '22' }]}
          >
            <View style={[styles.dot, { backgroundColor: connection.color }]} />
            <Text style={[buzzTypography.caption, { color: connection.color }]}>
              {connection.label}
            </Text>
          </View>
        </View>
        <Text
          style={[buzzTypography.bodySmall, { color: colors.onSurfaceVariant }]}
        >
          最近的消息和运行进度会在这里实时更新。
        </Text>
        <View
          style={{
            height: StyleSheet.hairlineWidth,
            marginTop: 8,
            backgroundColor: colors.outlineVariant,
          }}
        />
        {historyError && <Pressable accessibilityRole="button" onPress={() => setRetry(value => value + 1)}>
          <Text style={{ color: colors.primary }}>活动记录加载失败，点击重试</Text>
        </Pressable>}
        {messages.length ? (
          messages.map((msg) => (
            <View
              key={msg.id}
              style={[
                styles.event,
                { backgroundColor: colors.surfaceContainerLow },
              ]}
            >
              <Text
                style={[
                  buzzTypography.caption,
                  { color: colors.onSurfaceVariant },
                ]}
              >
                {new Date(msg.createdAt).toLocaleTimeString()}
              </Text>
              {msg.card && (
                <AgentProgressCard
                  card={msg.card}
                  textColor={colors.onSurface}
                />
              )}
              {!!(msg.content || msg.attachments?.length) && (
                <Text
                  selectable
                  style={[buzzTypography.body, { color: colors.onSurface }]}
                >
                  {msg.content ||
                    msg.attachments?.map((f) => f.name).join('、') ||
                    '消息'}
                </Text>
              )}
            </View>
          ))
        ) : (
          <View style={styles.empty}>
            {wsState !== 'closed' && (
              <ActivityIndicator color={colors.onSurfaceVariant} />
            )}
            <Text
              style={[
                buzzTypography.bodySmall,
                { color: colors.onSurfaceVariant },
              ]}
            >
              {wsState === 'closed' ? '未连接' : '等待活动…'}
            </Text>
          </View>
        )}
      </View>
    </ProfileSheet>
  );
}
const styles = StyleSheet.create({
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginBottom: 2,
  },
  empty: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 8 },
  badge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    borderRadius: 12,
    paddingHorizontal: 8,
    paddingVertical: 3,
  },
  dot: { width: 6, height: 6, borderRadius: 3 },
  event: { borderRadius: 16, gap: 5, padding: 12, marginTop: 10 },
});
