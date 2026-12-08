import { attachmentSource } from '@/services/attachments';
import { ConversationAsks } from '@/components/ConversationAsks';
import { ConversationHeader } from '@/components/ConversationHeader';
import { useTimeline, type LocalMessage } from '@/store/localTimeline';
import { createMessageUpdateBatcher } from '@/store/messageUpdateBatcher';
import { useMessageActions, useMessageScroll } from '@/store/useMessageActions';
import type { ChatMessage, MessageAttachment } from '@bubai/chat-client';
import { buzzGrid, buzzTypography } from '@bubai/design-tokens';
import { useLocalSearchParams, useRouter } from 'expo-router';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ActivityIndicator,
  Alert,
  FlatList,
  KeyboardAvoidingView,
  Platform,
  StyleSheet,
  Text,
  View,
  type ImageSourcePropType,
  type ListRenderItemInfo,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { BuzzComposer } from '@/components/BuzzComposer';
import { BuzzImageLightbox } from '@/components/BuzzImageLightbox';
import {
  BuzzMessageBubble,
  formatDayLabel,
  conversationPair,
  messagesStack,
} from '@/components/BuzzMessageBubble';
import { useToast } from '@/components/CopyFeedback';
import { MessageActionSheet } from '@/components/MessageActionSheet';
import {
  useBubaiActions,
  useBubaiAuth,
  useBubaiChannel,
  useBubaiParticipantMap,
  useBubaiWsState,
} from '@/store/BubaiProvider';
import { useBuzzTheme } from '@/theme/ThemeProvider';
import { useViewportWidth } from '@/theme/useViewportWidth';

const keyExtractor = (item: LocalMessage) => item.id;
const LIST_CONTENT_STYLE = { paddingBottom: 12 };

