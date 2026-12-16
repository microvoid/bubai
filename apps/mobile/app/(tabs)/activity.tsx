import type {
  ActivityItem,
  BotmuxPendingAsk,
  BotmuxSession,
} from '@bubai/chat-client';
import {
  buzzGrid,
  buzzRadii,
  buzzTypography,
} from '@bubai/design-tokens';
import { Ionicons } from '@expo/vector-icons';
import { useQueryClient } from '@tanstack/react-query';
import * as Haptics from 'expo-haptics';
import { Stack, useRouter } from 'expo-router';
import React, { memo, useCallback, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  FlatList,
  Platform,
  Pressable,
  RefreshControl,
  StyleSheet,
  Text,
  View,
  type GestureResponderEvent,
  type ListRenderItemInfo,
  type PressableStateCallbackType,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { ActivityDrafts } from '@/components/ActivityDrafts';
import {
  ActivityReminders,
  useOpenReminder,
  useReminders,
} from '@/components/ActivityReminders';
import { BuzzAvatar } from '@/components/BuzzAvatar';
import { BuzzBottomSheet } from '@/components/BuzzBottomSheet';
import { BuzzBadge } from '@/components/BuzzComponents';
import { useToast } from '@/components/CopyFeedback';
import {
  ReminderPicker,
  type ReminderTarget,
} from '@/components/ReminderPicker';
import {
  SecondaryDivider,
  SecondaryEmptyState,
  SecondaryHeader,
  SecondaryRow,
  SecondarySection,
  useSecondaryTokens,
} from '@/components/SecondarySurface';
import { WorkspaceMenu } from '@/components/WorkspaceMenu';
import { getActiveLocale, mobileI18n, useLocale } from '@/i18n';
import { displayLabel } from '@/services/displayLabels';
import { stripMarkdownPreview } from '@/services/messageContent';
import {
  useBubaiActions,
  useBubaiAsks,
  useBubaiAuth,
  useBubaiParticipantMap,
  useBubaiSessions,
} from '@/store/BubaiProvider';
import { useActivity } from '@/store/useActivity';
import { useBuzzTheme } from '@/theme/ThemeProvider';

const KIND_KEYS = [
  'all',
  'thread',
  'mention',
  'dm',
  'reminders',
  'drafts',
  'asks',
  'sessions',
] as const;

const SENDER_KEYS = ['all', 'human', 'agent'] as const;

type KindFilter = (typeof KIND_KEYS)[number];
type SenderFilter = (typeof SENDER_KEYS)[number];

const FILTER_HIT_SLOP = { top: 6, bottom: 6, left: 2, right: 2 } as const;
const EMPTY_ITEMS: readonly ActivityItem[] = [];

function formatActivityTime(
  createdAt: string | number,
  locale: string = getActiveLocale(),
): string {
  const date = new Date(createdAt);
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  if (sameDay) {
    return date.toLocaleTimeString(locale, {
      hour: '2-digit',
      minute: '2-digit',
    });
  }
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  const isYesterday =
    date.getFullYear() === yesterday.getFullYear() &&
    date.getMonth() === yesterday.getMonth() &&
    date.getDate() === yesterday.getDate();
  if (isYesterday) return mobileI18n.t('common:time.yesterday');
  return `${date.getMonth() + 1}/${date.getDate()}`;
}

const activityKeyExtractor = (item: ActivityItem) => item.id;

const ActivitySeparator = memo(function ActivitySeparator() {
  return <SecondaryDivider inset={68} />;
});

/* ── Filter Pill ──────────────────────────────────────────────────────────── */

const FilterPill = memo(function FilterPill({
  testID,
  label,
  active,
  expanded,
  showCaret,
  onPress,
}: {
  testID: string;
  label: string;
  active: boolean;
  expanded?: boolean;
  showCaret?: boolean;
  onPress: (event: GestureResponderEvent) => void;
}) {
  const tokens = useSecondaryTokens();

  const dynamicStyles = useMemo(
    () => ({
      pill: {
        backgroundColor: active ? tokens.primaryFill : tokens.inputBg,
      },
      text: {
        color: active ? tokens.primaryInk : tokens.inkPrimary,
      },
    }),
    [
      active,
      tokens.inkPrimary,
      tokens.inputBg,
      tokens.primaryFill,
      tokens.primaryInk,
    ],
  );

  const pressableStyle = useCallback(
    ({ pressed }: PressableStateCallbackType) => [
      styles.filterPill,
      dynamicStyles.pill,
      pressed && styles.pressedFade,
    ],
    [dynamicStyles.pill],
  );

  const accessibilityState = useMemo(
    () => (expanded === undefined ? { selected: active } : { selected: active, expanded }),
    [active, expanded],
  );

  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={accessibilityState}
      hitSlop={FILTER_HIT_SLOP}
      onPress={onPress}
      style={pressableStyle}
    >
      <Text
        numberOfLines={1}
        style={[
          buzzTypography.filter,
          styles.tabularNums,
          dynamicStyles.text,
        ]}
      >
        {label}
      </Text>
      {showCaret && (
        <Ionicons
          name="chevron-down"
          size={12}
          color={active ? tokens.primaryInk : tokens.inkSecondary}
        />
      )}
    </Pressable>
  );
});

