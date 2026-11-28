import { groupDmLabel } from '@buzz-botmux/chat-client';
import { useTimeline } from '@/store/localTimeline';
import { coalescedRefresh } from '@/store/coalescedRefresh';
import { attachmentSource } from '@/services/attachments';
import { ConversationHeader } from '@/components/ConversationHeader';
import { useMessageActions, useMessageScroll } from '@/store/useMessageActions';
import type {
  ChatMessage,
  MessageAttachment,
  Participant,
} from '@buzz-botmux/chat-client';
import { buzzGrid, buzzRadii, buzzTypography } from '@buzz-botmux/design-tokens';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import { useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  FlatList,
  Image,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { BuzzComposer } from '@/components/BuzzComposer';
import { BuzzMessageBubble, conversationPair, formatDayLabel, messagesStack } from '@/components/BuzzMessageBubble';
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
  const {
    client,
    serverUrl, authToken, activeOrgId,
    currentUserId,
    channels,
    participants,
    asks,
    answerAsk,
    wsState,
    subscribeWsEvents,
    clearChannelUnread, refreshBootstrap,
  } = useBubai();

  const channel = useMemo(
    () => channels.find((c) => c.id === channelId),
    [channelId, channels],
  );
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
      Alert.alert('加入频道失败', '请稍后重试。');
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
  const [previewAttachment, setPreviewAttachment] = useState<MessageAttachment | null>(null);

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
      if (!snapshot().length && (error?.status !== 401 || !authToken)) Alert.alert('加载失败', String(error));
    });
    return () => { focused.current = false; };
  }, [loadInitial, wsState, authToken, snapshot]));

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
      Alert.alert('置顶操作失败', err instanceof Error ? err.message : '操作失败');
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
            Alert.alert('删除失败', err instanceof Error ? err.message : '操作失败');
          }
        },
      },
    ]);
  };

  // Inverted list data: newest at index 0
  const invertedMessages = useMemo(() => [...messages].reverse(), [messages]);
  const scroll = useMessageScroll(invertedMessages, messageId);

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
      {/* Pending Asks Inline Bar */}
      {!readOnly && asks.length > 0 && (
        <View
          style={[
            styles.askBanner,
            { backgroundColor: colors.surfaceContainerLow, borderBottomColor: colors.outline },
          ]}
        >
          <View style={{ flex: 1 }}>
            <Text style={[buzzTypography.label, { color: colors.onSurface }]} numberOfLines={1}>
              {asks[0].botName || asks[0].larkAppId} 等待审批
            </Text>
            <Text
              style={[buzzTypography.caption, { color: colors.onSurfaceVariant }]}
              numberOfLines={1}
            >
              {asks[0].questions?.[0]?.question || asks[0].prompt || asks[0].title || asks[0].askId}
            </Text>
          </View>
          <Pressable
            onPress={() => {
              void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
              void answerAsk(asks[0], asks[0].questions?.[0]?.options?.[0]?.key || 'approve');
            }}
            style={[styles.askQuickBtn, { backgroundColor: colors.primary }]}
          >
            <Text style={[buzzTypography.micro, { color: colors.onPrimary }]}>
              {asks[0].questions?.[0]?.options?.[0]?.label || '批准'}
            </Text>
          </Pressable>
        </View>
      )}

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
          <FlatList
            {...scroll}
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
                  onLongPress={msg => { if (!readOnly) setActionMessage(msg); }}
                  onToggleReaction={(mid, emoji) => { if (!readOnly) void handleToggleReaction(mid, emoji); }}
                  onOpenThread={readOnly ? undefined : (msg) =>
                    router.push(`/thread/${encodeURIComponent(channelId)}/${encodeURIComponent(msg.id)}`)
                  }
                  onOpenImage={setPreviewAttachment}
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

      {/* Full-Screen Image Preview */}
      <Modal
        visible={Boolean(previewAttachment)}
        transparent
        animationType="fade"
        onRequestClose={() => setPreviewAttachment(null)}
      >
        <Pressable
          style={[styles.imageModal, { paddingTop: insets.top, paddingBottom: insets.bottom }]}
          onPress={() => setPreviewAttachment(null)}
        >
          <Pressable
            onPress={() => setPreviewAttachment(null)}
            style={{
              position: 'absolute',
              top: insets.top + 12,
              right: 16,
              zIndex: 10,
              width: 36,
              height: 36,
              borderRadius: 18,
              backgroundColor: 'rgba(255,255,255,0.18)',
              alignItems: 'center',
              justifyContent: 'center',
            }}
          >
            <Ionicons name="close" size={22} color="#fff" />
          </Pressable>
          {previewAttachment && (
            <Image
              source={attachmentSource(serverUrl!, previewAttachment.url, authToken)}
              style={styles.fullImage}
              resizeMode="contain"
            />
          )}
        </Pressable>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  askBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: buzzGrid.xs,
    paddingVertical: 9,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  askQuickBtn: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: buzzRadii.pill,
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
  imageModal: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.92)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  fullImage: {
    width: '94%',
    height: '80%',
  },
});