export default function ThreadScreen() {
  const { channelId: rawCh, rootId: rawRoot, messageId } = useLocalSearchParams<{
    channelId: string;
    rootId: string;
    messageId?: string;
  }>();
  const channelId = Array.isArray(rawCh) ? rawCh[0] : rawCh || '';
  const rootId = Array.isArray(rawRoot) ? rawRoot[0] : rawRoot || '';

  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { t } = useTranslation();
  const { colors } = useBuzzTheme();
  const windowWidth = useViewportWidth();
  const toast = useToast();

  const { serverUrl, authToken, currentUserId, activeOrgId } = useBubaiAuth();
  const channel = useBubaiChannel(channelId);
  const participantMap = useBubaiParticipantMap();
  const wsState = useBubaiWsState();
  const { client, markThreadRead, subscribeWsEvents } = useBubaiActions();

  const { rows: allItems, update, reconcile, snapshot } = useTimeline(
    serverUrl,
    currentUserId,
    activeOrgId,
    channelId,
    rootId,
  );
  const root = useMemo(() => allItems.find((m) => m.id === rootId), [allItems, rootId]);
  const replies = useMemo(() => allItems.filter((m) => m.id !== rootId), [allItems, rootId]);
  const setRoot = useCallback(
    (fn: (prev: LocalMessage) => LocalMessage) =>
      update((prev) => prev.map((m) => (m.id === rootId ? fn(m) : m))),
    [update, rootId],
  );
  const setReplies = useCallback(
    (fn: (prev: LocalMessage[]) => LocalMessage[]) =>
      update((prev) => [
        ...prev.filter((m) => m.id === rootId),
        ...fn(prev.filter((m) => m.id !== rootId)),
      ]),
    [update, rootId],
  );

  const [loading, setLoading] = useState(true);
  const [previewGallery, setPreviewGallery] = useState<{
    sources: ImageSourcePropType[];
    index: number;
  } | null>(null);
  const revealNextReply = useRef(false);

  const patchThreadMessage = useCallback(
    (id: string, changes: Partial<ChatMessage>) => {
      if (id === rootId) setRoot((prev) => (prev ? { ...prev, ...changes } : prev));
      setReplies((prev) => prev.map((m) => (m.id === id ? { ...m, ...changes } : m)));
    },
    [rootId, setReplies, setRoot],
  );

  const handleEnqueued = useCallback(() => {
    revealNextReply.current = true;
  }, []);

  const {
    draftScope,
    editingMessage: editing,
    startEdit,
    cancelEdit,
    uploading,
    retry,
    sendText: handleSendReply,
    attach,
    react: handleToggleReaction,
  } = useMessageActions(
    channelId,
    rootId,
    update,
    snapshot,
    patchThreadMessage,
    handleEnqueued,
  );

  const [actionMessage, setActionMessage] = useState<ChatMessage | null>(null);

  const loaded = useRef(false);
  const loadThread = useCallback(async () => {
    if (!client || !channelId || !rootId) return;
    const atRequest = snapshot();
    if (!loaded.current) setLoading(true);
    try {
      const data = await client.getThread(channelId, rootId);
      loaded.current = true;
      reconcile([data.root, ...(data.replies ?? [])], atRequest);
      markThreadRead(channelId, rootId);
    } finally {
      setLoading(false);
    }
  }, [channelId, client, rootId, markThreadRead, reconcile, snapshot]);

  useEffect(() => {
    if (!loaded.current || wsState === 'open') {
      void loadThread().catch((error) => {
        if (!snapshot().length && (error?.status !== 401 || !authToken)) {
          toast(
            t('common:feedback.loadFailedWithReason', {
              defaultValue: 'Failed to load: {reason}',
              reason: error instanceof Error ? error.message : String(error),
            }),
          );
        }
      });
    }
  }, [loadThread, wsState, authToken, snapshot, t, toast]);

  useEffect(() => {
    const updateBatcher = createMessageUpdateBatcher((updates) => {
      update((prev) => {
        let changed = false;
        const next = prev.map((m) => {
          const patch = updates.get(m.id);
          if (!patch) return m;
          changed = true;
          return { ...m, ...patch };
        });
        return changed ? next : prev;
      });
    }, 60);

    const unsubscribe = subscribeWsEvents((event) => {
      if (event.type === 'message.created') {
        const msg = event.payload;
        if (msg.channelId !== channelId || msg.threadId !== rootId) return;
        updateBatcher.flush();
        markThreadRead(channelId, rootId);
        setReplies((prev) =>
          prev.some((r) => r.id === msg.id)
            ? prev.map((r) => (r.id === msg.id ? msg : r))
            : [...prev, msg],
        );
      } else if (event.type === 'message.updated') {
        const msg = event.payload;
        if (msg.id === rootId || msg.threadId === rootId) {
          updateBatcher.enqueue(msg.id, msg);
        }
      } else if (event.type === 'message.deleted') {
        if (event.payload.channelId !== channelId) return;
        updateBatcher.flush();
        if (event.payload.id === rootId) {
          router.replace(`/channel/${encodeURIComponent(channelId)}`);
          return;
        }
        setReplies((prev) => prev.filter((r) => r.id !== event.payload.id));
      } else if (event.type === 'reaction.updated') {
        const { messageId: targetMessageId, reactions } = event.payload;
        if (targetMessageId === rootId) {
          setRoot((prev) => (prev ? { ...prev, reactions } : prev));
        }
        setReplies((prev) =>
          prev.map((r) => (r.id === targetMessageId ? { ...r, reactions } : r)),
        );
      }
    });
    return () => {
      unsubscribe();
      updateBatcher.close();
    };
  }, [channelId, rootId, subscribeWsEvents, markThreadRead, router, setRoot, setReplies, update]);

  const channelLabel = useMemo(() => {
    if (!channel) return undefined;
    if (channel.kind === 'dm') {
      return (
        participantMap.get(channel.memberIds?.find((id) => id !== currentUserId) || '')?.name ||
        channel.topic ||
        channel.name
      );
    }
    return `#${channel.name}`;
  }, [channel, currentUserId, participantMap]);

  const pair = useMemo(() => conversationPair(channel), [channel]);
  const scroll = useMessageScroll(allItems, messageId);
  const scrollRef = useRef(scroll);
  scrollRef.current = scroll;

  const mediaRef = useRef({ serverUrl, authToken });
  mediaRef.current = { serverUrl, authToken };

  const handleBack = useCallback(() => {
    router.back();
  }, [router]);

  const handleContentSizeChange = useCallback(() => {
    if (revealNextReply.current) {
      revealNextReply.current = false;
      scrollRef.current.ref.current?.scrollToEnd({ animated: false });
    }
  }, []);

  const handleOpenImage = useCallback((att: MessageAttachment) => {
    const { serverUrl: currentServerUrl, authToken: currentAuthToken } = mediaRef.current;
    setPreviewGallery({
      sources: [attachmentSource(currentServerUrl!, att.url, currentAuthToken)],
      index: 0,
    });
  }, []);

  const handleOpenGallery = useCallback((sources: ImageSourcePropType[], idx: number) => {
    setPreviewGallery({ sources, index: idx });
  }, []);

  const handleOpenChannel = useCallback(
    (targetChannelId: string) => {
      router.push(`/channel/${encodeURIComponent(targetChannelId)}`);
    },
    [router],
  );

  const handleOpenAgentProfile = useCallback(
    (aid: string) => {
      router.push(
        `/agent/${encodeURIComponent(aid)}?channelId=${encodeURIComponent(channelId)}`,
      );
    },
    [channelId, router],
  );

  const handleOpenTerminal = useCallback(
    (sid: string) => {
      router.push(`/terminal/${encodeURIComponent(sid)}`);
    },
    [router],
  );

  const handleBubbleToggleReaction = useCallback(
    (mid: string, emoji: string) => {
      void handleToggleReaction(mid, emoji);
    },
    [handleToggleReaction],
  );

  const handleDelete = useCallback(
    (msg: ChatMessage) => {
      Alert.alert(t('chat:message.deletePrompt', 'Delete message?'), undefined, [
        { text: t('common:actions.cancel'), style: 'cancel' },
        {
          text: t('common:actions.delete'),
          style: 'destructive',
          onPress: () =>
            void client
              ?.deleteMessage(msg.id)
              .catch((error) =>
                toast(
                  t('chat:message.deleteFailed', {
                    defaultValue: 'Failed to delete: {reason}',
                    reason: error instanceof Error ? error.message : String(error),
                  }),
                ),
              ),
        },
      ]);
    },
    [client, t, toast],
  );

  const handleCloseActionSheet = useCallback(() => {
    setActionMessage(null);
  }, []);

  const handleCloseLightbox = useCallback(() => {
    setPreviewGallery(null);
  }, []);

  const repliesSnapshot = useCallback(
    () => snapshot().filter((m) => m.id !== rootId),
    [rootId, snapshot],
  );

  const repliesCount = replies.length;
  const hasRoot = Boolean(root);

  const renderItem = useCallback(
    ({ item, index }: ListRenderItemInfo<LocalMessage>) => (
      <View>
        <BuzzMessageBubble
          message={item}
          onRetry={retry}
          sender={participantMap.get(item.senderId)}
          currentUserId={currentUserId}
          serverBaseUrl={serverUrl || ''}
          windowWidth={windowWidth}
          stackPrevious={index > 1 && messagesStack(allItems[index - 1], item)}
          stackNext={index > 0 && messagesStack(item, allItems[index + 1])}
          hideSender={!!pair?.has(currentUserId) && pair.has(item.senderId)}
          showDayDivider={
            index === 0 ||
            formatDayLabel(allItems[index - 1].createdAt) !== formatDayLabel(item.createdAt)
          }
          rootActions={item.id === rootId}
          inThread
          onOpenImage={handleOpenImage}
          onOpenGallery={handleOpenGallery}
          onOpenChannel={handleOpenChannel}
          onOpenAgentProfile={handleOpenAgentProfile}
          onOpenTerminal={handleOpenTerminal}
          onLongPress={setActionMessage}
          onToggleReaction={handleBubbleToggleReaction}
        />
        {index === 0 && hasRoot && (
          <View style={styles.divider}>
            <Text style={[buzzTypography.micro, { color: colors.onSurfaceVariant }]}>
              {t('chat:message.threadReplies', { count: repliesCount })}
            </Text>
            <View style={[styles.line, { backgroundColor: colors.outlineVariant }]} />
          </View>
        )}
      </View>
    ),
    [
      allItems,
      colors.onSurfaceVariant,
      colors.outlineVariant,
      currentUserId,
      handleBubbleToggleReaction,
      handleOpenAgentProfile,
      handleOpenChannel,
      handleOpenGallery,
      handleOpenImage,
      handleOpenTerminal,
      hasRoot,
      pair,
      participantMap,
      repliesCount,
      retry,
      rootId,
      serverUrl,
      t,
      windowWidth,
    ],
  );

  return (
    <View
      style={[
        styles.root,
        { backgroundColor: colors.surface, paddingTop: insets.top, paddingBottom: insets.bottom },
      ]}
    >
      <ConversationHeader
        title={t('common:nav.thread')}
        subtitle={Platform.OS === 'ios' ? channelLabel : undefined}
        onBack={handleBack}
      />

      <ConversationAsks channelId={channelId} threadId={rootId} />
      <KeyboardAvoidingView
        style={{ flex: 1 }}
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
      >
        {loading && !allItems.length ? (
          <View style={styles.center}>
            <ActivityIndicator color={colors.onSurfaceVariant} />
          </View>
        ) : (
          <FlatList
            keyboardShouldPersistTaps="handled"
            keyboardDismissMode="interactive"
            data={allItems}
            ref={scroll.ref}
            onViewableItemsChanged={scroll.onViewableItemsChanged}
            onScrollToIndexFailed={scroll.onScrollToIndexFailed}
            onContentSizeChange={handleContentSizeChange}
            keyExtractor={keyExtractor}
            contentContainerStyle={LIST_CONTENT_STYLE}
            initialNumToRender={16}
            maxToRenderPerBatch={8}
            windowSize={9}
            updateCellsBatchingPeriod={32}
            removeClippedSubviews={Platform.OS === 'android'}
            renderItem={renderItem}
          />
        )}

        <BuzzComposer
          draftScope={draftScope}
          editingMessage={editing}
          onSendText={handleSendReply}
          uploading={uploading}
          onPickAttachment={editing ? undefined : attach}
          editingLabel={editing ? t('chat:composer.editingMessage') : null}
          onCancelEdit={cancelEdit}
          placeholder={t('chat:composer.replyInThreadPlaceholder', 'Reply in thread...')}
          currentUserId={currentUserId}
          channel={channel}
          messagesSnapshot={snapshot}
          threadMessagesSnapshot={repliesSnapshot}
        />
      </KeyboardAvoidingView>

      <MessageActionSheet
        message={actionMessage}
        isOwn={Boolean(
          actionMessage &&
            actionMessage.senderRole === 'human' &&
            actionMessage.senderId === currentUserId,
        )}
        inThread
        onEdit={startEdit}
        onDelete={handleDelete}
        onClose={handleCloseActionSheet}
        onReact={handleBubbleToggleReaction}
      />
      <BuzzImageLightbox
        items={previewGallery?.sources ?? null}
        initialIndex={previewGallery?.index ?? 0}
        onClose={handleCloseLightbox}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  center: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  line: { height: StyleSheet.hairlineWidth, flex: 1 },
  divider: {
    marginHorizontal: buzzGrid.xs,
    marginVertical: 12,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginBottom: 24,
  },
});