/* ── Activity Row ─────────────────────────────────────────────────────────── */

const ActivityItemRow = memo(function ActivityItemRow({
  item,
  avatarUrl,
  onPressItem,
  onLongPressItem,
}: {
  item: ActivityItem;
  avatarUrl?: string;
  onPressItem: (item: ActivityItem) => void;
  onLongPressItem: (item: ActivityItem) => void;
}) {
  const { t } = useTranslation();
  const { locale } = useLocale();
  const { colors, mode } = useBuzzTheme();
  const tokens = useSecondaryTokens();
  const isUnread = item.unreadCount > 0;
  const isMention = item.kind === 'mention';

  const excerpt = useMemo(
    () => stripMarkdownPreview(item.excerpt),
    [item.excerpt],
  );
  const timeLabel = useMemo(
    () => formatActivityTime(item.createdAt, locale),
    [item.createdAt, locale],
  );

  const handlePress = useCallback(() => onPressItem(item), [item, onPressItem]);
  const handleLongPress = useCallback(
    () => onLongPressItem(item),
    [item, onLongPressItem],
  );

  const dynamicStyles = useMemo(
    () => ({
      rowBg: isUnread ? { backgroundColor: colors.surfaceContainer } : null,
      rowPressed: {
        backgroundColor: isUnread ? colors.surfaceContainerHigh : tokens.rowPressedBg,
      },
      unreadBar: { backgroundColor: colors.primary },
      senderName: { color: tokens.inkPrimary },
      time: { color: isUnread ? tokens.inkPrimary : tokens.inkSecondary },
      dot: { backgroundColor: tokens.primaryFill },
      mentionTag: {
        backgroundColor: isUnread ? colors.primary : colors.primaryContainer,
      },
      mentionText: {
        color: isUnread ? colors.onPrimary : colors.onPrimaryContainer,
      },
      channelPill: {
        backgroundColor: isUnread
          ? mode === 'dark'
            ? colors.surfaceContainerHigh
            : colors.surfaceContainerLowest
          : tokens.inputBg,
        borderColor: colors.outline,
      },
      channelPillText: {
        color: isUnread ? tokens.inkPrimary : tokens.inkSecondary,
      },
      meta: { color: tokens.inkSecondary },
      excerpt: { color: isUnread ? tokens.inkPrimary : tokens.inkSecondary },
    }),
    [
      colors.onPrimary,
      colors.onPrimaryContainer,
      colors.outline,
      colors.primary,
      colors.primaryContainer,
      colors.surfaceContainer,
      colors.surfaceContainerHigh,
      colors.surfaceContainerLowest,
      isUnread,
      mode,
      tokens.inkPrimary,
      tokens.inkSecondary,
      tokens.inputBg,
      tokens.primaryFill,
      tokens.rowPressedBg,
    ],
  );

  const pressableStyle = useCallback(
    ({ pressed }: PressableStateCallbackType) => [
      styles.activityRow,
      dynamicStyles.rowBg,
      pressed && dynamicStyles.rowPressed,
    ],
    [dynamicStyles.rowBg, dynamicStyles.rowPressed],
  );

  return (
    <Pressable
      testID={`activity-row-${item.messageId}`}
      accessibilityRole="button"
      onPress={handlePress}
      onLongPress={handleLongPress}
      style={pressableStyle}
    >
      {isUnread && <View style={[styles.unreadAccentBar, dynamicStyles.unreadBar]} />}
      <BuzzAvatar
        name={item.senderName}
        uri={avatarUrl}
        isAgent={item.message.senderRole === 'agent'}
        size={40}
        backgroundColor={tokens.rowPressedBg}
      />
      <View style={styles.rowBody}>
        <View style={styles.rowHeader}>
          <Text
            numberOfLines={1}
            style={[
              styles.senderName,
              isUnread ? styles.senderNameUnread : styles.senderNameRead,
              dynamicStyles.senderName,
            ]}
          >
            {item.senderName}
          </Text>
          <View style={styles.timeGroup}>
            <Text
              style={[
                buzzTypography.timestamp,
                isUnread && styles.timeUnread,
                dynamicStyles.time,
              ]}
            >
              {timeLabel}
            </Text>
            {isUnread && <View style={[styles.unreadDot, dynamicStyles.dot]} />}
          </View>
        </View>

        <View style={styles.metaRow}>
          {isMention ? (
            <View style={[styles.mentionTag, dynamicStyles.mentionTag]}>
              <Text style={[buzzTypography.micro, dynamicStyles.mentionText]}>
                {t('chat:activity.mentionedYou', '@ Mentioned you')}
              </Text>
            </View>
          ) : (
            <Text style={[buzzTypography.caption, dynamicStyles.meta]}>
              {item.kind === 'dm'
                ? t('common:nav.dm')
                : t('chat:activity.threadReply', 'Thread reply')}
            </Text>
          )}
          {item.kind !== 'dm' && (
            <View style={[styles.channelPill, dynamicStyles.channelPill]}>
              <Text
                numberOfLines={1}
                style={[
                  buzzTypography.micro,
                  styles.channelPillText,
                  dynamicStyles.channelPillText,
                ]}
              >
                #{item.channelName}
              </Text>
            </View>
          )}
        </View>

        {Boolean(excerpt) && (
          <Text
            numberOfLines={2}
            style={[buzzTypography.bodySmall, dynamicStyles.excerpt]}
          >
            {excerpt}
          </Text>
        )}
      </View>
    </Pressable>
  );
});

