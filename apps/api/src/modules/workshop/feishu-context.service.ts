import { Injectable, Logger, Optional } from '@nestjs/common';
import { FeishuContentParser } from './feishu-content.policy.js';
import {
  FeishuMediaService,
  type FeishuApiClient,
  type FeishuCredentials,
} from './feishu-media.service.js';
import {
  FeishuProtocol,
  type FeishuMediaRef,
  type FeishuMention,
} from './feishu-protocol.policy.js';
import type {
  ImBridgePermissionWarning,
  InboundAttachmentPayload,
  InboundContextMessage,
} from './im-bridge-adapter.interface.js';

export type { FeishuApiClient, FeishuCredentials };

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

interface RawFeishuHistoryItem {
  message_id?: string;
  msg_type?: string;
  create_time?: string | number;
  deleted?: boolean;
  body?: { content?: string };
  content?: string;
  sender?: { id?: string; sender_type?: string; id_type?: string };
  mentions?: FeishuMention[];
}

interface ParsedHistoryCandidate {
  externalMessageId: string;
  senderExternalId?: string;
  content: string;
  createdAtMs?: number;
  isQuotedParent?: boolean;
  mediaRefs: FeishuMediaRef[];
}

interface EnrichContextParams {
  chatId: string;
  chatType: 'dm' | 'group';
  messageId: string;
  threadId?: string;
  parentId?: string;
  createTimeRaw?: string | number;
  senderExternalId?: string;
  botOpenId?: string | null;
  mentions?: FeishuMention[];
  triggerText: string;
  triggerMediaRefs: FeishuMediaRef[];
  contextHistoryLimit: number;
}

const CHAT_NAME_TTL_MS = 10 * 60 * 1000;
const USER_NAME_TTL_MS = 30 * 60 * 1000;
const USER_DENIED_TTL_MS = 15 * 60 * 1000;
const WARN_THROTTLE_MS = 10 * 60 * 1000;
const HISTORY_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const PERMISSION_DENIED_CODES = new Set([99991672, 99991679]);

@Injectable()
export class FeishuContextService {
  private readonly logger = new Logger(FeishuContextService.name);
  private readonly chatNameCache = new Map<string, CacheEntry<string>>();
  private readonly userNameCache = new Map<string, CacheEntry<string>>();
  private readonly contactDeniedUntil = new Map<string, number>();
  private readonly historyPermissionWarnings = new Map<string, ImBridgePermissionWarning>();
  private readonly lastWarnAt = new Map<string, number>();

  getHistoryPermissionWarning(appId: string, domain?: string): ImBridgePermissionWarning | null {
    const key = `${domain || 'feishu'}:${appId}`;
    const entry = this.historyPermissionWarnings.get(key);
    if (!entry) return null;
    if (Date.now() - Date.parse(entry.at) > 30 * 60 * 1000) {
      this.historyPermissionWarnings.delete(key);
      return null;
    }
    return entry;
  }

  constructor(
    @Optional() private readonly mediaService: FeishuMediaService = new FeishuMediaService(),
  ) {}

  private parseTimestampMs(raw: string | number | undefined): number | undefined {
    if (raw === undefined || raw === null || raw === '') return undefined;
    const num = typeof raw === 'number' ? raw : Number(raw);
    if (!Number.isFinite(num) || num <= 0) return undefined;
    return num < 1e12 ? Math.floor(num * 1000) : Math.floor(num);
  }

  private warnThrottled(key: string, message: string): void {
    const now = Date.now();
    if (now - (this.lastWarnAt.get(key) ?? 0) >= WARN_THROTTLE_MS) {
      this.lastWarnAt.set(key, now);
      this.logger.warn(message);
    }
  }

