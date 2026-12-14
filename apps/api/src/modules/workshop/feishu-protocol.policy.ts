import { createDecipheriv, createHash } from 'node:crypto';
import { BadRequestException, Injectable, UnauthorizedException } from '@nestjs/common';
import { safeTokenEquals } from '../../common/security/crypto.util.js';
import type {
  BridgeReplyMode,
  BridgeReplyTarget,
  BridgeTriggerMode,
} from './bridge-chat-policy.policy.js';
import type { RemoteBridgeChat } from './im-bridge-adapter.interface.js';
import {
  CARD_EMBEDDED_PLACEHOLDER,
  CARD_UPGRADE_FALLBACK,
  FeishuContentParser,
  cardContentHasUpgradeFallback,
  isPureCardUpgradeFallback,
  mergeCardText,
  resolvePostBody,
  unwrapParagraphHtmlText,
  unwrapUserDslContent,
  type FeishuExtractedPayload,
  type FeishuExtractOptions,
  type FeishuMediaRef,
  type FeishuMention,
} from './feishu-content.policy.js';

export {
  CARD_EMBEDDED_PLACEHOLDER,
  CARD_UPGRADE_FALLBACK,
  cardContentHasUpgradeFallback,
  isPureCardUpgradeFallback,
  mergeCardText,
  resolvePostBody,
  unwrapParagraphHtmlText,
  unwrapUserDslContent,
};
export type { FeishuExtractedPayload, FeishuExtractOptions, FeishuMediaRef, FeishuMention };

export type FeishuConnectionMode = 'long_connection' | 'webhook';
export type FeishuThreadIsolation = 'auto' | 'channel';

export interface FeishuInstallationConfig {
  appId?: string;
  domain?: 'feishu' | 'lark';
  allowNewChatsByDefault?: boolean;
  groupTrigger?: BridgeTriggerMode;
  replyMode?: BridgeReplyMode;
  replyTarget?: BridgeReplyTarget;
  connectionMode?: FeishuConnectionMode;
  targetChannelId?: string;
  contextHistoryLimit?: number;
  threadIsolation?: FeishuThreadIsolation;
  reactionsEnabled?: boolean;
  workingReactionEmoji?: string;
  doneReactionEmoji?: string;
  failedReactionEmoji?: string;
}

export interface FeishuReactionConfig {
  enabled: boolean;
  workingEmoji: string;
  doneEmoji: string;
  failedEmoji: string;
}

export type TerminalAgentStatus =
  | 'completed'
  | 'failed'
  | 'interrupted'
  | 'timeout'
  | 'dispatch_failed';

@Injectable()
export class FeishuProtocol {
  static readonly FEISHU_HOST = 'https://open.feishu.cn';
  static readonly LARK_HOST = 'https://open.larksuite.com';
  static readonly DEFAULT_CONTEXT_HISTORY_LIMIT = 15;
  static readonly MAX_CONTEXT_HISTORY_LIMIT = 30;

  static apiBase(domain?: string): string {
    return domain === 'lark' ? FeishuProtocol.LARK_HOST : FeishuProtocol.FEISHU_HOST;
  }

  static parseConfig(configJson: string): FeishuInstallationConfig {
    try {
      return JSON.parse(configJson) as FeishuInstallationConfig;
    } catch {
      return {};
    }
  }

  static resolveContextHistoryLimit(
    config?: FeishuInstallationConfig | Record<string, unknown> | null,
  ): number {
    const raw =
      config && typeof config === 'object'
        ? (config as Record<string, unknown>).contextHistoryLimit
        : undefined;
    if (raw === undefined || raw === null || raw === '') {
      return FeishuProtocol.DEFAULT_CONTEXT_HISTORY_LIMIT;
    }
    const num = typeof raw === 'number' ? raw : Number(raw);
    if (!Number.isFinite(num)) return FeishuProtocol.DEFAULT_CONTEXT_HISTORY_LIMIT;
    return Math.max(0, Math.min(FeishuProtocol.MAX_CONTEXT_HISTORY_LIMIT, Math.floor(num)));
  }

  static resolveThreadIsolation(
    config?: FeishuInstallationConfig | Record<string, unknown> | null,
  ): FeishuThreadIsolation {
    const mode =
      config && typeof config === 'object'
        ? (config as Record<string, unknown>).threadIsolation
        : undefined;
    return mode === 'channel' ? 'channel' : 'auto';
  }