/* ── Footer Rows (Asks & Sessions) ────────────────────────────────────────── */

const AskOptionButton = memo(function AskOptionButton({
  ask,
  optionKey,
  label,
  disabled,
  onAnswer,
}: {
  ask: BotmuxPendingAsk;
  optionKey: string;
  label: string;
  disabled: boolean;
  onAnswer: (ask: BotmuxPendingAsk, key: string) => void;
}) {
  const tokens = useSecondaryTokens();

  const handlePress = useCallback(() => {
    onAnswer(ask, optionKey);
  }, [ask, onAnswer, optionKey]);

  const dynamicStyles = useMemo(
    () => ({
      btn: { backgroundColor: tokens.primaryFill },
      text: { color: tokens.primaryInk },
    }),
    [tokens.primaryFill, tokens.primaryInk],
  );

  const pressableStyle = useCallback(
    ({ pressed }: PressableStateCallbackType) => [
      styles.askBtn,
      dynamicStyles.btn,
      disabled && styles.disabled,
      pressed && !disabled && styles.pressedFade,
    ],
    [disabled, dynamicStyles.btn],
  );

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      disabled={disabled}
      hitSlop={{ top: 4, bottom: 4, left: 2, right: 2 }}
      onPress={handlePress}
      style={pressableStyle}
    >
      <Text style={[buzzTypography.label, dynamicStyles.text]}>{label}</Text>
    </Pressable>
  );
});

