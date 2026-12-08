import type { ChatMessage } from '@bubai/chat-client';

export interface MessageUpdateBatcher {
  enqueue: (messageId: string, patch: Partial<ChatMessage>) => void;
  flush: () => void;
  close: () => void;
}

function mergeMessagePatch(
  prev: Partial<ChatMessage> | undefined,
  next: Partial<ChatMessage>,
): Partial<ChatMessage> {
  if (!prev) return next;
  if (prev.card && next.card) {
    return {
      ...prev,
      ...next,
      card: {
        ...prev.card,
        ...next.card,
      },
    };
  }
  return { ...prev, ...next };
}

function isTerminalCardUpdate(patch: Partial<ChatMessage>): boolean {
  return Boolean(patch.card && patch.card.status !== 'running');
}

/**
 * Coalesces rapid `message.updated` WebSocket frames within a 60ms window per messageId,
 * flushing immediately when a card transitions to a non-running terminal status or when
 * structural events (created/deleted) call `flush()`.
 */
export function createMessageUpdateBatcher(
  onFlush: (updates: ReadonlyMap<string, Partial<ChatMessage>>) => void,
  windowMs = 60,
): MessageUpdateBatcher {
  const pending = new Map<string, Partial<ChatMessage>>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let closed = false;

  const flush = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (closed || pending.size === 0) return;
    const batch = new Map(pending);
    pending.clear();
    onFlush(batch);
  };

  const enqueue = (messageId: string, patch: Partial<ChatMessage>) => {
    if (closed) return;
    pending.set(messageId, mergeMessagePatch(pending.get(messageId), patch));
    if (isTerminalCardUpdate(patch)) {
      flush();
      return;
    }
    if (timer === null) {
      timer = setTimeout(flush, windowMs);
    }
  };

  const close = () => {
    closed = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    pending.clear();
  };

  return { enqueue, flush, close };
}
