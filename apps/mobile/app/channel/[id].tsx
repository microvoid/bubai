import { groupDmLabel } from '@buzz-botmux/chat-client';
import { useTimeline } from '@/store/localTimeline';
import { coalescedRefresh } from '@/store/coalescedRefresh';
import { attachmentSource } from '@/services/attachments';
import { findFirstUnreadIndex, shouldShowJumpToLatest } from '@/services/timelineHelpers';
import { ConversationHeader } from '@/components/ConversationHeader';
import { useMessageActions, useMessageScroll } from '@/store/useMessageActions';
import type {
  ChatMessage,
  MessageAttachment,
  Participant,
} from '@buzz-botmux/chat-client';
import { buzzTypography } from '@buzz-botmux/design-tokens';
import { Ionicons } from '@expo/vector-icons';
import { ConversationAsks } from '@/components/ConversationAsks';
import { useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Animated,
  FlatList,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
  type ImageSourcePropType,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type ViewToken,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { BuzzComposer } from '@/components/BuzzComposer';
import { BuzzImageLightbox } from '@/components/BuzzImageLightbox';
import { BuzzMessageBubble, conversationPair, formatDayLabel, messagesStack } from '@/components/BuzzMessageBubble';
import { useToast } from '@/components/CopyFeedback';
import { MessageActionSheet } from '@/components/MessageActionSheet';
import { useBubai } from '@/store/BubaiProvider';
import { useBuzzTheme } from '@/theme/ThemeProvider';

export default function ChannelScreen() {
  const { id, messageId, directory, channelName, archived } = useLocalSearchParams<{
    id: string; messageId?: string; directory?: string; channelName?: string; archived?: string;
  }>();
  const fromDirectory = directory === '1';
  const focused = useRef(false);
  const loaded = useRef(false);
  const loadVersion = useRef(0);
  const channelId = Array.isArray(id) ? id[0] : id || '';
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { colors } = useBuzzTheme();
  const toast = useToast();
  const {
    client,
    serverUrl, authToken, activeOrgId,
    currentUserId,
    channels,
    participants,
    wsState,
    subscribeWsEvents,
    clearChannelUnread, refreshBootstrap,
  } = useBubai();

  const channel = useMemo(
    () => channels.find((c) => c.id === channelId),
    [channelId, channels],
  );
  useEffect(() => {
    if (!channel && !fromDirectory && channelId && client) {
      void refreshBootstrap().catch(() => {});
    }
  }, [channel, channelId, client, fromDirectory, refreshBootstrap]);
  const [joining, setJoining] = useState(false);
  const [confirmed, setConfirmed] = useState('');
  const membershipKey = JSON.stringify([serverUrl, activeOrgId, currentUserId, channelId]);
  const isArchived = channel?.archived ?? (fromDirectory && archived === '1');
  const joined = channel?.createdByUserId === currentUserId || channel?.memberIds?.includes(currentUserId);
  const readOnly = Boolean(isArchived || (fromDirectory && !joined && confirmed !== membershipKey));
  async function joinChannel() {
    if (!client || joining || isArchived) return;
    setJoining(true);
    try {
      await client.upsertChannelMember(channelId, { userId: currentUserId });
      setConfirmed(membershipKey);
      await refreshBootstrap();
    } catch {
      toast('加入频道失败，请稍后重试');
    } finally {
      setJoining(false);
    }
  }
  const participantMap = useMemo(
    () => new Map<string, Participant>(participants.map((p) => [p.id, p])),
    [participants],
  );

  const dmPeer = useMemo(() => {
    if (channel?.kind !== 'dm' || !channel.dmKey) return undefined;
    const keys = channel.dmKey.split('|');
    if (keys.length > 2) return undefined;
    return participants.find(p => p.id !== currentUserId && keys.includes((p.role === 'agent' ? 'a:' : 'u:') + p.id));
  }, [channel, currentUserId, participants]);

  const {rows:messages,update:setMessages,reconcile,snapshot}=useTimeline(serverUrl,currentUserId,activeOrgId,channelId,null);
  const [loading, setLoading] = useState(true);
  const [hasMore, setHasMore] = useState(false);
  const [nextCursor, setNextCursor] = useState<number | null>(null);
  const [nextCursorId, setNextCursorId] = useState<string>();
  const [loadingOlder, setLoadingOlder] = useState(false);

  const {draft, setDraft, editing: editingMessage, startEdit, cancelEdit, uploading, retry, send: handleSend, attach: handlePickAttachment, react: handleToggleReaction} =
    useMessageActions(channelId, null, setMessages, snapshot, (id, changes) => setMessages(prev => prev.map(m => m.id === id ? {...m, ...changes} : m)));
  const [actionMessage, setActionMessage] = useState<ChatMessage | null>(null);
  const [previewGallery, setPreviewGallery] = useState<{
    sources: ImageSourcePropType[];
    index: number;
  } | null>(null);

  const initialUnreadRef = useRef<{ channelId: string; count: number }>({
    channelId: '',
    count: 0,
  });
  if (initialUnreadRef.current.channelId !== channelId) {
    initialUnreadRef.current = {
      channelId,
      count: channel?.unreadCount ?? 0,
    };
  }

  const [showJumpToLatest, setShowJumpToLatest] = useState(false);
  const showJumpToLatestRef = useRef(false);
  const [stickyDate, setStickyDate] = useState<string | null>(null);
  const stickyOpacity = useRef(new Animated.Value(0)).current;
  const stickyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const showStickyDate = useCallback(
    (label: string) => {
      setStickyDate(label);
      Animated.timing(stickyOpacity, {
        toValue: 1,
        duration: 140,
        useNativeDriver: true,
      }).start();
      if (stickyTimerRef.current) clearTimeout(stickyTimerRef.current);
      stickyTimerRef.current = setTimeout(() => {
        Animated.timing(stickyOpacity, {
          toValue: 0,
          duration: 240,
          useNativeDriver: true,
        }).start();
      }, 1200);
    },
    [stickyOpacity],
  );

  useEffect(() => {
    return () => {
      if (stickyTimerRef.current) clearTimeout(stickyTimerRef.current);
    };
  }, []);

  const handleListScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      const next = shouldShowJumpToLatest(event.nativeEvent.contentOffset.y);
      showJumpToLatestRef.current = next;
      setShowJumpToLatest(next);
    },
    [],
  );

  const onViewableItemsRef = useRef(
    (info: { viewableItems: ViewToken<ChatMessage>[]; changed: ViewToken<ChatMessage>[] }) => {
      scrollRef.current.onViewableItemsChanged(info);
      const topMost = info.viewableItems[info.viewableItems.length - 1]?.item;
      if (topMost && showJumpToLatestRef.current) {
        showStickyDateRef.current(formatDayLabel(topMost.createdAt));
      }
    },
  );
  const showStickyDateRef = useRef(showStickyDate);
  showStickyDateRef.current = showStickyDate;

  const loadInitial = useCallback(async () => {
    if (!client || !channelId) return;
    const version = ++loadVersion.current;
    const atRequest = snapshot();
    if (!loaded.current) setLoading(true);
    try {
      const msgRes = await client.getChannelMessages(channelId, { directoryPreview: fromDirectory, limit: 50, userId: currentUserId });
      if (!focused.current || version !== loadVersion.current) return;
      let page = msgRes;
      let history = page.messages;
      while (messageId && !history.some(m => m.id === messageId) && page.hasMore && page.nextCursor != null) {
        const older = await client.getChannelMessages(channelId, { directoryPreview: fromDirectory, userId: currentUserId, before: page.nextCursor, beforeId: page.nextCursorId, limit: 50 });
        if (!focused.current || !older.messages.length) break;
        history = [...older.messages, ...history];
        page = older;
      }
      if (!focused.current || version !== loadVersion.current) return;
      loaded.current = true;
      reconcile(history, atRequest);
      setHasMore(Boolean(page.hasMore));
      setNextCursorId(page.nextCursorId);
      setNextCursor(page.nextCursor ?? null);
      if (!readOnly) clearChannelUnread(channelId);
    } finally {
      if (version === loadVersion.current) setLoading(false);
    }
  }, [channelId, clearChannelUnread, client, currentUserId, messageId, reconcile, snapshot, fromDirectory, readOnly]);

  useFocusEffect(useCallback(() => {
    focused.current = true;
    if (!loaded.current || wsState === 'open') void loadInitial().catch(error => {
      if (!snapshot().length && (error?.status !== 401 || !authToken)) toast(`加载失败：${error instanceof Error ? error.message : String(error)}`);
    });
    return () => { focused.current = false; };
  }, [loadInitial, wsState, authToken, snapshot, toast]));

  // Live WS updates for this channel
  useEffect(() => {
    if (!client) return;
    const previews = coalescedRefresh((rootId: string) => client.getThreadPreview(channelId, rootId, currentUserId),
      (id, preview) => setMessages(prev => prev.map(m => m.id === id ? {...m, ...preview} : m)));
    const unsubscribe = subscribeWsEvents((event) => {
      if ((event.type === 'message.created' || event.type === 'message.updated' || event.type === 'message.deleted') &&
          event.payload.channelId === channelId && event.payload.threadId) {
        const rootId = event.payload.threadId;
        if (focused.current) previews.schedule(rootId);
      }
      if (event.type === 'message.created') {
        const msg = event.payload;
        if (msg.channelId !== channelId) return;
        if (msg.threadId) return;
        setMessages((prev) => (prev.some((m) => m.id === msg.id) ? prev.map(m=>m.id===msg.id?msg:m) : [...prev, msg]));
        if (focused.current && !readOnly) clearChannelUnread(channelId);
      } else if (event.type === 'message.updated') {
        const msg = event.payload;
        if (msg.channelId !== channelId) return;
        setMessages((prev) => prev.map((m) => (m.id === msg.id ? { ...m, ...msg } : m)));
      } else if (event.type === 'message.deleted') {
        if (event.payload.channelId !== channelId) return;
        setMessages((prev) => prev.filter((m) => m.id !== event.payload.id));
      } else if (event.type === 'reaction.updated') {
        const { messageId, reactions } = event.payload;
        setMessages((prev) =>
          prev.map((m) => (m.id === messageId ? { ...m, reactions } : m)),
        );
      } else if (event.type === 'pins.updated') {
        if (event.payload.channelId !== channelId) return;
        const pinSet = new Set((event.payload.pins ?? []).map((p) => p.id));
        setMessages((prev) => prev.map((m) => ({ ...m, pinned: pinSet.has(m.id) })));
      }
    });
    return () => { unsubscribe(); previews.close(); };
  }, [channelId, clearChannelUnread, subscribeWsEvents, client, currentUserId, readOnly]);

  const loadOlder = async () => {
    if (!client || !channelId || !hasMore || !nextCursor || loadingOlder) return;
    setLoadingOlder(true);
    try {
      const res = await client.getChannelMessages(channelId, { directoryPreview: fromDirectory, before: nextCursor, beforeId: nextCursorId, userId: currentUserId, limit: 50 });
      setMessages((prev) => {
        const seen = new Set(prev.map((m) => m.id));
        const older = (res.messages ?? []).filter((m) => !seen.has(m.id));
        return [...older, ...prev];
      });
      setHasMore(Boolean(res.hasMore));
      setNextCursorId(res.nextCursorId);
      setNextCursor(res.nextCursor ?? null);
    } finally {
      setLoadingOlder(false);
    }
  };

  const handleTogglePin = async (msg: ChatMessage) => {
    if (!client) return;
    try {
      if (msg.pinned) await client.unpinMessage(channelId, msg.id);
      else await client.pinMessage(channelId, msg.id, currentUserId);
      setMessages((prev) =>
        prev.map((m) => (m.id === msg.id ? { ...m, pinned: !msg.pinned } : m)),
      );
    } catch (err) {
      toast(`置顶操作失败：${err instanceof Error ? err.message : '操作失败'}`);
    }
  };

  const handleDelete = (msg: ChatMessage) => {
    Alert.alert('删除消息', '确定删除这条消息吗？', [
      { text: '取消', style: 'cancel' },
      {
        text: '删除',
        style: 'destructive',
        onPress: async () => {
          if (!client) return;
          try {
            await client.deleteMessage(msg.id);
            setMessages((prev) => prev.filter((m) => m.id !== msg.id));
          } catch (err) {
            toast(`删除失败：${err instanceof Error ? err.message : '操作失败'}`);
          }
        },
      },
    ]);
  };

  // Inverted list data: newest at index 0
  const invertedMessages = useMemo(() => [...messages].reverse(), [messages]);
  const scroll = useMessageScroll(invertedMessages, messageId);
  const scrollRef = useRef(scroll);
  scrollRef.current = scroll;
  const jumpToLatest = useCallback(() => {
    scrollRef.current.ref.current?.scrollToOffset({ offset: 0, animated: true });
    showJumpToLatestRef.current = false;
    setShowJumpToLatest(false);
  }, []);
  const firstUnreadIndex = useMemo(
    () => findFirstUnreadIndex(invertedMessages.length, initialUnreadRef.current.count),
    [invertedMessages.length],
  );

  const soloAgent = channel?.soloAgentId ? participantMap.get(channel.soloAgentId) : undefined;
  const pair = useMemo(() => conversationPair(channel), [channel]);
  const groupTitle = groupDmLabel(channel?.dmKey, currentUserId, participants);
  const title =
    channel?.kind === 'dm'
      ? groupTitle || dmPeer?.name || channel.topic || channel.name
      : channel?.name || channelName || '频道';

  return (
    <View
      style={[
        styles.root,
        { backgroundColor: colors.surface, paddingTop: insets.top, paddingBottom: insets.bottom },
      ]}
    >
      <ConversationHeader title={title} peer={dmPeer ?? soloAgent} groupDm={Boolean(groupTitle)} onBack={() => router.back()}
        onDetails={channel && !readOnly ? () => router.push(`/channel/details/${encodeURIComponent(channelId)}`) : undefined} />
      {!readOnly && <ConversationAsks channelId={channelId} />}

      <KeyboardAvoidingView
        style={{ flex: 1 }}
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
        keyboardVerticalOffset={0}
      >
        {loading && !messages.length ? (
          <View style={styles.center}>
            <ActivityIndicator color={colors.onSurfaceVariant} />
          </View>
        ) : (
          <View style={{ flex: 1 }}>
            {stickyDate && (
              <Animated.View
                pointerEvents="none"
                testID="sticky-date-pill"
                style={[
                  styles.stickyDateWrap,
                  { opacity: stickyOpacity },
                ]}
              >
                <View
                  style={[
                    styles.stickyDatePill,
                    {
                      backgroundColor: colors.surfaceContainerHigh,
                      borderColor: colors.outline,
                    },
                  ]}
                >
                  <Text style={[buzzTypography.micro, { color: colors.onSurfaceVariant, fontWeight: '600' }]}>
                    {stickyDate}
                  </Text>
                </View>
              </Animated.View>
            )}
            <FlatList
              {...scroll}
              onViewableItemsChanged={onViewableItemsRef.current}
              onScroll={handleListScroll}
              scrollEventThrottle={32}
              inverted

              data={invertedMessages}
              keyExtractor={(item) => item.id}
              contentContainerStyle={styles.listContent}
              keyboardDismissMode="interactive"
              keyboardShouldPersistTaps="handled"
              onEndReached={() => void loadOlder()}
              onEndReachedThreshold={0.2}
              ListFooterComponent={
                loadingOlder ? (
                  <View style={{ paddingVertical: 12 }}>
                    <ActivityIndicator size="small" color={colors.onSurfaceVariant} />
                  </View>
                ) : null
              }
              ListEmptyComponent={
                <View style={styles.emptyState}>
                  <Ionicons name={groupTitle ? 'people-outline' : 'sparkles-outline'} size={28} color={colors.onSurfaceVariant} />
                  <Text style={[buzzTypography.titleSmall, { color: colors.onSurface }]}>
                    {title}
                  </Text>
                  <Text
                    style={[
                      buzzTypography.bodySmall,
                      { color: colors.onSurfaceVariant, textAlign: 'center' },
                    ]}
                  >
                    {channel?.kind === 'dm'
                      ? dmPeer?.role === 'agent' ? '可直接给智能体发消息。' : '发送第一条消息。'
                      : '输入 @ 提及 Agent 开始协作对话。'}
                  </Text>
                </View>
              }
              renderItem={({ item, index }) => {
                // In inverted list, chronological previous is index + 1, next is index - 1
                const chronoPrev = invertedMessages[index + 1];
                const chronoNext = invertedMessages[index - 1];
                const stackPrevious = messagesStack(chronoPrev, item);
                const stackNext = messagesStack(item, chronoNext);
                const showDayDivider =
                  !chronoPrev || formatDayLabel(chronoPrev.createdAt) !== formatDayLabel(item.createdAt);

                return (
                  <BuzzMessageBubble
                    message={item}
                    onRetry={readOnly ? undefined : retry}
                    sender={participantMap.get(item.senderId)}
                    currentUserId={currentUserId}
                    serverBaseUrl={serverUrl || ''}
                    hideSender={!!pair?.has(currentUserId) && pair.has(item.senderId)}
                    stackPrevious={stackPrevious}
                    stackNext={stackNext}
                    showDayDivider={showDayDivider}
                    showUnreadDivider={firstUnreadIndex >= 0 && index === firstUnreadIndex}
                    onLongPress={msg => { if (!readOnly) setActionMessage(msg); }}
                    onToggleReaction={(mid, emoji) => { if (!readOnly) void handleToggleReaction(mid, emoji); }}
                    onOpenThread={readOnly ? undefined : (msg) =>
                      router.push(`/thread/${encodeURIComponent(channelId)}/${encodeURIComponent(msg.id)}`)
                    }
                    onOpenImage={(att) =>
                      setPreviewGallery({
                        sources: [attachmentSource(serverUrl!, att.url, authToken)],
                        index: 0,
                      })
                    }
                    onOpenGallery={(sources, idx) => setPreviewGallery({ sources, index: idx })}
                    onOpenChannel={(targetChannelId) => {
                      if (targetChannelId !== channelId) {
                        router.push(`/channel/${encodeURIComponent(targetChannelId)}`);
                      }
                    }}
                    onOpenAgentProfile={(aid) =>
                      router.push(
                        `/agent/${encodeURIComponent(aid)}?channelId=${encodeURIComponent(channelId)}`,
                      )
                    }
                    onOpenTerminal={(sid) =>
                      router.push(
                        `/terminal/${encodeURIComponent(sid)}?agentId=${encodeURIComponent(item.senderId)}`,
                      )
                    }
                  />
                );
              }}
            />
            {showJumpToLatest && (
              <Pressable
                testID="jump-to-latest"
                accessibilityRole="button"
                accessibilityLabel="回到最新消息"
                onPress={jumpToLatest}
                style={({ pressed }) => [
                  styles.jumpToLatestBtn,
                  {
                    backgroundColor: colors.surfaceContainerHigh,
                    borderColor: colors.outline,
                    opacity: pressed ? 0.78 : 1,
                  },
                ]}
              >
                <Ionicons name="chevron-down" size={20} color={colors.onSurface} />
              </Pressable>
            )}
          </View>
        )}

        {readOnly ? (
          <View testID="directory-preview" style={{ flexDirection: 'row', alignItems: 'center',
            justifyContent: 'center', gap: 12, padding: 12, borderTopWidth: StyleSheet.hairlineWidth,
            borderColor: colors.outline }}>
            <Text style={[buzzTypography.bodySmall, { color: colors.onSurfaceVariant }]}>
              {isArchived ? '该频道已归档，仅可查看。' : '加入频道后即可发送消息'}
            </Text>
            {!isArchived && <Pressable testID="directory-join" accessibilityRole="button" disabled={joining}
              onPress={() => void joinChannel()} style={{ backgroundColor: colors.primary, borderRadius: 18,
                paddingVertical: 7, paddingHorizontal: 16 }}>
              <Text style={[buzzTypography.label, { color: colors.onPrimary }]}>{joining ? '加入中…' : '加入'}</Text>
            </Pressable>}
          </View>
        ) : <BuzzComposer
          value={draft}
          onChangeText={setDraft}
          onSend={() => void handleSend()}
          onPickAttachment={() => void handlePickAttachment()}
          uploading={uploading}
          placeholder={soloAgent ? `发消息给 ${soloAgent.name}` : "发消息…"}
          currentUserId={currentUserId}
          channel={channel} messages={messages}
          participants={participants}
          editingLabel={editingMessage ? `正在编辑消息…` : null}
          onCancelEdit={cancelEdit}
        />}
      </KeyboardAvoidingView>

      {/* Long-Press Message Action Sheet */}
      <MessageActionSheet
        message={actionMessage}
        isOwn={Boolean(
          actionMessage &&
            actionMessage.senderRole === 'human' &&
            actionMessage.senderId === currentUserId,
        )}
        onClose={() => setActionMessage(null)}
        onReact={(mid, emoji) => void handleToggleReaction(mid, emoji)}
        onReplyThread={(msg) =>
          router.push(`/thread/${encodeURIComponent(channelId)}/${encodeURIComponent(msg.id)}`)
        }
        onTogglePin={(msg) => void handleTogglePin(msg)}
        onEdit={startEdit}
        onDelete={handleDelete}
      />

      {/* Full-Screen Image Gallery Lightbox */}
      <BuzzImageLightbox
        items={previewGallery?.sources ?? null}
        initialIndex={previewGallery?.index ?? 0}
        onClose={() => setPreviewGallery(null)}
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
  listContent: {
    paddingVertical: 12,
  },
  emptyState: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 32,
    paddingVertical: 80,
    gap: 8,
  },
  stickyDateWrap: {
    position: 'absolute',
    top: 10,
    left: 0,
    right: 0,
    alignItems: 'center',
    zIndex: 10,
  },
  stickyDatePill: {
    paddingHorizontal: 12,
    paddingVertical: 4,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    shadowColor: '#000',
    shadowOpacity: 0.12,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 2 },
    elevation: 4,
  },
  jumpToLatestBtn: {
    position: 'absolute',
    right: 16,
    bottom: 14,
    width: 40,
    height: 40,
    borderRadius: 20,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
    shadowColor: '#000',
    shadowOpacity: 0.16,
    shadowRadius: 10,
    shadowOffset: { width: 0, height: 4 },
    elevation: 6,
  },
});
