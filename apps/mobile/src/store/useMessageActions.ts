import { mobileI18n } from '@/i18n';
import type { ChatMessage } from '@bubai/chat-client';
import type { LocalMessage } from './localTimeline';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { type FlatList, type ViewToken } from 'react-native';
import { useToast } from '../components/CopyFeedback';
import { pickAttachments, removeStaged } from '../services/pickAttachments';
import { trackMobileEvent } from '../services/telemetry';
import { useBubaiActions, useBubaiAuth } from './BubaiProvider';
import {
  attachToDraft,
  deliverMessage,
  removePendingDraftAttachment,
  sendComposerText,
  type ActiveEditTarget,
} from './messageActionsCore';
import { getDraftValue, setDraftValue, type DraftScope } from './useDraft';
import { useDraftAttachments } from './useDraftAttachments';

export function useMessageActions(
  channelId: string,
  threadId: string | null,
  update: (fn: (rows: LocalMessage[]) => LocalMessage[]) => void,
  snapshot: () => LocalMessage[],
  patch: (id: string, changes: Partial<ChatMessage>) => void,
  onEnqueued?: () => void,
) {
  const { serverUrl, activeOrgId, currentUserId } = useBubaiAuth();
  const { client, sendWsMessage } = useBubaiActions();
  const toast = useToast();

  const draftScope = useMemo<DraftScope>(
    () => [serverUrl, activeOrgId, currentUserId, channelId, ...(threadId ? [threadId] : [])],
    [serverUrl, activeOrgId, currentUserId, channelId, threadId],
  );
  const scopeKey = useMemo(() => JSON.stringify(draftScope), [draftScope]);
  const pendingAttachments = useDraftAttachments(draftScope);

  const [edit, setEdit] = useState<ActiveEditTarget | null>(null);
  const activeEdit = edit?.scopeKey === scopeKey ? edit : null;
  const editingMessage = activeEdit?.message ?? null;

  const [uploading, setUploading] = useState(false);
  const picking = useRef(false);
  const sending = useRef(false);
  const inFlight = useRef(new Set<string>());

  const latestRef = useRef({
    channelId,
    threadId,
    currentUserId,
    client,
    sendWsMessage,
    update,
    snapshot,
    patch,
    onEnqueued,
    toast,
    draftScope,
    scopeKey,
    activeEdit,
  });
  latestRef.current = {
    channelId,
    threadId,
    currentUserId,
    client,
    sendWsMessage,
    update,
    snapshot,
    patch,
    onEnqueued,
    toast,
    draftScope,
    scopeKey,
    activeEdit,
  };

  const deliver = useCallback(
    async (
      content: string,
      attachments?: ChatMessage['attachments'],
      retryId?: string,
      stagedAttachments?: LocalMessage['stagedAttachments'],
    ) => {
      const {
        channelId: currentChannelId,
        threadId: currentThreadId,
        currentUserId: senderId,
        sendWsMessage: sendWs,
        update: updateRows,
        onEnqueued: notifyEnqueued,
      } = latestRef.current;

      await deliverMessage(
        {
          channelId: currentChannelId,
          threadId: currentThreadId,
          senderId,
          sendWsMessage: sendWs,
          updateRows,
          onEnqueued: notifyEnqueued,
          inFlight: inFlight.current,
          createId: () => globalThis.expo.uuidv4(),
          trackMessageSent: (props) => trackMobileEvent('message_sent', props),
        },
        content,
        attachments,
        retryId,
        stagedAttachments,
      );
    },
    [],
  );

  const retry = useCallback(
    async (message: LocalMessage) => {
      const { draftScope: scope, toast: showToast } = latestRef.current;
      try {
        await deliver(
          message.content,
          message.attachments,
          message.id,
          message.stagedAttachments,
        );
        if (getDraftValue(...scope) === message.content) {
          setDraftValue(scope, '');
        }
      } catch (error) {
        showToast(
          mobileI18n.t('chat:composer.sendFailed', {
            defaultValue: 'Failed to send: {reason}',
            reason: error instanceof Error ? error.message : String(error),
          }),
        );
      }
    },
    [deliver],
  );

  const sendText = useCallback(
    async (rawText: string): Promise<boolean> => {
      const {
        client: currentClient,
        activeEdit: currentEdit,
        snapshot: readSnapshot,
        patch: patchRow,
        draftScope: scope,
        toast: showToast,
      } = latestRef.current;

      return sendComposerText(rawText, {
        hasClient: Boolean(currentClient),
        scope,
        currentEdit,
        isSending: () => sending.current,
        setSending: (next) => {
          sending.current = next;
        },
        editMessage: (messageId, content) => currentClient!.editMessage(messageId, content),
        patchRow,
        clearEditIfMatching: (target) => {
          setEdit((current) => (current === target ? null : current));
        },
        readSnapshot,
        getDraftText: (targetScope) => getDraftValue(...targetScope),
        setDraftText: (targetScope, value) => setDraftValue(targetScope, value),
        deliver,
        showToast,
      });
    },
    [deliver],
  );

  const attach = useCallback(async (): Promise<boolean> => {
    const { client: currentClient, draftScope: scope, toast: showToast } = latestRef.current;
    return attachToDraft({
      hasClient: Boolean(currentClient),
      scope,
      isPicking: () => picking.current,
      setPicking: (next) => {
        picking.current = next;
      },
      setUploading,
      pickAttachments,
      showToast,
    });
  }, []);

  const removePendingAttachment = useCallback((id: string) => {
    removePendingDraftAttachment(latestRef.current.draftScope, id, removeStaged);
  }, []);

  const react = useCallback(async (id: string, emoji: string) => {
    const {
      client: currentClient,
      currentUserId: userId,
      patch: patchRow,
      toast: showToast,
    } = latestRef.current;
    if (!currentClient) return;
    try {
      const result = await currentClient.toggleReaction(id, emoji, userId);
      patchRow(result.messageId || id, { reactions: result.reactions ?? [] });
    } catch (error) {
      showToast(
        mobileI18n.t('chat:message.reactionFailed', {
          defaultValue: 'Failed to update reaction: {reason}',
          reason: error instanceof Error ? error.message : String(error),
        }),
      );
    }
  }, []);

  const startEdit = useCallback((message: ChatMessage) => {
    setEdit({ message, scopeKey: latestRef.current.scopeKey });
  }, []);

  const cancelEdit = useCallback(() => {
    setEdit(null);
  }, []);

  return {
    draftScope,
    editingMessage,
    startEdit,
    cancelEdit,
    uploading,
    pendingAttachments,
    removePendingAttachment,
    sendText,
    attach,
    react,
    retry,
  };
}

