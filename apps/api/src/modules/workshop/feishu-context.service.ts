import { Injectable, Logger, Optional } from '@nestjs/common';
import {
  FeishuContentParser,
  type FeishuExtractOptions,
  type FeishuExtractedPayload,
} from './feishu-content.policy.js';
import {
  FeishuMediaService,
  type FeishuApiClient,
  type FeishuCredentials,
} from './feishu-media.service.js';
import {
  FeishuMessageDetailPolicy,
  type EnrichableHistoryItem,
  type FeishuMessageDetailResult,
  type FeishuUserNameResolver,
  type RawFeishuMessageItem,
} from './feishu-message-detail.policy.js';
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

export type { FeishuApiClient, FeishuCredentials, FeishuMessageDetailResult, RawFeishuMessageItem };

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

export interface EnrichContextParams {
  chatId: string;
  chatType: 'dm' | 'group';
  messageId: string;
  messageType?: string;
  rawContent?: string;
  threadId?: string;
  rootId?: string;
  parentId?: string;
  skipParentId?: string;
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
const PERMISSION_DENIED_CODES = new Set([99991672, 99991679]);

@Injectable()
export class FeishuContextService {
  private readonly logger = new Logger(FeishuContextService.name);
  private readonly chatNameCache = new Map<string, CacheEntry<string>>();
  private readonly userNameCache = new Map<string, CacheEntry<string>>();
  private readonly contactDeniedUntil = new Map<string, number>();
  private readonly historyPermissionWarnings = new Map<string, ImBridgePermissionWarning>();
  private readonly lastWarnAt = new Map<string, number>();

  constructor(
    @Optional() private readonly mediaService: FeishuMediaService = new FeishuMediaService(),
  ) {}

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

  private warnThrottled(key: string, message: string): void {
    const now = Date.now();
    if (now - (this.lastWarnAt.get(key) ?? 0) >= WARN_THROTTLE_MS) {
      this.lastWarnAt.set(key, now);
      this.logger.warn(message);
    }
  }

  fetchMessageDetail(
    client: FeishuApiClient,
    creds: FeishuCredentials,
    messageId: string,
    options?: { userCardContent?: boolean },
  ): Promise<FeishuMessageDetailResult> {
    return FeishuMessageDetailPolicy.fetchMessageDetail(client, creds, messageId, options);
  }

  expandMergeForward(
    client: FeishuApiClient,
    creds: FeishuCredentials,
    rootMessageId: string,
    maxDepth = 5,
    options?: { resolveUserName?: FeishuUserNameResolver },
  ): Promise<FeishuExtractedPayload> {
    return FeishuMessageDetailPolicy.expandMergeForward(client, creds, rootMessageId, maxDepth, {
      resolveUserName:
        options?.resolveUserName ?? ((openId) => this.resolveUserName(client, creds, openId)),
    });
  }