  static resolveReactionConfig(
    config?: FeishuInstallationConfig | Record<string, unknown> | null,
  ): FeishuReactionConfig {
    const rec = config && typeof config === 'object' ? (config as Record<string, unknown>) : {};
    const enabled = rec.reactionsEnabled !== false;
    const readEmoji = (raw: unknown, fallback: string): string => {
      if (typeof raw !== 'string') return fallback;
      const trimmed = raw.trim();
      return /^[A-Za-z0-9_]{1,40}$/.test(trimmed) ? trimmed : fallback;
    };
    const workingEmoji = readEmoji(rec.workingReactionEmoji, 'OnIt');
    const doneEmoji = readEmoji(rec.doneReactionEmoji, 'DONE');
    const rawFailed = typeof rec.failedReactionEmoji === 'string' ? rec.failedReactionEmoji.trim() : '';
    const failedEmoji = /^[A-Za-z0-9_]{1,40}$/.test(rawFailed) ? rawFailed : '';
    return { enabled, workingEmoji, doneEmoji, failedEmoji };
  }

  static isPermissionDenied(status: number, code?: number): boolean {
    return status === 403 || code === 99991672 || code === 99991679;
  }

  static resolveConnectionMode(
    config?: FeishuInstallationConfig | Record<string, unknown> | null,
    transportMode?: string | null,
  ): FeishuConnectionMode {
    const mode = config && typeof config === 'object' ? config.connectionMode : undefined;
    if (mode === 'long_connection') return 'long_connection';
    if (mode === 'webhook') return 'webhook';
    if (transportMode === 'feishu_ws') return 'long_connection';
    return 'webhook';
  }

  static resolveTransportMode(
    config?: FeishuInstallationConfig | Record<string, unknown> | null,
    requestedTransportMode?: string | null,
    existingTransportMode?: string | null,
    hasConfigUpdate = true,
  ): 'feishu_ws' | 'webhook' {
    const explicitMode =
      hasConfigUpdate && config && typeof config === 'object' ? config.connectionMode : undefined;
    if (explicitMode === 'long_connection') return 'feishu_ws';
    if (explicitMode === 'webhook') return 'webhook';
    if (requestedTransportMode === 'feishu_ws') return 'feishu_ws';
    if (requestedTransportMode === 'webhook') return 'webhook';
    return FeishuProtocol.resolveConnectionMode(config, existingTransportMode) === 'long_connection'
      ? 'feishu_ws'
      : 'webhook';
  }

  static decryptPayload(encryptBase64: string, encryptKey: string): Record<string, unknown> {
    const key = createHash('sha256').update(encryptKey, 'utf8').digest();
    const raw = Buffer.from(encryptBase64, 'base64');
    if (raw.length <= 16) {
      throw new BadRequestException('Invalid encrypted Feishu payload');
    }
    const iv = raw.subarray(0, 16);
    const encrypted = raw.subarray(16);
    const decipher = createDecipheriv('aes-256-cbc', key, iv);
    const plain = Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8');
    return JSON.parse(plain) as Record<string, unknown>;
  }

  static extractText(messageType: string | undefined, rawContent: string | undefined): string {
    return FeishuProtocol.extractMessagePayload(messageType, rawContent).text;
  }

  static extractMessagePayload(
    messageType: string | undefined,
    rawContent: string | undefined,
    options?: FeishuExtractOptions,
  ): FeishuExtractedPayload {
    return FeishuContentParser.extractMessagePayload(messageType, rawContent, options);
  }

  static resolveTerminalAgentStatus(payload: Record<string, unknown>): TerminalAgentStatus | null {
    if (payload.senderRole !== 'agent') return null;
    const card = payload.card as { status?: string } | undefined;
    const status = card?.status;
    if (status === 'running' || status === 'waiting_approval') return null;
    if (
      status === 'completed' ||
      status === 'failed' ||
      status === 'interrupted' ||
      status === 'timeout' ||
      status === 'dispatch_failed'
    ) {
      return status;
    }
    if (payload.justCompleted === true) return 'completed';
    return !card ? 'completed' : null;
  }

  static isTerminalAgentPayload(payload: Record<string, unknown>): boolean {
    if (payload.senderRole !== 'agent') return false;
    const content = typeof payload.content === 'string' ? payload.content.trim() : '';
    const hasAttachments = Array.isArray(payload.attachments) && payload.attachments.length > 0;
    if (!content && !hasAttachments) return false;
    return FeishuProtocol.resolveTerminalAgentStatus(payload) !== null;
  }

  static extractExternalMessageId(adapterMeta: unknown): string | undefined {
    const id = (adapterMeta as { bridge?: { externalMessageId?: unknown } } | null)?.bridge
      ?.externalMessageId;
    return typeof id === 'string' && id.trim() ? id.trim() : undefined;
  }

  static extractExternalThreadId(adapterMeta: unknown): string | undefined {
    const id = (adapterMeta as { bridge?: { externalThreadId?: unknown } } | null)?.bridge
      ?.externalThreadId;
    return typeof id === 'string' && id.trim() ? id.trim() : undefined;
  }

