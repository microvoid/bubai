import { mobileI18n } from '@/i18n';
import type { ChatMessage } from '@bubai/chat-client';
import type { SendResult } from './drainOutbox';
import type { OutgoingMessage } from './outbox';
import type { LocalMessage, StagedAttachment } from './reconcileTimeline';
import type { DraftScope } from './useDraft';
import {
  appendDraftAttachments,
  consumeDraftAttachments,
  getDraftAttachments,
  prependDraftAttachments,
  removeDraftAttachment,
} from './useDraftAttachments';

export function computeComposerCanSend(params: {
  disabled: boolean;
  isEditing: boolean;
  uploading: boolean;
  text: string;
  hasAttachments?: boolean;
  pendingAttachmentCount?: number;
}): boolean {
  if (params.disabled) return false;
  const hasText = Boolean(params.text.trim());
  if (params.isEditing) return hasText;
  if (params.uploading) return false;
  return hasText || Boolean(params.hasAttachments) || (params.pendingAttachmentCount ?? 0) > 0;
}

export function isSendCancelledError(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.message === mobileI18n.t('chat:composer.sendCancelled', 'Send cancelled')
  );
}

export interface DeliverMessageContext {
  channelId: string;
  threadId: string | null;
  senderId: string;
  sendWsMessage: (payload: OutgoingMessage) => Promise<SendResult>;
  updateRows: (fn: (rows: LocalMessage[]) => LocalMessage[]) => void;
  onEnqueued?: () => void;
  inFlight: Set<string>;
  createId: () => string;
  trackMessageSent?: (props: {
    has_attachments: boolean;
    attachment_count: number;
    mentions_agent: boolean;
    rtt_ms: number;
  }) => void;
}

export async function deliverMessage(
  ctx: DeliverMessageContext,
  content: string,
  attachments?: ChatMessage['attachments'],
  retryId?: string,
  stagedAttachments?: LocalMessage['stagedAttachments'],
): Promise<void> {
  const id = retryId ?? ctx.createId();
  if (ctx.inFlight.has(id)) {
    throw new Error(
      mobileI18n.t('chat:composer.sendingInProgress', 'Message is already being sent'),
    );
  }
  ctx.inFlight.add(id);
  const local: LocalMessage = {
    id,
    channelId: ctx.channelId,
    threadId: ctx.threadId ?? undefined,
    content,
    attachments,
    stagedAttachments,
    senderRole: 'human',
    senderId: ctx.senderId,
    createdAt: Date.now(),
    delivery: 'sending',
  };
  if (!retryId) ctx.onEnqueued?.();
  ctx.updateRows((rows) =>
    rows.some((r) => r.id === id)
      ? rows.map((r) => (r.id === id ? { ...r, delivery: 'sending' } : r))
      : [...rows, local],
  );
  const sendStartedAt = Date.now();
  try {
    const state = await ctx.sendWsMessage({
      messageId: id,
      channelId: ctx.channelId,
      threadId: ctx.threadId ?? undefined,
      content,
      attachments,
      stagedAttachments,
    });
    const attachmentCount = (attachments?.length ?? 0) + (stagedAttachments?.length ?? 0);
    ctx.trackMessageSent?.({
      has_attachments: attachmentCount > 0,
      attachment_count: attachmentCount,
      mentions_agent: /(^|\s)@[\w.-]+/.test(content),
      rtt_ms: Math.max(0, Date.now() - sendStartedAt),
    });
    ctx.updateRows((rows) =>
      rows.map((r) =>
        r.id === id && r.delivery === 'sending'
          ? { ...r, delivery: state === 'sent' ? undefined : state }
          : r,
      ),
    );
  } catch (error) {
    if (isSendCancelledError(error) && !retryId) {
      ctx.updateRows((rows) => rows.filter((r) => r.id !== id));
    } else {
      ctx.updateRows((rows) =>
        rows.map((r) =>
          r.id === id && r.delivery ? { ...r, delivery: 'failed' } : r,
        ),
      );
    }
    throw error;
  } finally {
    ctx.inFlight.delete(id);
  }
}

export interface ActiveEditTarget {
  message: ChatMessage;
  scopeKey: string;
}

