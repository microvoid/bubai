import {
  normalizeProgressSnapshot,
  type AgentProgressSnapshot,
} from '../../core/progress/index.js';
import type {
  BotAttachment,
  StandardTurnEvent,
  TurnTerminalStatus,
} from '../../core/types.js';

export interface WebhookOutboundOptions {
  botToken?: string;
  fetch?: typeof fetch;
}

export interface WebhookPostMessageInput {
  content: string;
  attachments?: BotAttachment[];
  adapterMeta?: Record<string, unknown>;
  standalone?: boolean;
}

export interface WebhookCompleteTurnInput {
  content: string;
  status?: TurnTerminalStatus;
  attachments?: BotAttachment[];
  adapterMeta?: Record<string, unknown>;
}

export interface WebhookOutboundClient {
  postMessage(input: WebhookPostMessageInput): Promise<unknown>;
  reply(content: string, options?: Omit<WebhookPostMessageInput, 'content'>): Promise<unknown>;
  pushProgress(snapshot: AgentProgressSnapshot): Promise<unknown>;
  completeTurn(input: WebhookCompleteTurnInput): Promise<unknown>;
  fail(message: string, options?: { adapterMeta?: Record<string, unknown> }): Promise<unknown>;
}

function buildCompleteEndpoint(event: StandardTurnEvent): string {
  const progressUrl = event.outboundApi.progressEndpoint;
  if (progressUrl.endsWith('/progress')) {
    return `${progressUrl.slice(0, -'/progress'.length)}/complete`;
  }
  const base = event.outboundApi.endpoint.replace(/\/$/, '');
  return `${base}/${encodeURIComponent(event.outboundApi.placeholderMessageId)}/complete`;
}

export function createWebhookOutboundClient(
  event: StandardTurnEvent,
  options: WebhookOutboundOptions = {},
): WebhookOutboundClient {
  const fetchImpl = options.fetch ?? globalThis.fetch;

  async function postJson(url: string, payload: Record<string, unknown>): Promise<unknown> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (options.botToken) {
      headers.Authorization = `Bearer ${options.botToken}`;
    }
    const response = await fetchImpl(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    });
    const text = await response.text();
    let parsed: unknown = text;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    }
    if (!response.ok) {
      const detail =
        typeof parsed === 'object' && parsed !== null && 'error' in parsed
          ? String((parsed as { error?: unknown }).error)
          : text || response.statusText;
      throw new Error(`BubAI outbound request failed (${response.status}): ${detail}`);
    }
    return parsed;
  }

  async function postMessage(input: WebhookPostMessageInput): Promise<unknown> {
    const payload: Record<string, unknown> = {
      botId: event.outboundApi.botId,
      channelId: event.outboundApi.channelId,
      content: input.content,
      ...(event.outboundApi.threadId ? { threadId: event.outboundApi.threadId } : {}),
      ...(!input.standalone ? { messageId: event.outboundApi.placeholderMessageId } : { standalone: true }),
      ...(input.attachments?.length ? { attachments: input.attachments } : {}),
      ...(input.adapterMeta ? { adapterMeta: input.adapterMeta } : {}),
    };
    return postJson(event.outboundApi.endpoint, payload);
  }

  async function pushProgress(snapshot: AgentProgressSnapshot): Promise<unknown> {
    const normalized = normalizeProgressSnapshot(snapshot);
    return postJson(event.outboundApi.progressEndpoint, normalized as unknown as Record<string, unknown>);
  }

  async function completeTurn(input: WebhookCompleteTurnInput): Promise<unknown> {
    const payload: Record<string, unknown> = {
      content: input.content,
      status: input.status ?? 'completed',
      ...(input.attachments?.length ? { attachments: input.attachments } : {}),
      ...(input.adapterMeta ? { adapterMeta: input.adapterMeta } : {}),
    };
    return postJson(buildCompleteEndpoint(event), payload);
  }

  return {
    postMessage,
    reply(content, opts) {
      return postMessage({ content, ...opts });
    },
    pushProgress,
    completeTurn,
    fail(message, opts) {
      return completeTurn({
        content: message,
        status: 'failed',
        ...(opts?.adapterMeta ? { adapterMeta: opts.adapterMeta } : {}),
      });
    },
  };
}
