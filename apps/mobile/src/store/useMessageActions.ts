import { mobileI18n } from '@/i18n';
import type { ChatMessage } from '@bubai/chat-client';
import type { LocalMessage } from './localTimeline';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { type FlatList, type ViewToken } from 'react-native';
import { useToast } from '../components/CopyFeedback';
import { pickAttachments, removeStaged } from '../services/pickAttachments';
import { trackMobileEvent } from '../services/telemetry';
import { useBubaiActions, useBubaiAuth } from './BubaiProvider';
import { getDraftValue, setDraftValue, type DraftScope } from './useDraft';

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

  const [edit, setEdit] = useState<{
    message: ChatMessage;
    scopeKey: string;
  } | null>(null);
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

      const id = retryId ?? globalThis.expo.uuidv4();
      if (inFlight.current.has(id)) {
        throw new Error(
          mobileI18n.t('chat:composer.sendingInProgress', 'Message is already being sent'),
        );
      }
      inFlight.current.add(id);
      const local: LocalMessage = {
        id,
        channelId: currentChannelId,
        threadId: currentThreadId ?? undefined,
        content,
        attachments,
        stagedAttachments,
        senderRole: 'human',
        senderId,
        createdAt: Date.now(),
        delivery: 'sending',
      };
      if (!retryId) notifyEnqueued?.();
      updateRows((rows) =>
        rows.some((r) => r.id === id)
          ? rows.map((r) => (r.id === id ? { ...r, delivery: 'sending' } : r))
          : [...rows, local],
      );
      const sendStartedAt = Date.now();
      try {
        const state = await sendWs({
          messageId: id,
          channelId: currentChannelId,
          threadId: currentThreadId ?? undefined,
          content,
          attachments,
          stagedAttachments,
        });
        const attachmentCount = (attachments?.length ?? 0) + (stagedAttachments?.length ?? 0);
        trackMobileEvent('message_sent', {
          has_attachments: attachmentCount > 0,
          attachment_count: attachmentCount,
          mentions_agent: /(^|\s)@[\w.-]+/.test(content),
          rtt_ms: Math.max(0, Date.now() - sendStartedAt),
        });
        updateRows((rows) =>
          rows.map((r) =>
            r.id === id && r.delivery === 'sending'
              ? { ...r, delivery: state === 'sent' ? undefined : state }
              : r,
          ),
        );
      } catch (error) {
        if (
          error instanceof Error &&
          error.message === mobileI18n.t('chat:composer.sendCancelled', 'Send cancelled') &&
          !retryId
        ) {
          updateRows((rows) => rows.filter((r) => r.id !== id));
          await removeStaged(stagedAttachments);
        } else {
          updateRows((rows) =>
            rows.map((r) =>
              r.id === id && r.delivery ? { ...r, delivery: 'failed' } : r,
            ),
          );
        }
        throw error;
      } finally {
        inFlight.current.delete(id);
      }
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

      const content = rawText.trim();
      if (!content || !currentClient || sending.current) return false;
      sending.current = true;
      try {
        if (currentEdit) {
          const { message } = await currentClient.editMessage(currentEdit.message.id, content);
          patchRow(message.id, message);
          setEdit((current) => (current === currentEdit ? null : current));
          return true;
        }
        const failed = readSnapshot().find(
          (row) =>
            row.delivery === 'failed' &&
            !row.attachments?.length &&
            !row.stagedAttachments?.length &&
            row.content === content,
        );
        await deliver(content, undefined, failed?.id);
        if (getDraftValue(...scope).trim() === content) {
          setDraftValue(scope, '');
        }
        return true;
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        showToast(
          currentEdit
            ? mobileI18n.t('chat:composer.editFailed', {
                defaultValue: 'Failed to edit: {reason}',
                reason,
              })
            : mobileI18n.t('chat:composer.sendFailed', {
                defaultValue: 'Failed to send: {reason}',
                reason,
              }),
        );
        return false;
      } finally {
        sending.current = false;
      }
    },
    [deliver],
  );

  const attach = useCallback(
    async (rawText?: string): Promise<boolean> => {
      const { client: currentClient, draftScope: scope, toast: showToast } = latestRef.current;
      if (!currentClient || picking.current) return false;
      picking.current = true;
      setUploading(true);
      try {
        const attachments = await pickAttachments();
        if (!attachments.length) return false;
        const text = rawText !== undefined ? rawText : getDraftValue(...scope);
        await deliver(text.trim(), undefined, undefined, attachments);
        if (getDraftValue(...scope) === text) {
          setDraftValue(scope, '');
        }
        return true;
      } catch (error) {
        showToast(
          mobileI18n.t('chat:composer.attachSendFailed', {
            defaultValue: 'Failed to send attachment: {reason}',
            reason: error instanceof Error ? error.message : String(error),
          }),
        );
        return false;
      } finally {
        picking.current = false;
        setUploading(false);
      }
    },
    [deliver],
  );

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
