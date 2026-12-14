import { Injectable, Logger, Optional } from '@nestjs/common';
import { FeishuContextService, type FeishuApiClient, type FeishuCredentials } from './feishu-context.service.js';
import {
  FeishuDocCommentPolicy,
  type FeishuDocCommentElement,
  type FeishuDocCommentFileType,
  type FeishuDocCommentRecord,
  type FeishuDocCommentReplyRecord,
} from './feishu-doc-comment.policy.js';
import { FeishuProtocol } from './feishu-protocol.policy.js';
import type {
  ImBridgeInboundResult,
  ImBridgePermissionWarning,
  InboundContextMessage,
  OutboundAttachmentPayload,
} from './im-bridge-adapter.interface.js';

export interface FeishuDocCommentClient extends FeishuApiClient {
  resolveBotOpenId(appId: string, appSecret: string, domain?: string): Promise<string | null>;
  getCachedBotOpenId(appId: string, domain?: string): string | null;
}

interface DocMetaCacheEntry {
  title: string;
  url?: string;
  expiresAt: number;
}

const OUTBOUND_REPLY_TTL_MS = 30 * 60 * 1000;
const MAX_TRACKED_OUTBOUND_REPLIES = 2_000;
const BOT_COMMENT_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_TRACKED_BOT_COMMENTS = 2_000;
const DOC_META_TTL_MS = 10 * 60 * 1000;
const MAX_DOC_META_ENTRIES = 1_000;
const PERMISSION_WARNING_TTL_MS = 30 * 60 * 1000;
const WARN_THROTTLE_MS = 10 * 60 * 1000;
const MAX_REPLY_PAGES = 4;
const REPLIES_PAGE_SIZE = 50;
const MAX_PRIOR_CONTEXT_REPLIES = 20;

@Injectable()
export class FeishuDocCommentService {
  private readonly logger = new Logger(FeishuDocCommentService.name);
  private readonly recentOutboundReplyIds = new Map<string, number>();
  private readonly recentBotComments = new Map<string, number>();
  private readonly docMetaCache = new Map<string, DocMetaCacheEntry>();
  private readonly permissionWarnings = new Map<string, Map<string, ImBridgePermissionWarning>>();
  private readonly lastWarnAt = new Map<string, number>();

  constructor(@Optional() private readonly contextService?: FeishuContextService) {}

  private warnThrottled(key: string, message: string): void {
    const now = Date.now();
    if (now - (this.lastWarnAt.get(key) ?? 0) >= WARN_THROTTLE_MS) {
      this.lastWarnAt.set(key, now);
      this.logger.warn(message);
    }
  }

  private setBoundedTtl<T>(map: Map<string, T>, key: string, value: T, maxSize: number, isExpired: (v: T, now: number) => boolean): void {
    const now = Date.now();
    for (const [k, v] of map) if (isExpired(v, now)) map.delete(k);
    map.delete(key);
    while (map.size >= maxSize) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
    map.set(key, value);
  }

  private hasBoundedTtl(map: Map<string, number>, key: string): boolean {
    const exp = map.get(key);
    if (exp === undefined) return false;
    if (exp <= Date.now()) { map.delete(key); return false; }
    return true;
  }

  private recordOutboundReply(installationId: string, replyId: string): void {
    this.setBoundedTtl(
      this.recentOutboundReplyIds, `${installationId}:${replyId}`, Date.now() + OUTBOUND_REPLY_TTL_MS,
      MAX_TRACKED_OUTBOUND_REPLIES, (exp, now) => exp <= now,
    );
  }

  private isRecentOutboundReply(installationId: string, replyId: string | undefined): boolean {
    return Boolean(replyId && this.hasBoundedTtl(this.recentOutboundReplyIds, `${installationId}:${replyId}`));
  }