const AskItemRow = memo(function AskItemRow({
  ask,
  busy,
  onOpenPermission,
  onAnswer,
}: {
  ask: BotmuxPendingAsk;
  busy: boolean;
  onOpenPermission: (ask: BotmuxPendingAsk) => void;
  onAnswer: (ask: BotmuxPendingAsk, key: string) => void;
}) {
  const { t } = useTranslation();
  const tokens = useSecondaryTokens();

  const handleOpenPermission = useCallback(() => {
    onOpenPermission(ask);
  }, [ask, onOpenPermission]);

  const dynamicStyles = useMemo(
    () => ({
      inkPrimary: { color: tokens.inkPrimary },
      inkSecondary: { color: tokens.inkSecondary },
    }),
    [tokens.inkPrimary, tokens.inkSecondary],
  );

  if (ask.permissionOwnerId && ask.channelId) {
    return (
      <SecondaryRow
        icon="shield-checkmark-outline"
        title={ask.botName || ask.larkAppId || t('common:nav.agent')}
        subtitle={t(
          'chat:activity.viewPermissionInChat',
          'View permission request in chat',
        )}
        onPress={handleOpenPermission}
      />
    );
  }

  const firstQ = ask.questions?.[0];
  const options = firstQ?.options || [
    { key: 'approve', label: t('agents:approvals.approve') },
    { key: 'reject', label: t('agents:approvals.reject') },
  ];

  return (
    <View style={styles.askItem}>
      <Text style={[buzzTypography.titleSmall, dynamicStyles.inkPrimary]}>
        {ask.botName || ask.larkAppId || t('common:nav.agent')}
      </Text>
      <Text style={[buzzTypography.bodySmall, dynamicStyles.inkSecondary]}>
        {firstQ?.question || ask.prompt || ask.title || ask.askId}
      </Text>
      <View style={styles.askActions}>
        {options.map((opt) => (
          <AskOptionButton
            key={opt.key}
            ask={ask}
            optionKey={opt.key}
            label={opt.label}
            disabled={busy}
            onAnswer={onAnswer}
          />
        ))}
      </View>
    </View>
  );
});

const SessionFooterRow = memo(function SessionFooterRow({
  session,
  onOpenSession,
}: {
  session: BotmuxSession;
  onOpenSession: (session: BotmuxSession) => void;
}) {
  const { t } = useTranslation();
  const state = session.state || session.status || 'active';
  const isLive = state !== 'closed' && state !== 'offline';
  const title = `${session.botName || session.larkAppId || t('common:nav.agent')} · ${session.title || session.sessionId.slice(0, 8)}`;

  const handlePress = useCallback(() => {
    onOpenSession(session);
  }, [onOpenSession, session]);

  return (
    <SecondaryRow
      icon="terminal-outline"
      title={title}
      subtitle={session.workingDir || session.sessionId}
      trailing={
        <BuzzBadge
          label={displayLabel(state)}
          tone={isLive ? 'success' : 'neutral'}
        />
      }
      onPress={handlePress}
    />
  );
});

/* ── Screen Root ──────────────────────────────────────────────────────────── */