  async resolveChatName(
    client: FeishuApiClient,
    creds: FeishuCredentials,
    chatId: string,
  ): Promise<string | undefined> {
    const key = `${creds.domain || 'feishu'}:${creds.appId}:${chatId}`;
    const cached = this.chatNameCache.get(key);
    if (cached && cached.expiresAt > Date.now()) return cached.value;
    try {
      const token = await client.fetchTenantAccessToken(creds.appId, creds.appSecret, creds.domain);
      const url = `${FeishuProtocol.apiBase(creds.domain)}/open-apis/im/v1/chats/${encodeURIComponent(chatId)}`;
      const parsed = await FeishuProtocol.parseFeishuApiResponse(
        await client.getFetch()(url, { headers: { Authorization: `Bearer ${token}` } }),
      );
      const name = typeof parsed.data?.name === 'string' ? parsed.data.name.trim() : '';
      if (parsed.ok && name) {
        this.chatNameCache.set(key, { value: name, expiresAt: Date.now() + CHAT_NAME_TTL_MS });
        return name;
      }
    } catch {
      // Silent graceful degradation
    }
    return undefined;
  }

  async resolveUserName(
    client: FeishuApiClient,
    creds: FeishuCredentials,
    openId: string | undefined,
    mentionNames?: Map<string, string>,
  ): Promise<string | undefined> {
    if (!openId) return undefined;
    const fromMention = mentionNames?.get(openId);
    if (fromMention) return fromMention;
    const key = `${creds.domain || 'feishu'}:${creds.appId}:${openId}`;
    const cached = this.userNameCache.get(key);
    if (cached && cached.expiresAt > Date.now()) return cached.value;
    const appKey = `${creds.domain || 'feishu'}:${creds.appId}`;
    if ((this.contactDeniedUntil.get(appKey) ?? 0) > Date.now()) return undefined;
    try {
      const token = await client.fetchTenantAccessToken(creds.appId, creds.appSecret, creds.domain);
      const url = `${FeishuProtocol.apiBase(creds.domain)}/open-apis/contact/v3/users/${encodeURIComponent(openId)}?user_id_type=open_id`;
      const res = await client.getFetch()(url, { headers: { Authorization: `Bearer ${token}` } });
      const parsed = await FeishuProtocol.parseFeishuApiResponse(res);
      if (res.status === 403 || (parsed.code !== undefined && PERMISSION_DENIED_CODES.has(parsed.code))) {
        this.contactDeniedUntil.set(appKey, Date.now() + USER_DENIED_TTL_MS);
        return undefined;
      }
      const user = parsed.data?.user as { name?: unknown; en_name?: unknown } | undefined;
      const name = (typeof user?.name === 'string' && user.name.trim()) ||
        (typeof user?.en_name === 'string' && user.en_name.trim()) || '';
      if (parsed.ok && name) {
        this.userNameCache.set(key, { value: name, expiresAt: Date.now() + USER_NAME_TTL_MS });
        return name;
      }
    } catch {
      // Best-effort lookup
    }
    return undefined;
  }