  private recordBotComment(installationId: string, fileType: FeishuDocCommentFileType, fileToken: string, commentId: string): void {
    this.setBoundedTtl(
      this.recentBotComments, `${installationId}:${fileType}:${fileToken}:${commentId}`, Date.now() + BOT_COMMENT_TTL_MS,
      MAX_TRACKED_BOT_COMMENTS, (exp, now) => exp <= now,
    );
  }

  private hasRecentBotComment(installationId: string, fileType: FeishuDocCommentFileType, fileToken: string, commentId: string): boolean {
    return this.hasBoundedTtl(this.recentBotComments, `${installationId}:${fileType}:${fileToken}:${commentId}`);
  }

  private recordPermissionWarning(installationId: string, warning: Omit<ImBridgePermissionWarning, 'at'>): void {
    let bucket = this.permissionWarnings.get(installationId);
    if (!bucket) { bucket = new Map(); this.permissionWarnings.set(installationId, bucket); }
    bucket.set(warning.scope, { ...warning, at: new Date().toISOString() });
  }

  getPermissionWarnings(installationId: string): ImBridgePermissionWarning[] {
    const bucket = this.permissionWarnings.get(installationId);
    if (!bucket) return [];
    const now = Date.now();
    const active: ImBridgePermissionWarning[] = [];
    for (const [scope, entry] of bucket.entries()) {
      if (now - Date.parse(entry.at) > PERMISSION_WARNING_TTL_MS) bucket.delete(scope);
      else active.push(entry);
    }
    return active;
  }