  private static getHeaderValue(
    headers: Record<string, string | string[] | undefined> | undefined,
    name: string,
  ): string {
    if (!headers) return '';
    const direct = headers[name] ?? headers[name.toLowerCase()];
    if (direct !== undefined) {
      return (Array.isArray(direct) ? direct[0] : direct)?.trim() ?? '';
    }
    const matchedKey = Object.keys(headers).find((k) => k.toLowerCase() === name.toLowerCase());
    const val = matchedKey ? headers[matchedKey] : undefined;
    return (Array.isArray(val) ? val[0] : val)?.trim() ?? '';
  }

  static verifyWebhookTimestamp(
    headers?: Record<string, string | string[] | undefined>,
    maxSkewSeconds = 300,
  ): void {
    const value = FeishuProtocol.getHeaderValue(headers, 'x-lark-request-timestamp');
    if (!value) {
      throw new UnauthorizedException('Missing Feishu webhook timestamp');
    }
    const ts = Number(value);
    if (!Number.isFinite(ts) || Math.abs(Date.now() / 1000 - ts) > maxSkewSeconds) {
      throw new UnauthorizedException('Stale or invalid Feishu webhook timestamp');
    }
  }

  static verifyWebhookSignature(
    headers: Record<string, string | string[] | undefined> | undefined,
    rawBody: string | Buffer | undefined,
    encryptKey: string,
  ): void {
    const timestamp = FeishuProtocol.getHeaderValue(headers, 'x-lark-request-timestamp');
    const nonce = FeishuProtocol.getHeaderValue(headers, 'x-lark-request-nonce');
    const signature = FeishuProtocol.getHeaderValue(headers, 'x-lark-signature');
    if (!timestamp || !nonce || !signature || rawBody === undefined) {
      throw new UnauthorizedException('Missing Feishu webhook signature headers');
    }
    const bodyStr = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : rawBody;
    const expected = createHash('sha256')
      .update(`${timestamp}${nonce}${encryptKey}${bodyStr}`, 'utf8')
      .digest('hex');
    if (!safeTokenEquals(signature.toLowerCase(), expected.toLowerCase())) {
      throw new UnauthorizedException('Invalid Feishu webhook signature');
    }
  }

  static buildProactiveAttempts(
    base: string,
    chatId: string,
    text: string,
    options?: { uuid?: string; replyMode?: BridgeReplyMode },
  ): Array<{ url: string; body: Record<string, unknown> }> {
    const replyMode = options?.replyMode ?? 'interactive_card';
    const chatUrl = `${base}/open-apis/im/v1/messages?receive_id_type=chat_id`;
    const uuid = options?.uuid?.trim().slice(0, 50) || undefined;
    const uuidField = uuid ? { uuid } : {};
    const textContent = JSON.stringify({ text });
    if (replyMode === 'plain_text') {
      return [{ url: chatUrl, body: { receive_id: chatId, msg_type: 'text', content: textContent, ...uuidField } }];
    }
    const cardContent = JSON.stringify({
      schema: '2.0',
      config: { wide_screen_mode: true },
      body: { elements: [{ tag: 'markdown', content: text }] },
    });
    return [
      { url: chatUrl, body: { receive_id: chatId, msg_type: 'interactive', content: cardContent, ...uuidField } },
      { url: chatUrl, body: { receive_id: chatId, msg_type: 'text', content: textContent, ...uuidField } },
    ];
  }