export interface SendTextContext {
  hasClient: boolean;
  scope: DraftScope;
  currentEdit: ActiveEditTarget | null;
  isSending: () => boolean;
  setSending: (sending: boolean) => void;
  editMessage: (messageId: string, content: string) => Promise<{ message: ChatMessage }>;
  patchRow: (id: string, changes: Partial<ChatMessage>) => void;
  clearEditIfMatching: (target: ActiveEditTarget) => void;
  readSnapshot: () => LocalMessage[];
  getDraftText: (scope: DraftScope) => string;
  setDraftText: (scope: DraftScope, value: string) => void;
  deliver: (
    content: string,
    attachments?: ChatMessage['attachments'],
    retryId?: string,
    stagedAttachments?: LocalMessage['stagedAttachments'],
  ) => Promise<void>;
  showToast: (message: string) => void;
}

export async function sendComposerText(
  rawText: string,
  ctx: SendTextContext,
): Promise<boolean> {
  const content = rawText.trim();
  if (!ctx.hasClient || ctx.isSending()) return false;

  if (ctx.currentEdit) {
    if (!content) return false;
    ctx.setSending(true);
    try {
      const { message } = await ctx.editMessage(ctx.currentEdit.message.id, content);
      ctx.patchRow(message.id, message);
      ctx.clearEditIfMatching(ctx.currentEdit);
      return true;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      ctx.showToast(
        mobileI18n.t('chat:composer.editFailed', {
          defaultValue: 'Failed to edit: {reason}',
          reason,
        }),
      );
      return false;
    } finally {
      ctx.setSending(false);
    }
  }

  const pendingToSend: StagedAttachment[] = [...getDraftAttachments(ctx.scope)];
  if (!content && !pendingToSend.length) return false;

  ctx.setSending(true);
  const originalDraft = ctx.getDraftText(ctx.scope);
  const failed =
    pendingToSend.length === 0
      ? ctx.readSnapshot().find(
          (row) =>
            row.delivery === 'failed' &&
            !row.attachments?.length &&
            !row.stagedAttachments?.length &&
            row.content === content,
        )
      : undefined;

  if (pendingToSend.length > 0) {
    consumeDraftAttachments(ctx.scope, new Set(pendingToSend.map((file) => file.id)));
  }
  if (originalDraft.trim() === content && originalDraft !== '') {
    ctx.setDraftText(ctx.scope, '');
  }

  try {
    await ctx.deliver(
      content,
      undefined,
      failed?.id,
      pendingToSend.length > 0 ? pendingToSend : undefined,
    );
    return true;
  } catch (error) {
    if (isSendCancelledError(error)) {
      if (pendingToSend.length > 0) {
        prependDraftAttachments(ctx.scope, pendingToSend);
      }
      if (rawText.trim() && !ctx.getDraftText(ctx.scope).trim()) {
        ctx.setDraftText(ctx.scope, rawText);
      }
      return false;
    }
    const reason = error instanceof Error ? error.message : String(error);
    ctx.showToast(
      mobileI18n.t('chat:composer.sendFailed', {
        defaultValue: 'Failed to send: {reason}',
        reason,
      }),
    );
    return false;
  } finally {
    ctx.setSending(false);
  }
}

export interface AttachToDraftContext {
  hasClient: boolean;
  scope: DraftScope;
  isPicking: () => boolean;
  setPicking: (picking: boolean) => void;
  setUploading: (uploading: boolean) => void;
  pickAttachments: () => Promise<StagedAttachment[]>;
  showToast: (message: string) => void;
}

export async function attachToDraft(ctx: AttachToDraftContext): Promise<boolean> {
  if (!ctx.hasClient || ctx.isPicking()) return false;
  ctx.setPicking(true);
  ctx.setUploading(true);
  try {
    const picked = await ctx.pickAttachments();
    if (!picked.length) return false;
    appendDraftAttachments(ctx.scope, picked);
    return true;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    ctx.showToast(
      mobileI18n.t('chat:composer.attachAddFailed', {
        defaultValue: 'Failed to add attachment: {reason}',
        reason,
      }),
    );
    return false;
  } finally {
    ctx.setPicking(false);
    ctx.setUploading(false);
  }
}

export function removePendingDraftAttachment(
  scope: DraftScope,
  id: string,
  removeFiles: (files: readonly StagedAttachment[]) => Promise<void>,
): boolean {
  const removed = removeDraftAttachment(scope, id);
  if (!removed) return false;
  void removeFiles([removed]).catch(() => {});
  return true;
}
