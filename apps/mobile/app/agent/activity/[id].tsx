import type { ChatMessage } from '@bubai/chat-client';
import {
  buzzGrid,
  buzzRadii,
  buzzTypography,
} from '@bubai/design-tokens';
import { Ionicons } from '@expo/vector-icons';
import { useLocalSearchParams } from 'expo-router';
import React, { memo, useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  FlatList,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
  type ListRenderItemInfo,
} from 'react-native';
import { AgentProgressCard } from '@/components/AgentProgressCard';
import {
  BuzzBottomSheet,
  useSheetScrollOffset,
} from '@/components/BuzzBottomSheet';
import { useCloseProfileScreen } from '@/components/ProfileSurface';
import {
  SecondaryDivider,
  SecondaryEmptyState,
  SecondarySheetHeader,
  useSecondaryTokens,
} from '@/components/SecondarySurface';
import { useLocale } from '@/i18n';
import { stripMarkdownPreview } from '@/services/messageContent';
import {
  useBubaiActions,
  useBubaiAuth,
  useBubaiChannelMap,
  useBubaiParticipant,
  useBubaiWsState,
} from '@/store/BubaiProvider';

const keyExtractor = (item: ChatMessage) => item.id;

const TimelineSeparator = memo(function TimelineSeparator() {
  return <SecondaryDivider inset={36} />;
});

const ConnectionBadge = memo(function ConnectionBadge({
  live,
  label,
}: {
  live: boolean;
  label: string;
}) {
  const tokens = useSecondaryTokens();
  const dynamicStyles = useMemo(
    () => ({
      pill: { backgroundColor: tokens.rowPressedBg },
      dot: { backgroundColor: live ? tokens.statusOnline : tokens.inkSecondary },
      text: { color: live ? tokens.statusOnline : tokens.inkSecondary },
    }),
    [live, tokens.inkSecondary, tokens.rowPressedBg, tokens.statusOnline],
  );

  return (
    <View style={[styles.statusBadge, dynamicStyles.pill]}>
      <View
        style={[
          styles.statusDot,
          dynamicStyles.dot,
          !live && styles.statusDotMuted,
        ]}
      />
      <Text style={[buzzTypography.micro, dynamicStyles.text]}>{label}</Text>
    </View>
  );
});

const ActivityEventRow = memo(function ActivityEventRow({
  msg,
  channelName,
  isLast,
}: {
  msg: ChatMessage;
  channelName?: string;
  isLast: boolean;
}) {
  const { t } = useTranslation();
  const { locale } = useLocale();
  const tokens = useSecondaryTokens();
  const isRunningCard = msg.card?.status === 'running';

  const preview = useMemo(
    () =>
      stripMarkdownPreview(msg.content) ||
      msg.attachments?.map((f) => f.name).join(', ') ||
      t('agents:activity.messageFallback', 'Message'),
    [msg.attachments, msg.content, t],
  );

  const timeLabel = useMemo(
    () =>
      new Date(msg.createdAt).toLocaleTimeString(locale, {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      }),
    [locale, msg.createdAt],
  );

  const dynamicStyles = useMemo(
    () => ({
      nodeDot: {
        backgroundColor: isRunningCard
          ? tokens.statusOnline
          : tokens.inkSecondary,
      },
      railLine: { backgroundColor: tokens.divider },
      channel: { color: tokens.inkSecondary },
      time: { color: tokens.inkSecondary },
      body: { color: tokens.inkPrimary },
    }),
    [
      isRunningCard,
      tokens.divider,
      tokens.inkPrimary,
      tokens.inkSecondary,
      tokens.statusOnline,
    ],
  );

  return (
    <View style={styles.timelineRow}>
      <View style={styles.timelineRail}>
        <View
          style={[
            styles.nodeDot,
            dynamicStyles.nodeDot,
            !isRunningCard && styles.nodeDotIdle,
          ]}
        />
        {!isLast && <View style={[styles.railLine, dynamicStyles.railLine]} />}
      </View>

      <View style={styles.eventContent}>
        <View style={styles.eventHeader}>
          <Text
            numberOfLines={1}
            style={[buzzTypography.caption, styles.eventChannel, dynamicStyles.channel]}
          >
            {channelName
              ? `#${channelName}`
              : t('agents:activity.liveFeed', 'Live activity')}
          </Text>
          <Text style={[buzzTypography.timestamp, dynamicStyles.time]}>
            {timeLabel}
          </Text>
        </View>

        {Boolean(msg.card) && (
          <AgentProgressCard card={msg.card!} textColor={tokens.inkPrimary} />
        )}

        {Boolean(msg.content || msg.attachments?.length) && (
          <Text
            selectable
            numberOfLines={4}
            style={[buzzTypography.bodySmall, dynamicStyles.body]}
          >
            {preview}
          </Text>
        )}
      </View>
    </View>
  );
});