  async parseCommentEvent(
    client: FeishuDocCommentClient,
    creds: FeishuCredentials,
    installationId: string,
    rawEvent: Record<string, unknown>,
  ): Promise<ImBridgeInboundResult> {
    const envRes = FeishuDocCommentPolicy.parseEventEnvelope(rawEvent, creds.appId);
    if (!envRes.ok) return { kind: 'ignore', reason: envRes.reason };
    const env = envRes.envelope;

    if (this.isRecentOutboundReply(installationId, env.replyId)) return { kind: 'ignore', reason: 'bot_comment_reply' };
    const cachedBotOpenId = client.getCachedBotOpenId(creds.appId, creds.domain);
    if (cachedBotOpenId && env.fromOpenId && env.fromOpenId === cachedBotOpenId) return { kind: 'ignore', reason: 'bot_comment_reply' };
    if (env.noticeType === 'add_comment' && env.isMentioned === false) return { kind: 'ignore', reason: 'doc_comment_not_mentioned' };

    const botOpenId = await client.resolveBotOpenId(creds.appId, creds.appSecret, creds.domain);
    if (botOpenId && env.fromOpenId && env.fromOpenId === botOpenId) return { kind: 'ignore', reason: 'bot_comment_reply' };

    const fetched = await this.fetchCommentWithPagination(client, creds, installationId, {
      fileType: env.fileType, fileToken: env.fileToken, commentId: env.commentId, targetReplyId: env.replyId,
    });
    if (!fetched.ok) return { kind: 'ignore', reason: fetched.reason };

    const { comment, replies } = fetched;
    if (replies.length === 0) return { kind: 'ignore', reason: 'doc_comment_empty' };

    let triggerReply: FeishuDocCommentReplyRecord;
    let priorReplies: FeishuDocCommentReplyRecord[];
    if (env.replyId) {
      const idx = replies.findIndex((r) => r.reply_id === env.replyId);
      if (idx === -1) return { kind: 'ignore', reason: 'doc_comment_reply_not_found' };
      triggerReply = replies[idx]!;
      priorReplies = replies.slice(0, idx);
    } else {
      triggerReply = replies[replies.length - 1]!;
      priorReplies = replies.slice(0, -1);
    }

    const effectiveReplyId = triggerReply.reply_id?.trim() || env.replyId || env.commentId;
    if (!FeishuDocCommentPolicy.isValidSafeId(effectiveReplyId)) return { kind: 'ignore', reason: 'invalid_doc_comment_reply_id' };
    if (this.isRecentOutboundReply(installationId, effectiveReplyId) || (botOpenId && triggerReply.user_id?.trim() === botOpenId)) {
      return { kind: 'ignore', reason: 'bot_comment_reply' };
    }

    const triggerMentionIds = FeishuDocCommentPolicy.collectReplyMentionIds(triggerReply);
    const mentionsBotInElements = Boolean(botOpenId && triggerMentionIds.includes(botOpenId));
    const mentionsOtherPerson = triggerMentionIds.some((uid) => !botOpenId || uid !== botOpenId);
    const explicitBotMention = env.isMentioned === true || mentionsBotInElements;

    if (env.noticeType === 'add_comment') {
      if (!explicitBotMention) return { kind: 'ignore', reason: 'doc_comment_not_mentioned' };
    } else if (!explicitBotMention) {
      const botInPrior = priorReplies.some(
        (r) => (Boolean(botOpenId) && r.user_id?.trim() === botOpenId) || this.isRecentOutboundReply(installationId, r.reply_id),
      );
      const botParticipated = botInPrior || this.hasRecentBotComment(installationId, env.fileType, env.fileToken, env.commentId);
      if (!botParticipated) return { kind: 'ignore', reason: 'doc_comment_not_mentioned' };
      if (mentionsOtherPerson) return { kind: 'ignore', reason: 'doc_comment_mentions_other' };
      if (botInPrior) this.recordBotComment(installationId, env.fileType, env.fileToken, env.commentId);
    }

    const boundedPrior = priorReplies.slice(-MAX_PRIOR_CONTEXT_REPLIES);
    const triggerUserId = triggerReply.user_id?.trim() || env.fromOpenId;
    const [docMeta, userNames] = await Promise.all([
      this.fetchDocMeta(client, creds, env.fileType, env.fileToken),
      this.resolveReplyUserNames(client, creds, botOpenId, triggerUserId, triggerReply, boundedPrior),
    ]);

    const triggerExtracted = FeishuDocCommentPolicy.extractReplyContent(triggerReply, { botOpenId, userNames });
    if (!triggerExtracted.text.trim()) return { kind: 'ignore', reason: 'empty_text' };

    const contextMessages: InboundContextMessage[] = [];
    for (const prior of boundedPrior) {
      const priorReplyId = prior.reply_id?.trim();
      if (!priorReplyId || !FeishuDocCommentPolicy.isValidSafeId(priorReplyId)) continue;
      const extracted = FeishuDocCommentPolicy.extractReplyContent(prior, { botOpenId, userNames });
      if (!extracted.text.trim()) continue;
      const priorUserId = prior.user_id?.trim() || undefined;
      contextMessages.push({
        externalMessageId: FeishuDocCommentPolicy.encodeMessageId(env.commentId, priorReplyId),
        senderExternalId: priorUserId,
        senderName: priorUserId && priorUserId !== botOpenId ? userNames.get(priorUserId) : undefined,
        content: extracted.text,
        createdAtMs: FeishuDocCommentPolicy.parseTimestampMs(prior.create_time),
      });
    }

    const header = FeishuDocCommentPolicy.buildCommentHeader({
      title: docMeta.title, url: docMeta.url, isWhole: comment.is_whole, quote: comment.quote,
    });
    const attached = FeishuDocCommentPolicy.attachHeaderToContext(header, triggerExtracted.text, contextMessages);

    return {
      kind: 'message',
      message: {
        externalChatId: FeishuDocCommentPolicy.encodeChatId(env.fileType, env.fileToken),
        externalChatName: docMeta.title,
        externalMessageId: FeishuDocCommentPolicy.encodeMessageId(env.commentId, effectiveReplyId),
        externalThreadId: env.commentId,
        senderExternalId: triggerUserId || env.fromUserId || undefined,
        senderName: triggerUserId ? userNames.get(triggerUserId) : undefined,
        content: attached.content,
        chatType: 'group',
        mentionedBot: true,
        ...(attached.contextMessages.length > 0 ? { contextMessages: attached.contextMessages } : {}),
      },
    };
  }