  async enrichInboundContext(
    client: FeishuApiClient,
    creds: FeishuCredentials,
    params: EnrichContextParams,
  ): Promise<{
    externalChatName?: string;
    senderName?: string;
    content: string;
    attachments: InboundAttachmentPayload[];
    contextMessages: InboundContextMessage[];
  }> {
    const mentionNames = new Map<string, string>();
    for (const m of params.mentions ?? []) {
      const id = FeishuContentParser.resolveMentionOpenId(m);
      const name = m.name?.trim();
      if (id && name) mentionNames.set(id, name);
    }

    const shouldFetchHistory =
      params.contextHistoryLimit > 0 &&
      (params.chatType === 'group' || Boolean(params.threadId) || Boolean(params.parentId));

    const [externalChatName, historyCandidates] = await Promise.all([
      params.chatType === 'group'
        ? this.resolveChatName(client, creds, params.chatId)
        : Promise.resolve(undefined),
      shouldFetchHistory
        ? this.fetchHistoryCandidates(client, creds, params, mentionNames)
        : Promise.resolve([] as ParsedHistoryCandidate[]),
    ]);

    const senderName = await this.resolveUserName(client, creds, params.senderExternalId, mentionNames);
    const uniqueSenderIds = new Set(
      historyCandidates.map((i) => i.senderExternalId).filter((id): id is string => Boolean(id)),
    );
    const resolvedSenderNames = new Map<string, string>();
    await Promise.all(
      [...uniqueSenderIds].map(async (uid) => {
        const name = await this.resolveUserName(client, creds, uid, mentionNames);
        if (name) resolvedSenderNames.set(uid, name);
      }),
    );

    const mediaBudget = { count: 0, totalBytes: 0 };
    const triggerAttachments = await this.mediaService.downloadRefsForMessage(
      client, creds, params.messageId, params.triggerMediaRefs, mediaBudget,
    );
    const triggerContent =
      params.triggerText.trim() || triggerAttachments.length > 0 || params.triggerMediaRefs.length === 0
        ? params.triggerText
        : this.mediaService.fallbackPlaceholder(params.triggerMediaRefs);
    const historyAttachmentMap = await this.mediaService.downloadHistoryAttachments(
      client, creds, historyCandidates, mediaBudget,
    );

    const contextMessages: InboundContextMessage[] = [];
    for (const item of historyCandidates) {
      const attachments = historyAttachmentMap.get(item.externalMessageId) ?? [];
      const content = !item.content.trim() && attachments.length === 0 && item.mediaRefs.length > 0
        ? this.mediaService.fallbackPlaceholder(item.mediaRefs)
        : item.content;
      if (!content.trim() && attachments.length === 0) continue;
      contextMessages.push({
        externalMessageId: item.externalMessageId,
        senderExternalId: item.senderExternalId,
        senderName: item.senderExternalId ? resolvedSenderNames.get(item.senderExternalId) : undefined,
        content,
        createdAtMs: item.createdAtMs,
        ...(item.isQuotedParent ? { isQuotedParent: true } : {}),
        ...(attachments.length > 0 ? { attachments } : {}),
      });
    }
    return { externalChatName, senderName, content: triggerContent, attachments: triggerAttachments, contextMessages };
  }