const AgentActivityScreen = memo(function AgentActivityScreen() {
  const { id, channelId } = useLocalSearchParams<{
    id: string;
    channelId?: string;
  }>();
  const { t } = useTranslation();
  const { activeOrgId, serverUrl, currentUserId } = useBubaiAuth();
  const { client, subscribeWsEvents } = useBubaiActions();
  const participant = useBubaiParticipant(id);
  const channelMap = useBubaiChannelMap();
  const wsState = useBubaiWsState();
  const tokens = useSecondaryTokens();
  const { height } = useWindowDimensions();
  const close = useCloseProfileScreen();
  const sheetScroll = useSheetScrollOffset();

  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [historyError, setHistoryError] = useState(false);
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    let mounted = true;
    const live = new Map<string, ChatMessage | null>();
    let previous: ChatMessage[] = [];
    let loading = true;

    const display = () => {
      const merged = new Map(previous.map((msg) => [msg.id, msg]));
      for (const [key, item] of live) {
        if (item) merged.set(key, item);
        else merged.delete(key);
      }
      const rows = [...merged.values()]
        .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
        .slice(-100);
      if (!loading) {
        previous = rows;
        live.clear();
      }
      setMessages(rows);
    };

    setMessages([]);
    setHistoryError(false);

    const unsubscribe = subscribeWsEvents((event) => {
      if (event.type === 'message.deleted') {
        if (channelId && event.payload.channelId !== channelId) return;
        live.set(event.payload.id, null);
      } else if (
        event.type === 'message.created' ||
        event.type === 'message.updated'
      ) {
        const msg = event.payload;
        if (
          msg.senderRole !== 'agent' ||
          msg.senderId !== id ||
          (channelId && msg.channelId !== channelId)
        ) {
          return;
        }
        live.set(msg.id, msg);
      } else {
        return;
      }
      display();
    });

    if (client && id) {
      client
        .getAgentActivity(id, currentUserId, channelId)
        .then((result) => {
          if (!mounted) return;
          loading = false;
          previous = result.messages;
          display();
        })
        .catch(() => {
          loading = false;
          if (mounted) {
            setHistoryError(true);
            display();
          }
        });
    }

    return () => {
      mounted = false;
      unsubscribe();
    };
  }, [
    id,
    channelId,
    client,
    activeOrgId,
    serverUrl,
    currentUserId,
    wsState,
    retry,
    subscribeWsEvents,
  ]);

  const agent = participant?.role === 'agent' ? participant : undefined;
  const isLive = wsState === 'open';
  const statusLabel = useMemo(() => {
    switch (wsState) {
      case 'open':
        return t('agents:activity.wsLive', 'Live');
      case 'connecting':
        return t('common:status.connecting');
      case 'reconnecting':
        return t('agents:activity.wsReconnecting', 'Reconnecting');
      case 'closed':
      default:
        return t('common:status.disconnected');
    }
  }, [t, wsState]);

  const handleRetry = useCallback(() => {
    setRetry((value) => value + 1);
  }, []);

  const renderItem = useCallback(
    ({ item, index }: ListRenderItemInfo<ChatMessage>) => (
      <ActivityEventRow
        msg={item}
        channelName={channelMap.get(item.channelId)?.name}
        isLast={index === messages.length - 1}
      />
    ),
    [channelMap, messages.length],
  );

  const dynamicStyles = useMemo(
    () => ({
      retryBanner: { backgroundColor: tokens.dangerBg },
      retryText: { color: tokens.dangerInk },
      listContent: { minHeight: height * 0.68 },
    }),
    [height, tokens.dangerBg, tokens.dangerInk],
  );

  const listHeader = useMemo(() => {
    if (!historyError) return null;
    return (
      <View style={styles.retryWrap}>
        <Pressable
          accessibilityRole="button"
          onPress={handleRetry}
          style={[styles.retryBanner, dynamicStyles.retryBanner]}
        >
          <Ionicons name="refresh-outline" size={15} color={tokens.dangerInk} />
          <Text style={[buzzTypography.bodySmall, dynamicStyles.retryText]}>
            {t(
              'agents:activity.historyLoadFailed',
              'Failed to load activity. Tap to retry.',
            )}
          </Text>
        </Pressable>
      </View>
    );
  }, [
    dynamicStyles.retryBanner,
    dynamicStyles.retryText,
    handleRetry,
    historyError,
    t,
    tokens.dangerInk,
  ]);

  const listEmpty = useMemo(
    () => (
      <SecondaryEmptyState
        icon={wsState === 'closed' ? 'cloud-offline-outline' : 'pulse-outline'}
        title={
          wsState === 'closed'
            ? t('common:status.disconnected')
            : t('agents:activity.waitingTitle', 'Waiting for activity')
        }
        description={
          wsState === 'closed'
            ? t(
                'agents:activity.offlineDescription',
                'Agent activity will sync automatically once reconnected.',
              )
            : t(
                'agents:activity.waitingDescription',
                'Live agent messages and progress will appear here.',
              )
        }
      />
    ),
    [t, wsState],
  );

  return (
    <BuzzBottomSheet
      visible
      mode="embedded"
      onClose={close}
      testID="agent-activity-sheet"
      backdropLabel={t('agents:activity.closeSheet', 'Close panel')}
      scrollOffsetRef={sheetScroll.scrollOffsetRef}
      scrollAtTop={sheetScroll.atTop}
      surfaceColor={tokens.sheetBg}
      bottomPadding={4}
      header={
        <SecondarySheetHeader
          title={agent?.name || t('agents:activity.title', 'Agent Activity')}
          statusBadge={<ConnectionBadge live={isLive} label={statusLabel} />}
          onClose={close}
          closeTestID="sheet-close"
          showBorder
        />
      }
    >
      <FlatList
        data={messages}
        keyExtractor={keyExtractor}
        renderItem={renderItem}
        ItemSeparatorComponent={TimelineSeparator}
        ListHeaderComponent={listHeader}
        ListEmptyComponent={listEmpty}
        bounces={false}
        keyboardShouldPersistTaps="handled"
        onScroll={sheetScroll.onScroll}
        scrollEventThrottle={sheetScroll.scrollEventThrottle}
        contentContainerStyle={[styles.listContent, dynamicStyles.listContent]}
        initialNumToRender={12}
        maxToRenderPerBatch={10}
        windowSize={7}
        removeClippedSubviews={Platform.OS === 'android'}
      />
    </BuzzBottomSheet>
  );
});