  async sendCommentReply(
    client: FeishuApiClient,
    creds: FeishuCredentials,
    installationId: string,
    params: { chatId: string; replyToMessageId: string; content: string; attachments?: OutboundAttachmentPayload[] },
  ): Promise<{ httpStatus: number; externalMessageId?: string }> {
    const chatTarget = FeishuDocCommentPolicy.parseChatId(params.chatId);
    const msgTarget = FeishuDocCommentPolicy.parseMessageId(params.replyToMessageId);
    if (!chatTarget || !msgTarget) throw new Error('Invalid Feishu doc comment reply target');

    const chunks = FeishuDocCommentPolicy.chunkReplyText(
      FeishuDocCommentPolicy.formatOutboundText(params.content, params.attachments),
    );
    if (chunks.length === 0) throw new Error('Empty Feishu doc comment reply content');

    const token = await client.fetchTenantAccessToken(creds.appId, creds.appSecret, creds.domain);
    const base = FeishuProtocol.apiBase(creds.domain);
    const qs = new URLSearchParams({ file_type: chatTarget.fileType, user_id_type: 'open_id' });
    const url = `${base}/open-apis/drive/v1/files/${encodeURIComponent(chatTarget.fileToken)}/comments/${encodeURIComponent(msgTarget.commentId)}/replies?${qs.toString()}`;
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

    let httpStatus = 200;
    let firstExternalMessageId: string | undefined;

    for (const chunk of chunks) {
      const built = FeishuDocCommentPolicy.buildReplyElements(chunk);
      let parsed = await this.postCommentReply(client, url, headers, built.elements);
      if (
        !parsed.ok && built.hasDocsLink && parsed.status >= 400 && parsed.status < 500 &&
        !FeishuProtocol.isPermissionDenied(parsed.status, parsed.code)
      ) {
        parsed = await this.postCommentReply(client, url, headers, FeishuDocCommentPolicy.flattenElementsToTextRun(built.elements));
      }

      if (!parsed.ok) {
        if (FeishuProtocol.isPermissionDenied(parsed.status, parsed.code)) {
          const detail = `Missing Feishu scope docs:document.comment:create (HTTP ${parsed.status}, code=${parsed.code ?? 'unknown'}) — enable Drive comment reply scope and grant bot document comment access`;
          this.recordPermissionWarning(installationId, { scope: 'docs:document.comment:create', code: parsed.code, status: parsed.status, message: detail });
          this.warnThrottled(`doc-comment-create:${installationId}`, detail);
        }
        throw new Error(`Feishu doc comment reply failed (HTTP ${parsed.status}, code=${parsed.code ?? 'unknown'}): ${parsed.msg || 'rejected'}`);
      }

      httpStatus = parsed.status;
      const replyId = typeof parsed.data?.reply_id === 'string' ? parsed.data.reply_id.trim() : '';
      if (replyId && FeishuDocCommentPolicy.isValidSafeId(replyId)) {
        this.recordOutboundReply(installationId, replyId);
        if (!firstExternalMessageId) firstExternalMessageId = FeishuDocCommentPolicy.encodeMessageId(msgTarget.commentId, replyId);
      }
      this.recordBotComment(installationId, chatTarget.fileType, chatTarget.fileToken, msgTarget.commentId);
    }

    return { httpStatus, ...(firstExternalMessageId ? { externalMessageId: firstExternalMessageId } : {}) };
  }

  private async postCommentReply(client: FeishuApiClient, url: string, headers: Record<string, string>, elements: FeishuDocCommentElement[]) {
    const res = await client.getFetch()(url, { method: 'POST', headers, body: JSON.stringify({ content: { elements } }) });
    return FeishuProtocol.parseFeishuApiResponse(res);
  }