const ActivityScreen = memo(function ActivityScreen() {
  const { t } = useTranslation();
  const router = useRouter();
  const tokens = useSecondaryTokens();
  const kindLabels = useMemo<Record<KindFilter, string>>(
    () => ({
      all: t('chat:activity.filters.all', 'All'),
      thread: t('common:nav.thread'),
      mention: t('chat:activity.filters.mention', 'Mentions'),
      dm: t('common:nav.dm'),
      reminders: t('chat:activity.reminders'),
      drafts: t('chat:activity.filters.drafts', 'Drafts'),
      asks: t('agents:approvals.title'),
      sessions: t('chat:activity.filters.sessions', 'Terminal sessions'),
    }),
    [t],
  );
  const senderLabels = useMemo<Record<SenderFilter, string>>(
    () => ({
      all: t('chat:activity.senders.all', 'Anyone'),
      human: t('chat:activity.senders.human', 'People'),
      agent: t('agents:title'),
    }),
    [t],
  );
  const { serverUrl, currentUserId, activeOrgId } = useBubaiAuth();
  const asks = useBubaiAsks();
  const sessions = useBubaiSessions();
  const participantMap = useBubaiParticipantMap();
  const { answerAsk, refreshBootstrap, client } = useBubaiActions();

  const [filter, setFilter] = useState<KindFilter>('all');
  const [sender, setSender] = useState<SenderFilter>('all');
  const [unread, setUnread] = useState(false);
  const [menu, setMenu] = useState<'kind' | 'sender' | null>(null);
  const [anchor, setAnchor] = useState({ left: 16, top: 100 });
  const [selectedId, setSelectedId] = useState('');
  const [marking, setMarking] = useState(false);
  const [target, setTarget] = useState<ReminderTarget | null>(null);
  const [chooseTime, setChooseTime] = useState(false);
  const [busyAskId, setBusyAskId] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const activity = useActivity(!unread);
  const reminders = useReminders(filter === 'reminders');
  const openReminder = useOpenReminder();
  const toast = useToast();
  const cache = useQueryClient();

  const allItems = activity.data?.items ?? EMPTY_ITEMS;
  const selected = useMemo(
    () => allItems.find((item) => item.id === selectedId),
    [allItems, selectedId],
  );

  const totalUnreadCount = useMemo(
    () => allItems.reduce((sum, item) => sum + (item.unreadCount > 0 ? 1 : 0), 0),
    [allItems],
  );

  const items = useMemo(
    () =>
      allItems.filter(
        (item) =>
          (filter === 'all' || item.kind === filter) &&
          (sender === 'all' || item.message.senderRole === sender) &&
          (!unread || item.unreadCount > 0),
      ),
    [allItems, filter, sender, unread],
  );

  const showAsks =
    (filter === 'all' || filter === 'asks') &&
    sender !== 'human' &&
    !unread &&
    asks.length > 0;
  const showSessions =
    (filter === 'all' || filter === 'sessions') &&
    sender !== 'human' &&
    !unread &&
    sessions.length > 0;

  const handleClose = useCallback(() => {
    if (router.canGoBack()) router.back();
    else router.replace('/');
  }, [router]);

  const handleRefresh = useCallback(() => {
    setRefreshing(true);
    void Promise.all([
      refreshBootstrap(),
      filter === 'reminders' ? reminders.refetch() : activity.refetch(),
    ]).finally(() => {
      setRefreshing(false);
    });
  }, [activity, filter, refreshBootstrap, reminders]);

  const selectReminder = useCallback(
    (item: ReminderTarget, showTimes: boolean) => {
      setChooseTime(showTimes);
      setTarget(item);
    },
    [],
  );

  const handleReschedule = useCallback(
    (row: ReminderTarget) => selectReminder(row, true),
    [selectReminder],
  );

  const handleCloseSheet = useCallback(() => setTarget(null), []);

  const handleToggleRead = useCallback(() => {
    if (!client || !selected || marking) return;
    void Haptics.selectionAsync().catch(() => {});
    setMarking(true);
    void client
      .setActivityRead(selected, selected.unreadCount === 0)
      .then(() => {
        setTarget(null);
        return Promise.all([
          cache.invalidateQueries({
            queryKey: ['activity', serverUrl, activeOrgId, currentUserId],
          }),
          refreshBootstrap(),
        ]);
      })
      .catch((error) => {
        toast(
          t('chat:activity.updateReadFailed', {
            defaultValue: 'Failed to update read status: {message}',
            message: error instanceof Error ? error.message : String(error),
          }),
        );
      })
      .finally(() => {
        setMarking(false);
      });
  }, [
    activeOrgId,
    cache,
    client,
    currentUserId,
    marking,
    refreshBootstrap,
    selected,
    serverUrl,
    t,
    toast,
  ]);

  const handleStartRemind = useCallback(() => {
    void Haptics.selectionAsync().catch(() => {});
    setChooseTime(true);
  }, []);

  const handleOpenTarget = useCallback(() => {
    if (!target) return;
    void Haptics.selectionAsync().catch(() => {});
    setTarget(null);
    openReminder(target);
  }, [openReminder, target]);

  const handleAnswerAsk = useCallback(
    (ask: BotmuxPendingAsk, key: string) => {
      setBusyAskId(ask.askId);
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {});
      void answerAsk(ask, key)
        .then(() => {
          void Haptics.notificationAsync(
            Haptics.NotificationFeedbackType.Success,
          ).catch(() => {});
        })
        .catch((err) => {
          toast(
            t('chat:activity.submitFailed', {
              defaultValue: 'Submission failed: {message}',
              message: err instanceof Error ? err.message : String(err),
            }),
          );
        })
        .finally(() => {
          setBusyAskId(null);
        });
    },
    [answerAsk, t, toast],
  );

  const handleOpenPermissionAsk = useCallback(
    (ask: BotmuxPendingAsk) => {
      if (!ask.channelId) return;
      router.push(
        ask.threadId
          ? {
              pathname: '/thread/[channelId]/[rootId]',
              params: { channelId: ask.channelId, rootId: ask.threadId },
            }
          : { pathname: '/channel/[id]', params: { id: ask.channelId } },
      );
    },
    [router],
  );

  const handleOpenSession = useCallback(
    (s: BotmuxSession) => {
      router.push(
        `/terminal/${encodeURIComponent(s.sessionId)}${s.larkAppId ? `?agentId=${encodeURIComponent(s.larkAppId)}` : ''}`,
      );
    },
    [router],
  );

  const handlePressItem = useCallback(
    (item: ActivityItem) => {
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
      );
    },
    [router],
  );

  const handleLongPressItem = useCallback(
    (item: ActivityItem) => {
      setSelectedId(item.id);
      selectReminder(item, false);
    },
    [selectReminder],
  );

  const handlePressKindFilter = useCallback((event: GestureResponderEvent) => {
    event.currentTarget.measureInWindow((left, top, _width, height) => {
      setAnchor({ left, top: top + height });
      setMenu('kind');
    });
  }, []);

  const handlePressSenderFilter = useCallback((event: GestureResponderEvent) => {
    event.currentTarget.measureInWindow((left, top, _width, height) => {
      setAnchor({ left, top: top + height });
      setMenu('sender');
    });
  }, []);

  const handleToggleUnread = useCallback(() => {
    void Haptics.selectionAsync().catch(() => {});
    setUnread((v) => !v);
  }, []);

  const handleCloseMenu = useCallback(() => setMenu(null), []);

  const menuItems = useMemo(() => {
    if (menu === 'kind') {
      return KIND_KEYS.map((key) => ({
        label: kindLabels[key],
        selected: filter === key,
        onPress: () => {
          setFilter(key);
          setMenu(null);
        },
      }));
    }
    if (menu === 'sender') {
      return SENDER_KEYS.map((key) => ({
        label: senderLabels[key],
        selected: sender === key,
        onPress: () => {
          setSender(key);
          setMenu(null);
        },
      }));
    }
    return [];
  }, [filter, kindLabels, menu, sender, senderLabels]);

  const renderActivityItem = useCallback(
    ({ item }: ListRenderItemInfo<ActivityItem>) => {
      const candidate = participantMap.get(item.message.senderId);
      const person =
        candidate && candidate.role === item.message.senderRole
          ? candidate
          : undefined;
      return (
        <ActivityItemRow
          item={item}
          avatarUrl={person?.avatarUrl}
          onPressItem={handlePressItem}
          onLongPressItem={handleLongPressItem}
        />
      );
    },
    [handleLongPressItem, handlePressItem, participantMap],
  );

  const dynamicStyles = useMemo(
    () => ({
      root: { backgroundColor: tokens.pageBg },
      filterBar: { borderBottomColor: tokens.divider },
      errorText: { color: tokens.dangerInk },
    }),
    [tokens.dangerInk, tokens.divider, tokens.pageBg],
  );

  const listHeader = useMemo(
    () => (
      <>
        {filter === 'drafts' && <ActivityDrafts />}
        {filter === 'reminders' && (
          <ActivityReminders
            rows={reminders.data?.reminders ?? []}
            error={Boolean(reminders.error)}
            loading={reminders.isLoading}
            refresh={reminders.refetch}
            reschedule={handleReschedule}
          />
        )}
        {filter !== 'reminders' && filter !== 'drafts' && activity.error && (
          <View style={styles.errorWrap}>
            <Text style={[buzzTypography.bodySmall, dynamicStyles.errorText]}>
              {activity.error.message}
            </Text>
          </View>
        )}
      </>
    ),
    [
      activity.error,
      dynamicStyles.errorText,
      filter,
      handleReschedule,
      reminders.data?.reminders,
      reminders.error,
      reminders.isLoading,
      reminders.refetch,
    ],
  );

  const listEmpty = useMemo(() => {
    if (
      filter === 'reminders' ||
      filter === 'drafts' ||
      activity.isLoading ||
      activity.error ||
      showAsks ||
      showSessions
    ) {
      return null;
    }
    return (
      <SecondaryEmptyState
        icon="notifications-off-outline"
        title={t('chat:activity.emptyTitle', 'No activity yet')}
        description={
          unread
            ? t('chat:activity.empty')
            : t(
                'chat:activity.emptyDescription',
                'New mentions, thread replies, and reminders will appear here',
              )
        }
      />
    );
  }, [
    activity.error,
    activity.isLoading,
    filter,
    showAsks,
    showSessions,
    t,
    unread,
  ]);

  const listFooter = useMemo(() => {
    if (!showAsks && !showSessions) return null;
    return (
      <View style={styles.footerSections}>
        {showAsks && (
          <SecondarySection
            title={t('chat:activity.asksSectionTitle', {
              defaultValue: 'Approvals · {count}',
              count: asks.length,
            })}
          >
            {asks.map((ask) => (
              <AskItemRow
                key={ask.askId}
                ask={ask}
                busy={busyAskId === ask.askId}
                onOpenPermission={handleOpenPermissionAsk}
                onAnswer={handleAnswerAsk}
              />
            ))}
          </SecondarySection>
        )}

        {showSessions && (
          <SecondarySection
            title={t('chat:activity.sessionsSectionTitle', {
              defaultValue: 'Terminal sessions · {count}',
              count: sessions.length,
            })}
          >
            {sessions.map((s) => (
              <SessionFooterRow
                key={s.sessionId}
                session={s}
                onOpenSession={handleOpenSession}
              />
            ))}
          </SecondarySection>
        )}
      </View>
    );
  }, [
    asks,
    busyAskId,
    handleAnswerAsk,
    handleOpenPermissionAsk,
    handleOpenSession,
    sessions,
    showAsks,
    showSessions,
    t,
  ]);

  const unreadLabel =
    totalUnreadCount > 0
      ? t('chat:activity.unreadWithCount', {
          defaultValue: 'Unread {count}',
          count: totalUnreadCount,
        })
      : t('chat:activity.unread', 'Unread');

  return (
    <SafeAreaView style={[styles.root, dynamicStyles.root]}>
      <Stack.Screen options={{ headerShown: false }} />
      <SecondaryHeader
        variant="close"
        title={t('chat:activity.title')}
        leftTestID="workspace-back"
        leftLabel={t('chat:activity.closeLabel', 'Close activity')}
        onLeftPress={handleClose}
      />

      {/* Flat lightweight filter bar */}
      <View style={[styles.filterBar, dynamicStyles.filterBar]}>
        <View style={styles.filterLeft}>
          <FilterPill
            testID="activity-filter-kind"
            label={kindLabels[filter]}
            active={filter !== 'all'}
            expanded={menu === 'kind'}
            showCaret
            onPress={handlePressKindFilter}
          />
          <FilterPill
            testID="activity-filter-sender"
            label={senderLabels[sender]}
            active={sender !== 'all'}
            expanded={menu === 'sender'}
            showCaret
            onPress={handlePressSenderFilter}
          />
        </View>
        <FilterPill
          testID="activity-filter-unread"
          label={unreadLabel}
          active={unread}
          onPress={handleToggleUnread}
        />
      </View>

      {Boolean(menu) && (
        <WorkspaceMenu
          close={handleCloseMenu}
          position={anchor}
          items={menuItems}
        />
      )}

      <FlatList
        data={items}
        keyExtractor={activityKeyExtractor}
        renderItem={renderActivityItem}
        ItemSeparatorComponent={ActivitySeparator}
        contentContainerStyle={styles.content}
        initialNumToRender={16}
        maxToRenderPerBatch={10}
        windowSize={9}
        removeClippedSubviews={Platform.OS === 'android'}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={handleRefresh}
            tintColor={tokens.inkSecondary}
          />
        }
        ListHeaderComponent={listHeader}
        ListEmptyComponent={listEmpty}
        ListFooterComponent={listFooter}
      />

      <BuzzBottomSheet
        visible={Boolean(target)}
        onClose={handleCloseSheet}
        backdropLabel={t(
          'chat:activity.closeReminderMenu',
          'Close reminder menu',
        )}
        dragAnywhere={!chooseTime}
        surfaceColor={tokens.sheetBg}
        sheetStyle={styles.actionSheet}
        bottomPadding={10}
      >
        {target &&
          (chooseTime ? (
            <ReminderPicker target={target} close={handleCloseSheet} />
          ) : (
            <View style={styles.actionSheetBody}>
              <SecondarySection inSheet>
                {Boolean(selected) && (
                  <SecondaryRow
                    testID="activity-toggle-read"
                    icon={
                      selected!.unreadCount > 0
                        ? 'mail-open-outline'
                        : 'mail-outline'
                    }
                    title={
                      selected!.unreadCount > 0
                        ? t('chat:activity.markRead', 'Mark as read')
                        : t('chat:activity.markUnread', 'Mark as unread')
                    }
                    showChevron={false}
                    disabled={marking}
                    onPress={handleToggleRead}
                  />
                )}
                <SecondaryRow
                  testID="activity-remind"
                  icon="time-outline"
                  title={t('chat:activity.remindMe', 'Remind me')}
                  showChevron={false}
                  onPress={handleStartRemind}
                />
                <SecondaryRow
                  icon="open-outline"
                  title={t(
                    'chat:activity.openConversation',
                    'Open conversation',
                  )}
                  showChevron={false}
                  onPress={handleOpenTarget}
                />
              </SecondarySection>
            </View>
          ))}
      </BuzzBottomSheet>
    </SafeAreaView>
  );
});

