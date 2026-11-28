import type { ChatMessage } from '@buzz-botmux/chat-client';
import { buzzTypography } from '@buzz-botmux/design-tokens';
import { Ionicons } from '@expo/vector-icons';
import { useLocalSearchParams } from 'expo-router';
import React, { useEffect, useState } from 'react';
import {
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
  useEffect(() => {
    setMessages([]);
    return subscribeWsEvents((event) => {
      if (event.type === 'message.deleted') {
        setMessages((rows) =>
          rows.filter((item) => item.id !== event.payload.id),
        );
        return;
      }
      if (event.type !== 'message.created' && event.type !== 'message.updated')
        return;
      const msg = event.payload;
      if (
        msg.senderRole !== 'agent' ||
        msg.senderId !== id ||
        (channelId && msg.channelId !== channelId)
      )
        return;
      setMessages((rows) => {
        const i = rows.findIndex((row) => row.id === msg.id);
        if (i >= 0) return rows.map((row) => (row.id === msg.id ? msg : row));
        return [...rows.slice(-99), msg];
      });
    });
  }, [id, channelId, activeOrgId, serverUrl, currentUserId, subscribeWsEvents]);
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
          显示从现在起收到的智能体活动。
        </Text>
        <View
          style={{
            height: StyleSheet.hairlineWidth,
            marginTop: 8,
            backgroundColor: colors.outlineVariant,
          }}
        />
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
