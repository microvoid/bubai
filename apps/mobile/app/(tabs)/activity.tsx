import { useQueryClient } from '@tanstack/react-query';
import { displayLabel } from '@/services/displayLabels';
import { ActivityReminders, useOpenReminder, useReminders } from '@/components/ActivityReminders';
import { ReminderPicker, type ReminderTarget } from '@/components/ReminderPicker';
import { ActivityDrafts } from '@/components/ActivityDrafts';
import { useActivity } from '@/store/useActivity';
import { buzzGrid, buzzRadii, buzzTypography } from '@buzz-botmux/design-tokens';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import { Stack, useRouter } from 'expo-router';
import React, { useRef, useState } from 'react';
import { Platform, Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { BuzzBadge, BuzzSectionGroup } from '@/components/BuzzComponents';
import { BuzzBottomSheet } from '@/components/BuzzBottomSheet';
import { NavigationGlass } from '@/components/NavigationGlass';
import { useToast } from '@/components/CopyFeedback';
import { useBubai } from '@/store/BubaiProvider';
import { useBuzzTheme } from '@/theme/ThemeProvider';

import { WorkspaceMenu } from '@/components/WorkspaceMenu';
import { BuzzAvatar } from '@/components/BuzzAvatar';

const kinds = {
  all: '全部',
  thread: '话题',
  mention: '提到我',
  dm: '私聊',
  reminders: '提醒',
  drafts: '草稿',
  asks: '待审批',
  sessions: '终端会话',
} as const;
const senders = { all: '任何人', human: '人员', agent: '智能体' } as const;

function cleanActivityExcerpt(raw?: string | null): string {
  if (!raw) return '';
  return raw
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, (_, alt: string) => (alt.trim() ? `[${alt.trim()}]` : '[图片]'))
    .replace(/\[([^\]]+)\]\((?:https?|file|mailto|bubai-[a-z-]+):[^)]+\)/gi, '$1')
    .replace(/```[^\n]*\n?/g, '')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/(\*\*|__|~~)(.*?)\1/g, '$2')
    .replace(/(^|\s)\*([^*\n]+)\*(?=\s|$)/g, '$1$2')
    .replace(/(^|\n)\s*#{1,6}\s+/g, '$1')
    .replace(/(^|\n)\s*>\s?/g, '$1')
    .replace(/(^|\n)\s*[-*+]\s+/g, '$1')
    .replace(/\s*\n+\s*/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function formatActivityTime(createdAt: string | number): string {
  const date = new Date(createdAt);
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  if (sameDay) {
    return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  const isYesterday =
    date.getFullYear() === yesterday.getFullYear() &&
    date.getMonth() === yesterday.getMonth() &&
    date.getDate() === yesterday.getDate();
  if (isYesterday) return '昨天';
  return `${date.getMonth() + 1}/${date.getDate()}`;
}

export default function ActivityScreen() {
  const router = useRouter();
  const { colors, mode } = useBuzzTheme();
  const { asks, sessions, answerAsk, refreshBootstrap, participants, channels, client, serverUrl, currentUserId, activeOrgId } = useBubai();
  const [filter, setFilter] = useState<keyof typeof kinds>('all');
  const [sender, setSender] = useState<keyof typeof senders>('all');
  const [unread, setUnread] = useState(false);
  const [menu, setMenu] = useState<'kind' | 'sender' | null>(null);
  const [anchor, setAnchor] = useState({ left: 16, top: 100 });
  const activity = useActivity(!unread);
  const toast = useToast();
  const cache = useQueryClient();
  const scope = JSON.stringify([serverUrl, activeOrgId, currentUserId]);
  const [selectedId, setSelectedId] = useState('');
  const selected = activity.data?.items.find(item => item.id === selectedId);
  const [marking, setMarking] = useState(false);
  async function toggleRead() {
    if (!client || !selected || marking) return;
    setMarking(true);
    try {
      await client.setActivityRead(selected, selected.unreadCount === 0);
      setTarget(null);
      await Promise.all([cache.invalidateQueries({ queryKey: ['activity', serverUrl, activeOrgId, currentUserId] }), refreshBootstrap()]);
    } catch (error) {
      toast(`更新已读状态失败：${error instanceof Error ? error.message : String(error)}`);
    } finally { setMarking(false); }
  }
  const reminders = useReminders(filter === 'reminders');
  const openReminder = useOpenReminder();
  const [target, setTarget] = useState<ReminderTarget | null>(null);
  const [chooseTime, setChooseTime] = useState(false);
  const selectReminder = (item: ReminderTarget, showTimes: boolean) => {
    setChooseTime(showTimes);
    setTarget(item);
  };
  const [busyAskId, setBusyAskId] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const onRefresh = async () => {
    setRefreshing(true);
    try {
      await Promise.all([refreshBootstrap(), filter === 'reminders' ? reminders.refetch() : activity.refetch()]);
    } finally {
      setRefreshing(false);
    }
  };

  const handleAnswer = async (ask: (typeof asks)[number], key: string) => {
    setBusyAskId(ask.askId);
    try {
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
      await answerAsk(ask, key);
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    } catch (err) {
      toast(`提交失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusyAskId(null);
    }
  };

  const allItems = activity.data?.items ?? [];
  const totalUnreadCount = allItems.reduce((sum, item) => sum + (item.unreadCount > 0 ? 1 : 0), 0);
  const items = allItems.filter(
    (item) =>
      (filter === 'all' || item.kind === filter) &&
      (sender === 'all' || item.message.senderRole === sender) &&
      (!unread || item.unreadCount > 0),
  );
  const showAsks =
    (filter === 'all' || filter === 'asks') && sender !== 'human' && !unread && asks.length > 0;
  const showSessions =
    (filter === 'all' || filter === 'sessions') && sender !== 'human' && !unread && sessions.length > 0;
  return (
    <SafeAreaView style={[styles.root, { backgroundColor: colors.surface }]}>
      <Stack.Screen options={{ headerShown: false }} />
      <View
        style={[styles.topBar, { justifyContent: 'flex-start', gap: 12, minHeight: 54, paddingBottom: 2 }]}
      >
        <NavigationGlass appearance={mode} fallbackColor={colors.surfaceContainerHigh}>
          <Pressable
            testID="workspace-back"
            accessibilityRole="button"
            accessibilityLabel="关闭动态"
            style={({ pressed }) => [
              styles.close,
              Platform.OS !== 'ios' && pressed && { opacity: 0.65 },
            ]}
            onPress={() => (router.canGoBack() ? router.back() : router.replace('/'))}
          >
            <Ionicons name="close" size={22} color={colors.onSurface} />
          </Pressable>
        </NavigationGlass>
        <Text accessibilityRole="header" style={[buzzTypography.title, { color: colors.onSurface, flex: 1 }]}>
          动态
        </Text>
      </View>
      <View style={styles.filters}>
        {(['kind', 'sender', 'unread'] as const).map((key) => {
          const value =
            key === 'kind'
              ? kinds[filter]
              : key === 'sender'
                ? senders[sender]
                : totalUnreadCount > 0
                  ? `未读 ${totalUnreadCount}`
                  : '未读';
          const active = key === 'kind' ? filter !== 'all' : key === 'sender' ? sender !== 'all' : unread;
          return (
            <NavigationGlass
              key={key}
              appearance={mode}
              fallbackColor={active ? colors.primary : colors.surfaceContainerLowest}
            >
              <Pressable
                testID={'activity-filter-' + key}
                accessibilityRole="button"
                accessibilityLabel={value}
                accessibilityState={{ selected: active }}
                onPress={(event) => {
                  if (key === 'unread') {
                    setUnread((v) => !v);
                    return;
                  }
                  event.currentTarget.measureInWindow((left, top, _width, height) => {
                    setAnchor({ left, top: top + height });
                    setMenu(key);
                  });
                }}
                style={({ pressed }) => [
                  styles.filter,
                  active && { backgroundColor: colors.primary },
                  Platform.OS !== 'ios' && {
                    borderWidth: StyleSheet.hairlineWidth,
                    borderColor: active ? colors.primary : colors.outlineVariant,
                    opacity: pressed ? 0.72 : 1,
                  },
                ]}
              >
                <Text
                  style={[
                    buzzTypography.filter,
                    styles.tabularText,
                    { color: active ? colors.onPrimary : colors.onSurface },
                  ]}
                >
                  {value}
                </Text>
                {key !== 'unread' && (
                  <Ionicons
                    name="chevron-down"
                    size={12}
                    color={active ? colors.onPrimary : colors.onSurfaceVariant}
                  />
                )}
              </Pressable>
            </NavigationGlass>
          );
        })}
      </View>
      {menu && (
        <WorkspaceMenu
          close={() => setMenu(null)}
          position={anchor}
          items={
            menu === 'kind'
              ? (Object.keys(kinds) as (keyof typeof kinds)[]).map((key) => ({
                  label: kinds[key],
                  selected: filter === key,
                  onPress: () => {
                    setFilter(key);
                    setMenu(null);
                  },
                }))
              : (Object.keys(senders) as (keyof typeof senders)[]).map((key) => ({
                  label: senders[key],
                  selected: sender === key,
                  onPress: () => {
                    setSender(key);
                    setMenu(null);
                  },
                }))
          }
        />
      )}
      <ScrollView
        contentContainerStyle={styles.content}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => void onRefresh()}
            tintColor={colors.onSurfaceVariant}
          />
        }
      >
        {filter === 'drafts' && <ActivityDrafts />}
        {filter === 'reminders' && <ActivityReminders rows={reminders.data?.reminders ?? []}
          error={Boolean(reminders.error)} loading={reminders.isLoading} refresh={reminders.refetch}
          reschedule={row => selectReminder(row, true)} />}
        {filter !== 'reminders' && filter !== 'drafts' && activity.error && (
          <Text style={{ color: colors.error }}>{activity.error.message}</Text>
        )}
        {items.map((item, idx) => {
          const person = participants.find(
            (p) => p.id === item.message.senderId && p.role === item.message.senderRole,
          );
          const isUnread = item.unreadCount > 0;
          const prevUnread = idx > 0 ? items[idx - 1].unreadCount > 0 : false;
          const isMention = item.kind === 'mention';
          const excerpt = cleanActivityExcerpt(item.excerpt);
          return (
            <React.Fragment key={item.id}>
              {idx > 0 && !isUnread && !prevUnread && (
                <View style={[styles.rowDivider, { backgroundColor: colors.outlineVariant }]} />
              )}
              <Pressable
                testID={'activity-row-' + item.messageId}
                onLongPress={() => { setSelectedId(item.id); selectReminder(item, false); }}
                accessibilityRole="button"
                style={({ pressed }) => [
                  styles.activityRow,
                  isUnread && [
                    styles.unreadRow,
                    {
                      backgroundColor: pressed ? colors.surfaceContainerLow : colors.surfaceContainerLowest,
                      borderColor: colors.outlineVariant,
                    },
                  ],
                  !isUnread && pressed && { backgroundColor: colors.surfaceContainerLow },
                ]}
                onPress={() =>
                  router.push(
                    item.threadId
                      ? {
                          pathname: '/thread/[channelId]/[rootId]',
                          params: {
                            channelId: item.channelId,
                            rootId: item.threadId,
                            messageId: item.messageId,
                          },
                        }
                      : {
                          pathname: '/channel/[id]',
                          params: { id: item.channelId, messageId: item.messageId },
                        },
                  )
                }
              >
                <BuzzAvatar
                  name={item.senderName}
                  uri={person?.avatarUrl}
                  isAgent={item.message.senderRole === 'agent'}
                  size={40}
                  backgroundColor={isUnread ? colors.surfaceContainerLow : colors.surfaceContainer}
                />
                <View style={styles.rowBody}>
                  <View style={styles.rowHeader}>
                    <Text
                      numberOfLines={1}
                      style={[
                        styles.senderName,
                        {
                          color: colors.onSurface,
                          fontWeight: isUnread ? '600' : '500',
                        },
                      ]}
                    >
                      {item.senderName}
                    </Text>
                    <View style={styles.timeGroup}>
                      <Text
                        style={[
                          buzzTypography.timestamp,
                          {
                            color: isUnread ? colors.onSurface : colors.onSurfaceVariant,
                            fontWeight: isUnread ? '500' : '400',
                          },
                        ]}
                      >
                        {formatActivityTime(item.createdAt)}
                      </Text>
                      {isUnread && <View style={[styles.dot, { backgroundColor: colors.primary }]} />}
                    </View>
                  </View>
                  <View style={styles.metaRow}>
                    {isMention ? (
                      <View style={[styles.mentionTag, { backgroundColor: colors.primaryContainer }]}>
                        <Text style={[buzzTypography.micro, { color: colors.onPrimaryContainer }]}>
                          @ 提到你
                        </Text>
                      </View>
                    ) : (
                      <Text style={[buzzTypography.caption, { color: colors.onSurfaceVariant }]}>
                        {item.kind === 'dm' ? '私聊' : '话题回复'}
                      </Text>
                    )}
                    {item.kind !== 'dm' && (
                      <Text
                        numberOfLines={1}
                        style={[buzzTypography.caption, styles.channelMeta, { color: colors.onSurfaceVariant }]}
                      >
                        · #{item.channelName}
                      </Text>
                    )}
                  </View>
                  {!!excerpt && (
                    <Text
                      numberOfLines={2}
                      style={[
                        styles.excerpt,
                        { color: isUnread ? colors.onSurface : colors.onSurfaceVariant },
                      ]}
                    >
                      {excerpt}
                    </Text>
                  )}
                </View>
              </Pressable>
            </React.Fragment>
          );
        })}
        {filter !== 'reminders' && filter !== 'drafts' &&
          !activity.isLoading &&
          !activity.error &&
          !items.length &&
          !showAsks &&
          !showSessions && (
            <View style={styles.emptyState}>
              <View style={[styles.emptyIcon, { backgroundColor: colors.surfaceContainerLow }]}>
                <Ionicons name="notifications-off-outline" size={24} color={colors.onSurfaceVariant} />
              </View>
              <Text style={[buzzTypography.body, { color: colors.onSurface, fontWeight: '500' }]}>
                暂无动态
              </Text>
              <Text style={[buzzTypography.caption, { color: colors.onSurfaceVariant }]}>
                {unread ? '所有消息都已读完' : '新的提及、话题回复与提醒会出现在这里'}
              </Text>
            </View>
          )}
        {showAsks && (
          <BuzzSectionGroup title={`待审批（${asks.length}）`}>
            {asks.map((ask, idx) => {
              if (ask.permissionOwnerId && ask.channelId) {
                const channelId = ask.channelId;
                const openRequest = () => ask.threadId
                  ? router.push({ pathname: '/thread/[channelId]/[rootId]', params: { channelId, rootId: ask.threadId } })
                  : router.push({ pathname: '/channel/[id]', params: { id: channelId } });
                return (
                  <Pressable key={ask.askId} accessibilityRole="button" onPress={openRequest} style={styles.askItem}>
                    <Text style={[buzzTypography.titleSmall, { color: colors.onSurface }]}>{ask.botName || ask.larkAppId}</Text>
                    <Text style={[buzzTypography.bodySmall, { color: colors.primary }]}>在对话中查看权限请求</Text>
                  </Pressable>
                );
              }
              const firstQ = ask.questions?.[0];
              const options = firstQ?.options || [
                { key: 'approve', label: '批准' },
                { key: 'reject', label: '拒绝' },
              ];
              return (
                <View
                  key={ask.askId}
                  style={[
                    styles.askItem,
                    idx > 0 && {
                      borderTopWidth: StyleSheet.hairlineWidth,
                      borderTopColor: colors.outline,
                    },
                  ]}
                >
                  <Text style={[buzzTypography.titleSmall, { color: colors.onSurface }]}>
                    {ask.botName || ask.larkAppId}
                  </Text>
                  <Text style={[buzzTypography.bodySmall, { color: colors.onSurfaceVariant }]}>
                    {firstQ?.question || ask.prompt || ask.title || ask.askId}
                  </Text>
                  <View style={styles.askActions}>
                    {options.map((opt) => (
                      <Pressable
                        key={opt.key}
                        disabled={busyAskId === ask.askId}
                        onPress={() => void handleAnswer(ask, opt.key)}
                        style={({ pressed }) => [
                          styles.askBtn,
                          {
                            backgroundColor: colors.primary,
                            opacity: busyAskId === ask.askId ? 0.5 : pressed ? 0.8 : 1,
                          },
                        ]}
                      >
                        <Text style={[buzzTypography.label, { color: colors.onPrimary }]}>{opt.label}</Text>
                      </Pressable>
                    ))}
                  </View>
                </View>
              );
            })}
          </BuzzSectionGroup>
        )}

        {showSessions && (
          <BuzzSectionGroup title={`终端会话（${sessions.length}）`}>
            {sessions.map((s, idx) => {
              const state = s.state || s.status || 'active';
              const isLive = state !== 'closed' && state !== 'offline';
              return (
                <Pressable
                  key={s.sessionId}
                  onPress={() =>
                    router.push(
                      `/terminal/${encodeURIComponent(s.sessionId)}${s.larkAppId ? `?agentId=${encodeURIComponent(s.larkAppId)}` : ''}`,
                    )
                  }
                  style={[
                    styles.sessionRow,
                    idx > 0 && {
                      borderTopWidth: StyleSheet.hairlineWidth,
                      borderTopColor: colors.outline,
                    },
                  ]}
                >
                  <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                    <Text style={[buzzTypography.titleSmall, { color: colors.onSurface }]} numberOfLines={1}>
                      {s.botName || s.larkAppId || 'Agent'} · {s.title || s.sessionId.slice(0, 8)}
                    </Text>
                    <Text
                      style={[buzzTypography.caption, { color: colors.onSurfaceVariant }]}
                      numberOfLines={1}
                    >
                      {s.workingDir || s.sessionId}
                    </Text>
                  </View>
                  <BuzzBadge label={displayLabel(state)} tone={isLive ? 'success' : 'neutral'} />
                </Pressable>
              );
            })}
          </BuzzSectionGroup>
        )}
      </ScrollView>
      <BuzzBottomSheet
        visible={Boolean(target)}
        onClose={() => setTarget(null)}
        backdropLabel="关闭提醒菜单"
        dragAnywhere={!chooseTime}
        sheetStyle={{ paddingHorizontal: buzzGrid.gutter }}
        bottomPadding={10}
      >
        {target &&
          (chooseTime ? (
            <ReminderPicker target={target} close={() => setTarget(null)} />
          ) : (
            <View
              style={[
                styles.menuCard,
                { backgroundColor: colors.surfaceContainerLow, borderColor: colors.outline },
              ]}
            >
              {selected && (
                <Pressable
                  accessibilityRole="button"
                  testID="activity-toggle-read"
                  disabled={marking}
                  style={({ pressed }) => [
                    styles.menuRow,
                    pressed && { backgroundColor: colors.surfaceContainerHigh },
                  ]}
                  onPress={() => {
                    void Haptics.selectionAsync().catch(() => {});
                    void toggleRead();
                  }}
                >
                  <Ionicons
                    name={selected.unreadCount > 0 ? 'mail-open-outline' : 'mail-outline'}
                    size={19}
                    color={colors.onSurface}
                  />
                  <Text style={[buzzTypography.titleSmall, { color: colors.onSurface }]}>
                    {selected.unreadCount > 0 ? '标为已读' : '标为未读'}
                  </Text>
                </Pressable>
              )}
              <Pressable
                accessibilityRole="button"
                testID="activity-remind"
                style={({ pressed }) => [
                  styles.menuRow,
                  selected && {
                    borderTopWidth: StyleSheet.hairlineWidth,
                    borderTopColor: colors.outline,
                  },
                  pressed && { backgroundColor: colors.surfaceContainerHigh },
                ]}
                onPress={() => {
                  void Haptics.selectionAsync().catch(() => {});
                  setChooseTime(true);
                }}
              >
                <Ionicons name="time-outline" size={19} color={colors.onSurface} />
                <Text style={[buzzTypography.titleSmall, { color: colors.onSurface }]}>提醒我</Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                style={({ pressed }) => [
                  styles.menuRow,
                  {
                    borderTopWidth: StyleSheet.hairlineWidth,
                    borderTopColor: colors.outline,
                  },
                  pressed && { backgroundColor: colors.surfaceContainerHigh },
                ]}
                onPress={() => {
                  void Haptics.selectionAsync().catch(() => {});
                  setTarget(null);
                  openReminder(target);
                }}
              >
                <Ionicons name="open-outline" size={19} color={colors.onSurface} />
                <Text style={[buzzTypography.titleSmall, { color: colors.onSurface }]}>打开会话</Text>
              </Pressable>
            </View>
          ))}
      </BuzzBottomSheet>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: buzzGrid.gutter,
    paddingTop: buzzGrid.xxs,
    paddingBottom: buzzGrid.twelve,
  },
  content: {
    paddingHorizontal: 14,
    paddingTop: 2,
    paddingBottom: buzzGrid.md,
    gap: 6,
  },
  close: { width: 40, height: 40, borderRadius: 20, alignItems: 'center', justifyContent: 'center' },
  filters: { flexDirection: 'row', gap: 8, paddingHorizontal: 16, paddingVertical: 10 },
  filter: {
    minHeight: 36,
    paddingHorizontal: 14,
    borderRadius: buzzRadii.pill,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  tabularText: { fontVariant: ['tabular-nums'] },
  menuCard: {
    borderRadius: buzzRadii.card,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  menuRow: {
    minHeight: 50,
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    gap: 12,
  },
  activityRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 12,
    paddingVertical: 12,
    paddingHorizontal: 12,
    borderRadius: 14,
  },
  unreadRow: {
    borderWidth: StyleSheet.hairlineWidth,
  },
  rowDivider: {
    height: StyleSheet.hairlineWidth,
    marginLeft: 64,
    marginRight: 12,
  },
  rowBody: {
    flex: 1,
    minWidth: 0,
    gap: 4,
  },
  rowHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  senderName: {
    fontSize: 15,
    lineHeight: 20,
    flex: 1,
  },
  timeGroup: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    flexShrink: 0,
  },
  metaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  mentionTag: {
    paddingHorizontal: 6,
    paddingVertical: 1.5,
    borderRadius: 6,
  },
  channelMeta: {
    flexShrink: 1,
  },
  excerpt: {
    fontSize: 14.5,
    lineHeight: 20.5,
  },
  dot: { width: 7, height: 7, borderRadius: 4 },
  emptyState: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 56,
    gap: 8,
  },
  emptyIcon: {
    width: 52,
    height: 52,
    borderRadius: 26,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 4,
  },
  emptyRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    padding: 16,
  },
  askItem: {
    padding: 14,
    gap: 8,
  },
  askActions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    marginTop: 4,
  },
  askBtn: {
    paddingHorizontal: 16,
    paddingVertical: 9,
    borderRadius: buzzRadii.pill,
  },
  sessionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
});