  static buildReplyAttempts(
    base: string,
    chatId: string,
    replyToMessageId: string,
    text: string,
    options?: { replyInThread?: boolean; uuid?: string; replyMode?: BridgeReplyMode; replyTarget?: BridgeReplyTarget },
  ): Array<{ url: string; body: Record<string, unknown> }> {
    const replyMode = options?.replyMode ?? 'interactive_card';
    const replyTarget = options?.replyTarget ?? 'thread';
    const cardContent = JSON.stringify({
      schema: '2.0',
      config: { wide_screen_mode: true },
      body: { elements: [{ tag: 'markdown', content: text }] },
    });
    const textContent = JSON.stringify({ text });
    const replyUrl = `${base}/open-apis/im/v1/messages/${encodeURIComponent(replyToMessageId)}/reply`;
    const chatUrl = `${base}/open-apis/im/v1/messages?receive_id_type=chat_id`;
    const replyInThread = options?.replyInThread === true;
    const uuid = options?.uuid?.trim().slice(0, 50) || undefined;
    const uuidField = uuid ? { uuid } : {};
    // Never fall back to flat chat send when replying inside a Feishu topic (aligned with botmux).
    if (replyInThread) {
      const threadFields = { reply_in_thread: true, ...uuidField };
      return replyMode === 'plain_text'
        ? [{ url: replyUrl, body: { msg_type: 'text', content: textContent, ...threadFields } }]
        : [
            { url: replyUrl, body: { msg_type: 'interactive', content: cardContent, ...threadFields } },
            { url: replyUrl, body: { msg_type: 'text', content: textContent, ...threadFields } },
          ];
    }
    if (replyTarget === 'chat') {
      return FeishuProtocol.buildProactiveAttempts(base, chatId, text, options);
    }
    if (replyTarget === 'thread') {
      return replyMode === 'plain_text'
        ? [
            { url: replyUrl, body: { msg_type: 'text', content: textContent, reply_in_thread: true, ...uuidField } },
            { url: replyUrl, body: { msg_type: 'text', content: textContent, ...uuidField } },
            { url: chatUrl, body: { receive_id: chatId, msg_type: 'text', content: textContent, ...uuidField } },
          ]
        : [
            { url: replyUrl, body: { msg_type: 'interactive', content: cardContent, reply_in_thread: true, ...uuidField } },
            { url: replyUrl, body: { msg_type: 'text', content: textContent, reply_in_thread: true, ...uuidField } },
            { url: replyUrl, body: { msg_type: 'text', content: textContent, ...uuidField } },
            { url: chatUrl, body: { receive_id: chatId, msg_type: 'text', content: textContent, ...uuidField } },
          ];
    }
    if (replyMode === 'plain_text') {
      return [
        { url: replyUrl, body: { msg_type: 'text', content: textContent, ...uuidField } },
        { url: chatUrl, body: { receive_id: chatId, msg_type: 'text', content: textContent, ...uuidField } },
      ];
    }
    return [
      { url: replyUrl, body: { msg_type: 'interactive', content: cardContent, ...uuidField } },
      { url: replyUrl, body: { msg_type: 'text', content: textContent, ...uuidField } },
      { url: chatUrl, body: { receive_id: chatId, msg_type: 'text', content: textContent, ...uuidField } },
    ];
  }

  static async listRemoteChats(
    fetchImpl: typeof fetch,
    token: string,
    domain?: string,
  ): Promise<RemoteBridgeChat[]> {
    const base = FeishuProtocol.apiBase(domain);
    const results: RemoteBridgeChat[] = [];
    const seenChatIds = new Set<string>();
    const seenTokens = new Set<string>();
    let pageToken = '';
    for (let page = 0; page < 20; page += 1) {
      const qs = new URLSearchParams({ page_size: '100' });
      if (pageToken) qs.set('page_token', pageToken);
      const res = await fetchImpl(`${base}/open-apis/im/v1/chats?${qs.toString()}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const parsed = await FeishuProtocol.parseFeishuApiResponse(res);
      if (!parsed.ok) {
        throw new Error(
          `Feishu list chats failed (HTTP ${parsed.status}, code=${parsed.code ?? 'unknown'}): ${parsed.msg || 'rejected'}`,
        );
      }
      const items = Array.isArray(parsed.data?.items)
        ? (parsed.data.items as Array<Record<string, unknown>>)
        : [];
      for (const item of items) {
        if (item.chat_status !== 'normal') continue;
        const chatId = typeof item.chat_id === 'string' ? item.chat_id.trim() : '';
        if (!chatId || seenChatIds.has(chatId)) continue;
        seenChatIds.add(chatId);
        const name = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : chatId;
        const avatar = typeof item.avatar === 'string' && item.avatar.trim() ? item.avatar.trim() : undefined;
        results.push({
          externalChatId: chatId,
          name,
          chatType: item.chat_mode === 'topic' ? 'topic_group' : 'group',
          ...(avatar ? { avatar } : {}),
        });
      }
      const hasMore = parsed.data?.has_more === true;
      const nextToken = typeof parsed.data?.page_token === 'string' ? parsed.data.page_token.trim() : '';
      if (!hasMore || !nextToken || seenTokens.has(nextToken)) break;
      seenTokens.add(nextToken);
      pageToken = nextToken;
    }
    return results;
  }

  static async parseFeishuApiResponse(res: Response): Promise<{
    ok: boolean;
    status: number;
    code?: number;
    msg?: string;
    data?: Record<string, unknown>;
  }> {
    const body = (await res.json().catch(() => ({}))) as {
      code?: number;
      msg?: string;
      data?: Record<string, unknown>;
    };
    const ok = res.ok && (body.code === 0 || body.code === undefined);
    return { ok, status: res.status, code: body.code, msg: body.msg, data: body.data };
  }
}