export default AgentActivityScreen;

const styles = StyleSheet.create({
  statusBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    borderRadius: buzzRadii.pill,
    paddingHorizontal: 8,
    paddingVertical: 3,
  },
  statusDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  statusDotMuted: {
    opacity: 0.6,
  },
  listContent: {
    paddingBottom: buzzGrid.sm,
    flexGrow: 1,
  },
  retryWrap: {
    paddingHorizontal: buzzGrid.xs,
    paddingTop: buzzGrid.twelve,
  },
  retryBanner: {
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: buzzGrid.twelve,
    paddingVertical: 10,
    borderRadius: buzzRadii.md,
  },
  timelineRow: {
    flexDirection: 'row',
    paddingHorizontal: buzzGrid.xs,
    paddingVertical: buzzGrid.twelve,
    gap: buzzGrid.twelve,
  },
  timelineRail: {
    width: 10,
    alignItems: 'center',
    paddingTop: 6,
  },
  nodeDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  nodeDotIdle: {
    opacity: 0.55,
  },
  railLine: {
    width: 2,
    flex: 1,
    marginTop: 6,
    borderRadius: 1,
  },
  eventContent: {
    flex: 1,
    gap: 6,
  },
  eventHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: buzzGrid.xxs,
  },
  eventChannel: {
    fontWeight: '600',
    flex: 1,
  },
});
