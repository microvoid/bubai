import { Injectable } from '@nestjs/common';
import type {
  ImBridgeInboundResult,
  InboundContextMessage,
  NormalizedInboundMessage,
} from './im-bridge-adapter.interface.js';

export const DEFAULT_FORWARD_FOLLOWUP_WAIT_MS = 2000;
export const MAX_FORWARD_FOLLOWUP_WAIT_MS = 10_000;

export interface ForwardFollowupSeed<T> {
  installationId: string;
  chatId: string;
  senderExternalId: string;
  seedMessageId: string;
  payload: T;
  flush: (payload: T) => void | Promise<void>;
}

export interface ForwardFollowupMatch {
  installationId: string;
  chatId: string;
  senderExternalId: string;
  seedMessageId: string;
}

export interface FeishuInboundEventEnvelope {
  senderType: string;
  senderExternalId: string;
  chatId: string;
  messageId: string;
  messageType: string;
  rootId?: string;
  parentId?: string;
}

interface PendingForwardFollowup<T> {
  seed: ForwardFollowupSeed<T>;
  timer: ReturnType<typeof setTimeout>;
}

/** In-memory grace window for pairing a forwarded message with an immediate comment. */
export class ForwardFollowupBuffer<T> {
  private readonly pending = new Map<string, PendingForwardFollowup<T>>();

  constructor(
    private readonly defaultWaitMs = DEFAULT_FORWARD_FOLLOWUP_WAIT_MS,
    private readonly onFlushError: (error: unknown) => void = () => {},
  ) {}

  get size(): number {
    return this.pending.size;
  }

  private makeKey(installationId: string, chatId: string, seedMessageId: string): string {
    return `${installationId}:${chatId}:${seedMessageId}`;
  }

  hold(seed: ForwardFollowupSeed<T>, waitMs = this.defaultWaitMs): boolean {
    if (!Number.isFinite(waitMs) || waitMs <= 0) return false;
    const key = this.makeKey(seed.installationId, seed.chatId, seed.seedMessageId);
    if (this.pending.has(key)) return true;

    const timer = setTimeout(() => {
      const entry = this.pending.get(key);
      if (!entry) return;
      this.pending.delete(key);
      void Promise.resolve(entry.seed.flush(entry.seed.payload)).catch(this.onFlushError);
    }, waitMs);
    timer.unref?.();
    this.pending.set(key, { seed, timer });
    return true;
  }

  take(match: ForwardFollowupMatch): ForwardFollowupSeed<T> | undefined {
    const key = this.makeKey(match.installationId, match.chatId, match.seedMessageId);
    const entry = this.pending.get(key);
    if (!entry) return undefined;
    const { seed } = entry;
    if (
      seed.installationId !== match.installationId ||
      seed.chatId !== match.chatId ||
      seed.senderExternalId !== match.senderExternalId
    ) {
      return undefined;
    }

    clearTimeout(entry.timer);
    this.pending.delete(key);
    return seed;
  }

  clearInstallation(installationId: string): void {
    for (const [key, entry] of this.pending.entries()) {
      if (entry.seed.installationId === installationId) {
        clearTimeout(entry.timer);
        this.pending.delete(key);
      }
    }
  }

  clear(): void {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
    }
    this.pending.clear();
  }
}

@Injectable()
export class FeishuForwardFollowupPolicy {
  static composeForwardFollowupContent(seedContent: string, followupContent: string): string {
    const seed = seedContent.trim();
    const followup = followupContent.trim();
    if (!seed) return followup;
    if (!followup) return seed;
    return (
      `<forwarded_context>\n${seed}\n</forwarded_context>\n\n` +
      `<user_request>\n${followup}\n</user_request>`
    );
  }

  static resolveForwardFollowupWaitMs(
    env?: Record<string, string | undefined>,
  ): number {
    const raw = env?.BUBAI_FEISHU_FORWARD_FOLLOWUP_WAIT_MS?.trim();
    if (!raw) return DEFAULT_FORWARD_FOLLOWUP_WAIT_MS;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_FORWARD_FOLLOWUP_WAIT_MS;
    if (parsed === 0) return 0;
    return Math.min(MAX_FORWARD_FOLLOWUP_WAIT_MS, Math.floor(parsed));
  }

  static extractEventEnvelope(
    rawEvent: Record<string, unknown>,
  ): FeishuInboundEventEnvelope | null {
    const nestedEvent =
      rawEvent.event && typeof rawEvent.event === 'object'
        ? (rawEvent.event as Record<string, unknown>)
        : undefined;
    const event = (nestedEvent ?? rawEvent) as {
      sender?: {
        sender_type?: unknown;
        sender_id?: { open_id?: unknown; user_id?: unknown };
      };
      message?: {
        message_id?: unknown;
        chat_id?: unknown;
        message_type?: unknown;
        root_id?: unknown;
        parent_id?: unknown;
      };
    };

    const msg = event?.message;
    const chatId = typeof msg?.chat_id === 'string' ? msg.chat_id.trim() : '';
    const messageId = typeof msg?.message_id === 'string' ? msg.message_id.trim() : '';
    if (!chatId || !messageId) return null;

    const senderType =
      typeof event?.sender?.sender_type === 'string' ? event.sender.sender_type.trim() : '';
    const openId =
      typeof event?.sender?.sender_id?.open_id === 'string'
        ? event.sender.sender_id.open_id.trim()
        : '';
    const userId =
      typeof event?.sender?.sender_id?.user_id === 'string'
        ? event.sender.sender_id.user_id.trim()
        : '';
    const messageType = typeof msg?.message_type === 'string' ? msg.message_type.trim() : '';
    const rootId =
      typeof msg?.root_id === 'string' && msg.root_id.trim() ? msg.root_id.trim() : undefined;
    const parentId =
      typeof msg?.parent_id === 'string' && msg.parent_id.trim() ? msg.parent_id.trim() : undefined;

    return {
      senderType,
      senderExternalId: openId || userId,
      chatId,
      messageId,
      messageType,
      ...(rootId ? { rootId } : {}),
      ...(parentId ? { parentId } : {}),
    };
  }

