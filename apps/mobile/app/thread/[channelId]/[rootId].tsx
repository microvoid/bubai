import { attachmentSource } from '@/services/attachments';
import { ConversationAsks } from '@/components/ConversationAsks';
import { ConversationHeader } from '@/components/ConversationHeader';
import { useTimeline,type LocalMessage } from '@/store/localTimeline';
import { useMessageActions, useMessageScroll } from '@/store/useMessageActions';
import type { ChatMessage, Participant } from '@buzz-botmux/chat-client';
import { buzzGrid, buzzTypography } from '@buzz-botmux/design-tokens';
import { useLocalSearchParams, useRouter } from 'expo-router';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { BuzzComposer } from '@/components/BuzzComposer';
import { BuzzImageLightbox } from '@/components/BuzzImageLightbox';
import { BuzzMessageBubble, formatDayLabel, conversationPair, messagesStack } from '@/components/BuzzMessageBubble';
import { useToast } from '@/components/CopyFeedback';
import { MessageActionSheet } from '@/components/MessageActionSheet';
import { useBubai } from '@/store/BubaiProvider';
import { useBuzzTheme } from '@/theme/ThemeProvider';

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
  const { colors } = useBuzzTheme();
  const toast = useToast();
  const {
    channels,
    client,
    serverUrl,
    authToken,
    currentUserId, activeOrgId,
    participants,
    markThreadRead, wsState,
    subscribeWsEvents,
  } = useBubai();

  const participantMap = useMemo(
    () => new Map<string, Participant>(participants.map((p) => [p.id, p])),
    [participants],
  );

  const {rows:allItems,update,reconcile,snapshot}=useTimeline(serverUrl,currentUserId,activeOrgId,channelId,rootId);
  const root=allItems.find(m=>m.id===rootId);
  const replies=useMemo(()=>allItems.filter(m=>m.id!==rootId),[allItems,rootId]);
  const setRoot=useCallback((fn:(prev:LocalMessage)=>LocalMessage)=>update(prev=>prev.map(m=>m.id===rootId?fn(m):m)),[update,rootId]);
  const setReplies=useCallback((fn:(prev:LocalMessage[])=>LocalMessage[])=>update(prev=>[...prev.filter(m=>m.id===rootId),...fn(prev.filter(m=>m.id!==rootId))]),[update,rootId]);
  const [loading, setLoading] = useState(true);
  const [previewGallery, setPreviewGallery] = useState<{
    sources: ImageSourcePropType[];
    index: number;
  } | null>(null);
  const revealNextReply = useRef(false);
  const {draft, setDraft, editing, startEdit, cancelEdit, uploading, retry, send: handleSendReply, attach, react: handleToggleReaction} =
    useMessageActions(channelId, rootId, update, snapshot, (id, changes) => {
      if (id === rootId) setRoot(prev => prev ? {...prev, ...changes} : prev);
      setReplies(prev => prev.map(m => m.id === id ? {...m, ...changes} : m));
    }, () => { revealNextReply.current = true; });
  const [actionMessage, setActionMessage] = useState<ChatMessage | null>(null);

  const loaded = useRef(false);
  const loadThread = useCallback(async () => {
    if (!client || !channelId || !rootId) return;
    const atRequest = snapshot();
    if (!loaded.current) setLoading(true);
    try {
      const data = await client.getThread(channelId, rootId);
      loaded.current = true;
      reconcile([data.root,...(data.replies??[])], atRequest);
      markThreadRead(channelId, rootId);
    } finally {
      setLoading(false);
    }
  }, [channelId, client, rootId, markThreadRead, reconcile, snapshot]);

  useEffect(() => {
    if (!loaded.current || wsState === 'open') void loadThread().catch(error => {
      if (!snapshot().length && (error?.status !== 401 || !authToken)) toast(`加载失败：${error instanceof Error ? error.message : String(error)}`);
    });
  }, [loadThread, wsState, authToken, snapshot, toast]);

  useEffect(() => {
    return subscribeWsEvents((event) => {
      if (event.type === 'message.created') {
        const msg = event.payload;
        if (msg.channelId !== channelId || msg.threadId !== rootId) return;
        markThreadRead(channelId, rootId);
        setReplies((prev) => (prev.some((r) => r.id === msg.id) ? prev.map(r=>r.id===msg.id?msg:r) : [...prev, msg]));
      } else if (event.type === 'message.updated') {
        const msg = event.payload;
        if (msg.id === rootId) setRoot((prev) => (prev ? { ...prev, ...msg } : msg));
        if (msg.threadId === rootId) {
          setReplies((prev) => prev.map((r) => (r.id === msg.id ? { ...r, ...msg } : r)));
        }
      } else if (event.type === 'message.deleted') {
        if (event.payload.channelId !== channelId) return;
        if (event.payload.id === rootId) {
          router.replace(`/channel/${encodeURIComponent(channelId)}`);
          return;
        }
        setReplies((prev) => prev.filter((r) => r.id !== event.payload.id));
      } else if (event.type === 'reaction.updated') {
        const { messageId, reactions } = event.payload;
        if (messageId === rootId) {
          setRoot((prev) => (prev ? { ...prev, reactions } : prev));
        }
        setReplies((prev) =>
          prev.map((r) => (r.id === messageId ? { ...r, reactions } : r)),
        );
      }
    });
  }, [channelId, rootId, subscribeWsEvents, markThreadRead, router, setRoot, setReplies]);


  const channel = channels.find(item => item.id === channelId);
  const channelLabel = channel?.kind === 'dm' ? participantMap.get(channel.memberIds?.find(id => id !== currentUserId) || '')?.name || channel.topic || channel.name : channel && `#${channel.name}`;
  const pair = useMemo(() => conversationPair(channel), [channel]);
  const scroll = useMessageScroll(allItems, messageId);

  return (
    <View
      style={[
        styles.root,
        { backgroundColor: colors.surface, paddingTop: insets.top, paddingBottom: insets.bottom },
      ]}
    >
      <ConversationHeader title="话题" subtitle={Platform.OS === 'ios' ? channelLabel : undefined} onBack={() => router.back()} />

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
            {...scroll}
            onContentSizeChange={() => {
              if (revealNextReply.current) {
                revealNextReply.current = false;
                scroll.ref.current?.scrollToEnd({ animated: false });
              }
            }}

            keyExtractor={(item) => item.id}
            contentContainerStyle={{ paddingBottom: 12 }}
            renderItem={({ item, index }) => (
              <View>
                <BuzzMessageBubble
                  message={item}
                  onRetry={retry}
                  sender={participantMap.get(item.senderId)}
                  currentUserId={currentUserId}
                  serverBaseUrl={serverUrl || ''}
                  stackPrevious={index > 1 && messagesStack(allItems[index - 1], item)}
                  stackNext={index > 0 && messagesStack(item, allItems[index + 1])}
                  hideSender={!!pair?.has(currentUserId) && pair.has(item.senderId)}
                  showDayDivider={index === 0 || formatDayLabel(allItems[index - 1].createdAt) !== formatDayLabel(item.createdAt)}
                  rootActions={item.id === rootId}
                  inThread
                  onOpenImage={(att) =>
                    setPreviewGallery({
                      sources: [attachmentSource(serverUrl!, att.url, authToken)],
                      index: 0,
                    })
                  }
                  onOpenGallery={(sources, idx) => setPreviewGallery({ sources, index: idx })}
                  onOpenChannel={(targetChannelId) =>
                    router.push(`/channel/${encodeURIComponent(targetChannelId)}`)
                  }
                  onOpenAgentProfile={(aid) =>
                    router.push(
                      `/agent/${encodeURIComponent(aid)}?channelId=${encodeURIComponent(channelId)}`,
                    )
                  }
                  onOpenTerminal={sid => router.push(`/terminal/${encodeURIComponent(sid)}`)}
                  onLongPress={setActionMessage}
                  onToggleReaction={(mid, emoji) => void handleToggleReaction(mid, emoji)}
                />
                {index === 0 && root && (
                  <View style={styles.divider}>
                    <Text style={[buzzTypography.micro, { color: colors.onSurfaceVariant }]}>
                      {replies.length} 条回复
                    </Text>
                    <View style={[styles.line, {backgroundColor:colors.outlineVariant}]} />
                  </View>
                )}
              </View>
            )}
          />
        )}

        <BuzzComposer
          value={draft}
          onChangeText={setDraft}
          onSend={handleSendReply}
          uploading={uploading}
          onPickAttachment={editing ? undefined : attach}
          editingLabel={editing ? '编辑消息' : null}
          onCancelEdit={cancelEdit}
          placeholder="回复话题…"
          currentUserId={currentUserId}
          channel={channels.find(c => c.id === channelId)} messages={allItems} threadMessages={replies}
          participants={participants}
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
        onDelete={msg => Alert.alert('删除消息？', undefined, [
          { text: '取消', style: 'cancel' },
          { text: '删除', style: 'destructive', onPress: () => void client?.deleteMessage(msg.id).catch(error => toast(`删除失败：${error instanceof Error ? error.message : String(error)}`)) },
        ])}
        onClose={() => setActionMessage(null)}
        onReact={(mid, emoji) => void handleToggleReaction(mid, emoji)}
      />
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
  line: { height: StyleSheet.hairlineWidth, flex:1 },
  divider: {
    marginHorizontal: buzzGrid.xs,
    marginVertical: 12,
    flexDirection: 'row',alignItems:'center',gap:8,
    marginBottom:24,
  },
});