  private async fetchHistoryCandidates(
    client: FeishuApiClient,
    creds: FeishuCredentials,
    params: EnrichContextParams,
    mentionNames: Map<string, string>,
  ): Promise<ParsedHistoryCandidate[]> {
    const triggerMs = this.parseTimestampMs(params.createTimeRaw);
    const items: RawFeishuHistoryItem[] = [];
    const base = FeishuProtocol.apiBase(creds.domain);
    try {
      const token = await client.fetchTenantAccessToken(creds.appId, creds.appSecret, creds.domain);
      const qs = new URLSearchParams({
        container_id_type: params.threadId ? 'thread' : 'chat',
        container_id: params.threadId || params.chatId,
        sort_type: 'ByCreateTimeDesc',
        page_size: String(Math.min(50, params.contextHistoryLimit + 5)),
      });
      const parsed = await FeishuProtocol.parseFeishuApiResponse(
        await client.getFetch()(`${base}/open-apis/im/v1/messages?${qs.toString()}`, {
          headers: { Authorization: `Bearer ${token}` },
        }),
      );
      if (!parsed.ok) {
        if (FeishuProtocol.isPermissionDenied(parsed.status, parsed.code)) {
          this.historyPermissionWarnings.set(`${creds.domain || 'feishu'}:${creds.appId}`, {
            scope: 'im:message.group_msg / im:message:readonly',
            code: parsed.code,
            status: parsed.status,
            message: `Group/thread history fetch denied (HTTP ${parsed.status}, code=${parsed.code ?? 'unknown'}) — enable im:message.group_msg or im:message:readonly`,
            at: new Date().toISOString(),
          });
        }
        this.warnThrottled(
          `history:${creds.appId}`,
          `Feishu history fetch degraded (HTTP ${parsed.status}, code=${parsed.code ?? 'unknown'}): ${parsed.msg || 'denied'}`,
        );
      } else if (Array.isArray(parsed.data?.items)) {
        items.push(...(parsed.data.items as RawFeishuHistoryItem[]));
      }
    } catch (err) {
      this.warnThrottled(
        `history:${creds.appId}`,
        `Feishu history fetch failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    const candidates: ParsedHistoryCandidate[] = [];
    const seenIds = new Set<string>();
    for (const raw of items) {
      const parsed = this.parseHistoryItem(raw, params.messageId, triggerMs, params.botOpenId, mentionNames);
      if (!parsed || seenIds.has(parsed.externalMessageId)) continue;
      seenIds.add(parsed.externalMessageId);
      if (params.parentId && parsed.externalMessageId === params.parentId) parsed.isQuotedParent = true;
      candidates.push(parsed);
    }
    candidates.sort((a, b) => (a.createdAtMs ?? 0) - (b.createdAtMs ?? 0));
    const trimmed = candidates.slice(-params.contextHistoryLimit);

    if (params.parentId && !trimmed.some((c) => c.externalMessageId === params.parentId)) {
      const parentItem = await this.fetchSingleMessage(client, creds, params.parentId);
      const parsedParent = parentItem
        ? this.parseHistoryItem(parentItem, params.messageId, undefined, params.botOpenId, mentionNames)
        : null;
      if (parsedParent) {
        parsedParent.isQuotedParent = true;
        trimmed.unshift(parsedParent);
      }
    }
    return trimmed;
  }

  private async fetchSingleMessage(
    client: FeishuApiClient,
    creds: FeishuCredentials,
    messageId: string,
  ): Promise<RawFeishuHistoryItem | null> {
    try {
      const token = await client.fetchTenantAccessToken(creds.appId, creds.appSecret, creds.domain);
      const url = `${FeishuProtocol.apiBase(creds.domain)}/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`;
      const parsed = await FeishuProtocol.parseFeishuApiResponse(
        await client.getFetch()(url, { headers: { Authorization: `Bearer ${token}` } }),
      );
      if (!parsed.ok || !parsed.data) return null;
      const items = parsed.data.items;
      return Array.isArray(items) && items[0] && typeof items[0] === 'object'
        ? (items[0] as RawFeishuHistoryItem)
        : (parsed.data as unknown as RawFeishuHistoryItem);
    } catch {
      return null;
    }
  }

  private parseHistoryItem(
    raw: RawFeishuHistoryItem,
    currentMessageId: string,
    triggerMs: number | undefined,
    botOpenId: string | null | undefined,
    mentionNames: Map<string, string>,
  ): ParsedHistoryCandidate | null {
    if (raw.deleted === true || raw.msg_type === 'system') return null;
    const messageId = typeof raw.message_id === 'string' ? raw.message_id.trim() : '';
    if (!messageId || messageId === currentMessageId) return null;

    const createdAtMs = this.parseTimestampMs(raw.create_time);
    if (triggerMs && createdAtMs && triggerMs - createdAtMs > HISTORY_MAX_AGE_MS) return null;

    for (const m of raw.mentions ?? []) {
      const id = FeishuContentParser.resolveMentionOpenId(m);
      const name = m.name?.trim();
      if (id && name) mentionNames.set(id, name);
    }

    const extracted = FeishuProtocol.extractMessagePayload(raw.msg_type, raw.body?.content ?? raw.content, {
      mentions: raw.mentions,
      botOpenId,
    });
    if (!extracted.text && extracted.mediaRefs.length === 0) return null;

    const senderExternalId =
      typeof raw.sender?.id === 'string' && raw.sender.id.trim() ? raw.sender.id.trim() : undefined;

    return {
      externalMessageId: messageId,
      senderExternalId,
      content: extracted.text,
      createdAtMs,
      mediaRefs: extracted.mediaRefs,
    };
  }
}