  static mergeInboundMessages(
    seed: NormalizedInboundMessage,
    followup: NormalizedInboundMessage,
    seedMessageId: string,
  ): NormalizedInboundMessage {
    const attachments = [...(seed.attachments ?? []), ...(followup.attachments ?? [])];
    const contextById = new Map<string, InboundContextMessage>();
    for (const ctx of [...(seed.contextMessages ?? []), ...(followup.contextMessages ?? [])]) {
      if (
        !ctx.externalMessageId ||
        ctx.externalMessageId === seedMessageId ||
        ctx.externalMessageId === followup.externalMessageId
      ) {
        continue;
      }
      if (!contextById.has(ctx.externalMessageId)) {
        contextById.set(ctx.externalMessageId, ctx);
      }
    }
    const contextMessages = [...contextById.values()].sort(
      (a, b) => (a.createdAtMs ?? 0) - (b.createdAtMs ?? 0),
    );

    return {
      externalChatId: followup.externalChatId || seed.externalChatId,
      externalChatName: followup.externalChatName ?? seed.externalChatName,
      externalMessageId: followup.externalMessageId,
      externalThreadId: seed.externalThreadId,
      externalRootId: seed.externalRootId,
      externalParentId: seed.externalParentId,
      senderExternalId: followup.senderExternalId ?? seed.senderExternalId,
      senderName: followup.senderName ?? seed.senderName,
      content: FeishuForwardFollowupPolicy.composeForwardFollowupContent(
        seed.content,
        followup.content,
      ),
      chatType: followup.chatType,
      mentionedBot: seed.mentionedBot || followup.mentionedBot,
      ...(attachments.length > 0 ? { attachments } : {}),
      ...(contextMessages.length > 0 ? { contextMessages } : {}),
    };
  }

  /**
   * Synchronously decide whether an inbound WS event matches a held forward seed,
   * should itself be held as a new forward seed, or should dispatch immediately.
   * Must execute synchronously before any `await` so back-to-back WS frames never race.
   */
  static routeInboundEvent(params: {
    buffer: ForwardFollowupBuffer<Record<string, unknown>>;
    installationId: string;
    data: Record<string, unknown>;
    waitMs: number;
    onFlush: (seedData: Record<string, unknown>) => void | Promise<void>;
  }):
    | { action: 'matched'; seedData: Record<string, unknown>; seedMessageId: string }
    | { action: 'held' }
    | { action: 'dispatch' } {
    const env = FeishuForwardFollowupPolicy.extractEventEnvelope(params.data);
    if (!env || env.senderType === 'app' || !env.senderExternalId) {
      return { action: 'dispatch' };
    }
    if (env.rootId || env.parentId) {
      const seedIds = [env.rootId || env.parentId, env.parentId].filter(
        (id, idx, arr): id is string => Boolean(id) && arr.indexOf(id) === idx,
      );
      for (const seedMessageId of seedIds) {
        const matched = params.buffer.take({
          installationId: params.installationId,
          chatId: env.chatId,
          senderExternalId: env.senderExternalId,
          seedMessageId,
        });
        if (matched) {
          return { action: 'matched', seedData: matched.payload, seedMessageId: matched.seedMessageId };
        }
      }
    }
    const isTopLevelSeed =
      !env.rootId &&
      !env.parentId &&
      (env.messageType === 'merge_forward' || env.messageType === 'interactive');
    if (isTopLevelSeed && params.waitMs > 0) {
      const held = params.buffer.hold(
        {
          installationId: params.installationId,
          chatId: env.chatId,
          senderExternalId: env.senderExternalId,
          seedMessageId: env.messageId,
          payload: params.data,
          flush: params.onFlush,
        },
        params.waitMs,
      );
      if (held) return { action: 'held' };
    }
    return { action: 'dispatch' };
  }

  static combineParsedResults(
    seedParsed: ImBridgeInboundResult,
    followupParsed: ImBridgeInboundResult,
    seedMessageId: string,
  ): ImBridgeInboundResult | null {
    if (seedParsed.kind === 'message' && followupParsed.kind === 'message') {
      return {
        kind: 'message',
        message: FeishuForwardFollowupPolicy.mergeInboundMessages(
          seedParsed.message,
          followupParsed.message,
          seedMessageId,
        ),
      };
    }
    if (followupParsed.kind === 'message') return followupParsed;
    if (seedParsed.kind === 'message') return seedParsed;
    return null;
  }
}

export const composeForwardFollowupContent =
  FeishuForwardFollowupPolicy.composeForwardFollowupContent;
export const resolveForwardFollowupWaitMs =
  FeishuForwardFollowupPolicy.resolveForwardFollowupWaitMs;