  resolveInteractiveCard(
    client: FeishuApiClient,
    creds: FeishuCredentials,
    messageId: string,
    options?: FeishuExtractOptions,
  ): Promise<FeishuExtractedPayload | null> {
    return FeishuMessageDetailPolicy.resolveInteractiveCard(client, creds, messageId, options);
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
      const name =
        (typeof user?.name === 'string' && user.name.trim()) ||
        (typeof user?.en_name === 'string' && user.en_name.trim()) ||
        '';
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

    const effectiveParentId =
      params.parentId && params.parentId !== params.skipParentId ? params.parentId : undefined;
    const shouldFetchHistory =
      params.contextHistoryLimit > 0 &&
      (params.chatType === 'group' || Boolean(params.threadId) || Boolean(effectiveParentId));
    const resolveUserNameCb: FeishuUserNameResolver = (uid) =>
      this.resolveUserName(client, creds, uid, mentionNames);

    const [externalChatName, resolvedTrigger, historyCandidates] = await Promise.all([
      params.chatType === 'group' ? this.resolveChatName(client, creds, params.chatId) : Promise.resolve(undefined),
      FeishuMessageDetailPolicy.resolveTriggerPayload(client, creds, { ...params, resolveUserName: resolveUserNameCb }),
      shouldFetchHistory
        ? this.fetchHistoryCandidates(client, creds, params, effectiveParentId, mentionNames, resolveUserNameCb)
        : Promise.resolve([] as EnrichableHistoryItem[]),
    ]);

    const senderName = await this.resolveUserName(client, creds, params.senderExternalId, mentionNames);
    const resolvedSenderNames = new Map<string, string>();
    for (const item of historyCandidates) {
      if (item.senderExternalId && item.senderName) resolvedSenderNames.set(item.senderExternalId, item.senderName);
    }
    const missingSenderIds = new Set(
      historyCandidates
        .filter((i) => i.senderExternalId && !i.senderName && !resolvedSenderNames.has(i.senderExternalId))
        .map((i) => i.senderExternalId!),
    );
    await Promise.all(
      [...missingSenderIds].map(async (uid) => {
        const name = await this.resolveUserName(client, creds, uid, mentionNames);
        if (name) resolvedSenderNames.set(uid, name);
      }),
    );

    const mediaBudget = { count: 0, totalBytes: 0 };
    const triggerAttachments = await this.mediaService.downloadRefsForMessage(
      client, creds, params.messageId, resolvedTrigger.mediaRefs, mediaBudget,
    );
    const triggerContent =
      resolvedTrigger.text.trim() || triggerAttachments.length > 0 || resolvedTrigger.mediaRefs.length === 0
        ? resolvedTrigger.text
        : this.mediaService.fallbackPlaceholder(resolvedTrigger.mediaRefs);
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
        senderName: item.senderName ?? (item.senderExternalId ? resolvedSenderNames.get(item.senderExternalId) : undefined),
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
    effectiveParentId: string | undefined,
    mentionNames: Map<string, string>,
    resolveUserNameCb: FeishuUserNameResolver,
  ): Promise<EnrichableHistoryItem[]> {
    const effectiveRootId =
      params.rootId && params.rootId !== params.skipParentId ? params.rootId : undefined;
    const parseItem = (raw: RawFeishuMessageItem, triggerMs?: number) =>
      FeishuMessageDetailPolicy.parseHistoryItem({
        raw,
        currentMessageId: params.messageId,
        triggerMs,
        botOpenId: params.botOpenId,
        appId: creds.appId,
        parentId: effectiveParentId,
        rootId: effectiveRootId,
        skipParentId: params.skipParentId,
        mentionNames,
      });

    const isDmParentOnly = params.chatType === 'dm' && !params.threadId && Boolean(effectiveParentId);
    if (isDmParentOnly && effectiveParentId) {
      const parentItem = await this.fetchSingleMessage(client, creds, effectiveParentId);
      const parsedParent = parentItem ? parseItem(parentItem) : null;
      if (!parsedParent) return [];
      parsedParent.isQuotedParent = true;
      await FeishuMessageDetailPolicy.enrichHistoryItems(client, creds, [parsedParent], params.botOpenId, resolveUserNameCb);
      return [parsedParent];
    }

    const triggerMs = FeishuMessageDetailPolicy.parseTimestampMs(params.createTimeRaw);
    const items: RawFeishuMessageItem[] = [];
    const base = FeishuProtocol.apiBase(creds.domain);
    try {
      const token = await client.fetchTenantAccessToken(creds.appId, creds.appSecret, creds.domain);
      const qs = new URLSearchParams({
        container_id_type: params.threadId ? 'thread' : 'chat',
        container_id: params.threadId || params.chatId,
        sort_type: 'ByCreateTimeDesc',
        page_size: String(Math.min(50, params.contextHistoryLimit + 5)),
        with_sender_name: 'true',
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
        items.push(...(parsed.data.items as RawFeishuMessageItem[]));
      }
    } catch (err) {
      this.warnThrottled(
        `history:${creds.appId}`,
        `Feishu history fetch failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    const candidates: EnrichableHistoryItem[] = [];
    const seenIds = new Set<string>();
    for (const raw of items) {
      const parsed = parseItem(raw, triggerMs);
      if (!parsed || seenIds.has(parsed.externalMessageId)) continue;
      seenIds.add(parsed.externalMessageId);
      if (effectiveParentId && parsed.externalMessageId === effectiveParentId) parsed.isQuotedParent = true;
      candidates.push(parsed);
    }
    candidates.sort((a, b) => (a.createdAtMs ?? 0) - (b.createdAtMs ?? 0));
    const trimmed = candidates.slice(-params.contextHistoryLimit);

    const prependMissingAncestor = async (ancestorId: string | undefined, markQuoted: boolean) => {
      if (!ancestorId || trimmed.some((c) => c.externalMessageId === ancestorId)) return;
      const item = await this.fetchSingleMessage(client, creds, ancestorId);
      const parsedItem = item ? parseItem(item) : null;
      if (!parsedItem) return;
      if (markQuoted) parsedItem.isQuotedParent = true;
      trimmed.unshift(parsedItem);
    };
    await prependMissingAncestor(effectiveParentId, true);
    if (params.threadId && effectiveRootId && effectiveRootId !== effectiveParentId) {
      await prependMissingAncestor(effectiveRootId, false);
    }
    await FeishuMessageDetailPolicy.enrichHistoryItems(client, creds, trimmed, params.botOpenId, resolveUserNameCb);
    return trimmed;
  }

  private async fetchSingleMessage(
    client: FeishuApiClient,
    creds: FeishuCredentials,
    messageId: string,
  ): Promise<RawFeishuMessageItem | null> {
    try {
      const detail = await this.fetchMessageDetail(client, creds, messageId, { userCardContent: false });
      return detail.items[0] ?? null;
    } catch {
      return null;
    }
  }
}