export default ActivityScreen;

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  filterBar: {
    minHeight: 44,
    paddingHorizontal: buzzGrid.xs,
    paddingVertical: 6,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  filterLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: buzzGrid.xxs,
  },
  filterPill: {
    minHeight: 32,
    paddingHorizontal: buzzGrid.twelve,
    paddingVertical: 5,
    borderRadius: buzzRadii.pill,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  tabularNums: {
    fontVariant: ['tabular-nums'],
  },
  content: {
    paddingBottom: buzzGrid.lg,
    flexGrow: 1,
  },
  errorWrap: {
    paddingHorizontal: buzzGrid.xs,
    paddingVertical: buzzGrid.twelve,
  },
  activityRow: {
    position: 'relative',
    flexDirection: 'row',
    alignItems: 'flex-start',
    paddingHorizontal: buzzGrid.xs,
    paddingVertical: buzzGrid.twelve,
    gap: buzzGrid.twelve,
  },
  unreadAccentBar: {
    position: 'absolute',
    left: 0,
    top: 6,
    bottom: 6,
    width: 3,
    borderTopRightRadius: 2,
    borderBottomRightRadius: 2,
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
    gap: buzzGrid.xxs,
  },
  senderName: {
    flex: 1,
    fontSize: buzzTypography.body.fontSize,
    lineHeight: buzzTypography.body.lineHeight,
  },
  senderNameUnread: {
    fontWeight: '600',
  },
  senderNameRead: {
    fontWeight: '500',
  },
  timeGroup: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  timeUnread: {
    fontWeight: '600',
  },
  unreadDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  metaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 6,
  },
  mentionTag: {
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: buzzRadii.xs,
  },
  channelPill: {
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: buzzRadii.xs,
    borderWidth: StyleSheet.hairlineWidth,
    maxWidth: '72%',
  },
  channelPillText: {
    fontWeight: '500',
  },
  footerSections: {
    paddingHorizontal: buzzGrid.xs,
    paddingTop: buzzGrid.xs,
    gap: buzzGrid.xs,
  },
  askItem: {
    paddingHorizontal: buzzGrid.xs,
    paddingVertical: buzzGrid.twelve,
    gap: 6,
  },
  askActions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: buzzGrid.xxs,
    marginTop: 4,
  },
  askBtn: {
    minHeight: 36,
    paddingHorizontal: 14,
    borderRadius: buzzRadii.sm,
    alignItems: 'center',
    justifyContent: 'center',
  },
  actionSheet: {
    paddingHorizontal: buzzGrid.xs,
  },
  actionSheetBody: {
    paddingTop: buzzGrid.half,
  },
  disabled: {
    opacity: 0.45,
  },
  pressedFade: {
    opacity: 0.78,
  },
});