  private async fetchCommentWithPagination(
    client: FeishuApiClient,
    creds: FeishuCredentials,
    installationId: string,
    params: { fileType: FeishuDocCommentFileType; fileToken: string; commentId: string; targetReplyId?: string },
  ): Promise<{ ok: true; comment: FeishuDocCommentRecord; replies: FeishuDocCommentReplyRecord[] } | { ok: false; reason: string }> {
    try {
      const token = await client.fetchTenantAccessToken(creds.appId, creds.appSecret, creds.domain);
      const base = FeishuProtocol.apiBase(creds.domain);
      const batchQs = new URLSearchParams({ file_type: params.fileType, user_id_type: 'open_id' });
      const batchUrl = `${base}/open-apis/drive/v1/files/${encodeURIComponent(params.fileToken)}/comments/batch_query?${batchQs.toString()}`;
      const batchParsed = await FeishuProtocol.parseFeishuApiResponse(
        await client.getFetch()(batchUrl, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ comment_ids: [params.commentId] }),
        }),
      );
      if (!batchParsed.ok) {
        if (FeishuProtocol.isPermissionDenied(batchParsed.status, batchParsed.code)) {
          this.recordReadPermissionDenied(installationId, batchParsed.status, batchParsed.code);
          return { ok: false, reason: 'doc_comment_permission_denied' };
        }
        this.warnThrottled(
          `doc-comment-read:${installationId}`,
          `Feishu doc comment batch_query failed (HTTP ${batchParsed.status}, code=${batchParsed.code ?? 'unknown'}): ${batchParsed.msg || 'failed'}`,
        );
        return { ok: false, reason: 'doc_comment_fetch_failed' };
      }

      const comment = FeishuDocCommentPolicy.extractBatchQueryComment(batchParsed.data, params.commentId);
      if (!comment) return { ok: false, reason: 'doc_comment_not_found' };

      let replies = FeishuDocCommentPolicy.mergeReplies([], comment.reply_list?.replies ?? []);
      let hasMore = comment.has_more === true;
      let pageToken = typeof comment.page_token === 'string' && comment.page_token.trim() ? comment.page_token.trim() : undefined;
      const needsMore = () => (params.targetReplyId ? !replies.some((r) => r.reply_id === params.targetReplyId) : replies.length === 0);

      for (let page = 0; page < MAX_REPLY_PAGES && hasMore && needsMore(); page++) {
        const pageQs = new URLSearchParams({
          file_type: params.fileType, user_id_type: 'open_id', page_size: String(REPLIES_PAGE_SIZE),
          ...(pageToken ? { page_token: pageToken } : {}),
        });
        const pageUrl = `${base}/open-apis/drive/v1/files/${encodeURIComponent(params.fileToken)}/comments/${encodeURIComponent(params.commentId)}/replies?${pageQs.toString()}`;
        const pageParsed = await FeishuProtocol.parseFeishuApiResponse(
          await client.getFetch()(pageUrl, { headers: { Authorization: `Bearer ${token}` } }),
        );
        if (!pageParsed.ok) {
          if (FeishuProtocol.isPermissionDenied(pageParsed.status, pageParsed.code)) {
            this.recordReadPermissionDenied(installationId, pageParsed.status, pageParsed.code);
          }
          break;
        }
        const items = Array.isArray(pageParsed.data?.items) ? (pageParsed.data.items as FeishuDocCommentReplyRecord[]) : [];
        replies = FeishuDocCommentPolicy.mergeReplies(replies, items);
        const nextHasMore = pageParsed.data?.has_more === true;
        const nextToken = typeof pageParsed.data?.page_token === 'string' && pageParsed.data.page_token.trim() ? pageParsed.data.page_token.trim() : undefined;
        if (!nextHasMore || !nextToken || nextToken === pageToken) break;
        hasMore = nextHasMore;
        pageToken = nextToken;
      }

      return { ok: true, comment, replies };
    } catch (err) {
      this.warnThrottled(`doc-comment-read:${installationId}`, `Feishu doc comment fetch error: ${err instanceof Error ? err.message : String(err)}`);
      return { ok: false, reason: 'doc_comment_fetch_failed' };
    }
  }

  private recordReadPermissionDenied(installationId: string, status: number, code?: number): void {
    const detail = `Missing Feishu scope docs:document.comment:read (HTTP ${status}, code=${code ?? 'unknown'}) — enable Drive comment read scope and grant bot document access`;
    this.recordPermissionWarning(installationId, { scope: 'docs:document.comment:read', code, status, message: detail });
    this.warnThrottled(`doc-comment-read-perm:${installationId}`, detail);
  }

  private async fetchDocMeta(
    client: FeishuApiClient,
    creds: FeishuCredentials,
    fileType: FeishuDocCommentFileType,
    fileToken: string,
  ): Promise<{ title: string; url?: string }> {
    const fallbackTitle = FeishuDocCommentPolicy.buildFallbackDocTitle(fileType, fileToken);
    const cacheKey = `${creds.domain || 'feishu'}:${creds.appId}:${fileType}:${fileToken}`;
    const cached = this.docMetaCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) return { title: cached.title, ...(cached.url ? { url: cached.url } : {}) };

    try {
      const token = await client.fetchTenantAccessToken(creds.appId, creds.appSecret, creds.domain);
      const url = `${FeishuProtocol.apiBase(creds.domain)}/open-apis/drive/v1/metas/batch_query`;
      const parsed = await FeishuProtocol.parseFeishuApiResponse(
        await client.getFetch()(url, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ request_docs: [{ doc_token: fileToken, doc_type: fileType }], with_url: true }),
        }),
      );
      if (parsed.ok && Array.isArray(parsed.data?.metas)) {
        const metas = parsed.data.metas as Array<{ doc_token?: unknown; title?: unknown; url?: unknown }>;
        const match = metas.find((m) => m?.doc_token === fileToken) ?? metas[0];
        const title = typeof match?.title === 'string' && match.title.trim() ? match.title.trim() : fallbackTitle;
        const docUrl = typeof match?.url === 'string' && match.url.trim() ? match.url.trim() : undefined;
        this.setBoundedTtl(
          this.docMetaCache, cacheKey, { title, url: docUrl, expiresAt: Date.now() + DOC_META_TTL_MS },
          MAX_DOC_META_ENTRIES, (v, now) => v.expiresAt <= now,
        );
        return { title, ...(docUrl ? { url: docUrl } : {}) };
      }
    } catch {
      // Best-effort metadata lookup: degrade silently to fallback title
    }
    return { title: fallbackTitle };
  }

  private async resolveReplyUserNames(
    client: FeishuApiClient,
    creds: FeishuCredentials,
    botOpenId: string | null,
    triggerUserId: string | undefined,
    triggerReply: FeishuDocCommentReplyRecord,
    priorReplies: readonly FeishuDocCommentReplyRecord[],
  ): Promise<Map<string, string>> {
    const names = new Map<string, string>();
    if (!this.contextService) return names;
    const ids = new Set<string>();
    const collect = (uid: string | undefined) => {
      const trimmed = uid?.trim();
      if (trimmed && trimmed !== botOpenId) ids.add(trimmed);
    };
    collect(triggerUserId);
    for (const m of FeishuDocCommentPolicy.collectReplyMentionIds(triggerReply)) collect(m);
    for (const r of priorReplies) {
      collect(r.user_id);
      for (const m of FeishuDocCommentPolicy.collectReplyMentionIds(r)) collect(m);
    }
    await Promise.all([...ids].map(async (uid) => {
      const name = await this.contextService!.resolveUserName(client, creds, uid);
      if (name) names.set(uid, name);
    }));
    return names;
  }
}
