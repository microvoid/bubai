import type { MessageReminder } from '@buzz-botmux/chat-client';
import { Ionicons } from '@expo/vector-icons';
import { useQuery } from '@tanstack/react-query';
import { useFocusEffect, useRouter } from 'expo-router';
import { useCallback, useEffect, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { useBubai } from '@/store/BubaiProvider';
import { useBuzzTheme } from '@/theme/ThemeProvider';
import type { ReminderTarget } from './ReminderPicker';

export function useReminders(active: boolean) {
  const { client, serverUrl, activeOrgId, currentUserId } = useBubai();
  return useQuery({
    queryKey: ['reminders', serverUrl, activeOrgId, currentUserId],
    enabled: Boolean(active && client && currentUserId),
    queryFn: () => client!.listMessageReminders(currentUserId),
  });
}

export function useOpenReminder() {
  const router = useRouter();
  return (r: ReminderTarget) => router.push(r.threadId ? {
    pathname: '/thread/[channelId]/[rootId]', params: { channelId: r.channelId, rootId: r.threadId, messageId: r.messageId },
  } : { pathname: '/channel/[id]', params: { id: r.channelId, messageId: r.messageId } });
}

export function ActivityReminders({ rows, loading, error, refresh, reschedule }: {
  rows: MessageReminder[]; loading: boolean; error: boolean; refresh: () => Promise<unknown>; reschedule: (row: MessageReminder) => void;
}) {
  const { colors } = useBuzzTheme();
  const open = useOpenReminder();
  const [now, setNow] = useState(Date.now);
  useFocusEffect(useCallback(() => { setNow(Date.now()); void refresh(); }, [refresh]));
  const nextDue = rows.find(row => row.dueAt > now)?.dueAt;
  useEffect(() => {
    if (!nextDue) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.min(2147483646, Math.max(1, nextDue - Date.now())));
    return () => clearTimeout(timer);
  }, [nextDue, now]);
  if (!rows.length) return <Text style={{ paddingVertical: 48, textAlign: 'center', color: colors.onSurfaceVariant }}>
    {loading ? '正在加载提醒…' : error ? '提醒加载失败，下拉重试' : '暂无提醒'}
  </Text>;
  return <View>{rows.map(row => {
    const due = row.dueAt <= now;
    return <Pressable key={row.messageId} testID={'reminder-row-' + row.messageId} accessibilityRole="button"
      onPress={() => open(row)} onLongPress={() => reschedule(row)}
      style={{ minHeight: 64, flexDirection: 'row', alignItems: 'center', gap: 14, paddingHorizontal: 12, paddingVertical: 8 }}>
      <Ionicons name={due ? 'notifications-outline' : 'time-outline'} size={20} color={due ? colors.primary : colors.onSurfaceVariant} />
      <View style={{ flex: 1, gap: 4 }}><Text numberOfLines={2} style={{ fontSize: 16, color: colors.onSurface }}>{row.preview || '提醒'}</Text>
        <Text style={{ color: colors.onSurfaceVariant }}>{due ? '已到提醒时间' : '提醒时间 ' + new Date(row.dueAt).toLocaleString()}</Text>
      </View>
    </Pressable>;
  })}</View>;
}