export function useMessageScroll(items: ChatMessage[], messageId?: string) {
  const ref = useRef<FlatList<ChatMessage>>(null);
  const targetIndex = messageId ? items.findIndex((item) => item.id === messageId) : -1;
  const visible = useRef<Set<string>>(new Set());
  const onViewableItemsChanged = useCallback(
    ({ viewableItems }: { viewableItems: ViewToken<ChatMessage>[] }) => {
      visible.current = new Set(viewableItems.map((token) => token.item.id));
    },
    [],
  );

  useEffect(() => {
    if (!messageId || targetIndex < 0) return;
    let timer: ReturnType<typeof setTimeout>;
    let attempts = 0;
    function locate() {
      if (visible.current.has(messageId!) || attempts++ >= 30) return;
      ref.current?.scrollToIndex({ index: targetIndex, animated: false, viewPosition: 0.5 });
      // A variable-height list can accept a scroll while its final native content
      // size is still growing. Verify that the target entered the viewport.
      timer = setTimeout(locate, 250);
    }
    timer = setTimeout(locate, 100);
    return () => clearTimeout(timer);
  }, [messageId, targetIndex]);

  const onScrollToIndexFailed = useCallback(
    (info: { averageItemLength: number; index: number }) => {
      ref.current?.scrollToOffset({
        offset: info.averageItemLength * info.index,
        animated: false,
      });
    },
    [],
  );

  return {
    ref,
    onViewableItemsChanged,
    onScrollToIndexFailed,
  };
}
