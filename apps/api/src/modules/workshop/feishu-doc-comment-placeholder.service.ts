import { Injectable, Logger } from '@nestjs/common';
import type { FeishuApiClient, FeishuCredentials } from './feishu-context.service.js';
import {
  FeishuDocCommentPolicy,
  type FeishuDocCommentChatTarget,
  type FeishuDocCommentElement,
} from './feishu-doc-comment.policy.js';
import { FeishuProtocol } from './feishu-protocol.policy.js';
import type { ImBridgePermissionWarning, OutboundAttachmentPayload } from './im-bridge-adapter.interface.js';

export const DOC_COMMENT_WORKING_PLACEHOLDER_TEXT = '👀 收到，处理中…';
const DOC_COMMENT_FAILED_FALLBACK_TEXT = '⚠️ 本次处理未完成，请重试';
const DOC_COMMENT_COMPLETED_FALLBACK_TEXT = '✅ 已处理';

const PLACEHOLDER_TIMEOUT_MS = 5_000;
const PLACEHOLDER_DENIED_TTL_MS = 15 * 60 * 1000;
const PERMISSION_WARNING_TTL_MS = 30 * 60 * 1000;
const WARN_THROTTLE_MS = 10 * 60 * 1000;
const ENTRY_TTL_MS = 60 * 60 * 1000;
const SETTLED_TRIGGER_TTL_MS = 5 * 60 * 1000;
const MAX_TRACKED_ENTRIES = 2_000;

interface ActivePlaceholderEntry {
  replyId: string | null;
  creating: Promise<string | null> | null;
  boundTriggers: Set<string>;
  updatedAt: number;
}

export interface DocCommentReplyUpdateResult {
  ok: boolean;
  httpStatus: number;
  code?: number;
  msg?: string;
  permissionDenied?: boolean;
}

export interface DocCommentOutboundHooks {
  onReplyCreated: (replyId: string) => void;
  onBotComment?: () => void;
}

@Injectable()
export class FeishuDocCommentPlaceholderService {
  private readonly logger = new Logger(FeishuDocCommentPlaceholderService.name);
  private readonly activeByComment = new Map<string, ActivePlaceholderEntry>();
  private readonly settledTriggers = new Map<string, number>();
  private readonly deniedUntilByApp = new Map<string, number>();
  private readonly permissionWarnings = new Map<string, Map<string, ImBridgePermissionWarning>>();
  private readonly lastWarnAt = new Map<string, number>();

  private warnThrottled(key: string, message: string): void {
    const now = Date.now();
    if (now - (this.lastWarnAt.get(key) ?? 0) >= WARN_THROTTLE_MS) {
      this.lastWarnAt.set(key, now);
      this.logger.warn(message);
    }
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

  private pruneState(now = Date.now()): void {
    const entryCutoff = now - ENTRY_TTL_MS;
    for (const [key, entry] of this.activeByComment) {
      if (!entry.creating && entry.updatedAt < entryCutoff) this.activeByComment.delete(key);
    }
    if (this.activeByComment.size >= MAX_TRACKED_ENTRIES) {
      for (const [key, entry] of this.activeByComment) {
        if (this.activeByComment.size < MAX_TRACKED_ENTRIES) break;
        if (!entry.creating) this.activeByComment.delete(key);
      }
    }
    for (const [key, exp] of this.settledTriggers) if (exp <= now) this.settledTriggers.delete(key);
    while (this.settledTriggers.size > MAX_TRACKED_ENTRIES) {
      const oldest = this.settledTriggers.keys().next().value;
      if (!oldest) break;
      this.settledTriggers.delete(oldest);
    }
  }

  private commentKey(installationId: string, chatTarget: FeishuDocCommentChatTarget, commentId: string): string {
    return `${installationId}:${chatTarget.fileType}:${chatTarget.fileToken}:${commentId}`;
  }

  private markTriggerSettled(installationId: string, triggerMessageId: string | undefined): void {
    const trimmed = triggerMessageId?.trim();
    if (!trimmed) return;
    const key = `${installationId}:${trimmed}`;
    this.settledTriggers.delete(key);
    this.settledTriggers.set(key, Date.now() + SETTLED_TRIGGER_TTL_MS);
  }

  private isTriggerSettled(installationId: string, triggerMessageId: string): boolean {
    const key = `${installationId}:${triggerMessageId}`;
    const exp = this.settledTriggers.get(key);
    if (exp === undefined) return false;
    if (exp <= Date.now()) { this.settledTriggers.delete(key); return false; }
    return true;
  }

  private buildReplyUrl(
    creds: FeishuCredentials,
    chatTarget: FeishuDocCommentChatTarget,
    commentId: string,
    replyId?: string,
    includeUserIdType = true,
  ): string {
    const qs = new URLSearchParams({ file_type: chatTarget.fileType, ...(includeUserIdType ? { user_id_type: 'open_id' } : {}) });
    const suffix = replyId ? `/${encodeURIComponent(replyId)}` : '';
    return `${FeishuProtocol.apiBase(creds.domain)}/open-apis/drive/v1/files/${encodeURIComponent(chatTarget.fileToken)}/comments/${encodeURIComponent(commentId)}/replies${suffix}?${qs.toString()}`;
  }

  async createOrAttach(
    client: FeishuApiClient,
    creds: FeishuCredentials,
    installationId: string,
    params: { chatTarget: FeishuDocCommentChatTarget; commentId: string; triggerMessageId: string },
    hooks: DocCommentOutboundHooks,
  ): Promise<boolean> {
    this.pruneState();
    if (this.isTriggerSettled(installationId, params.triggerMessageId)) return false;
    const appKey = `${creds.domain || 'feishu'}:${creds.appId}`;
    if ((this.deniedUntilByApp.get(appKey) ?? 0) > Date.now()) return false;

    const key = this.commentKey(installationId, params.chatTarget, params.commentId);
    const existing = this.activeByComment.get(key);
    if (existing) {
      existing.boundTriggers.add(params.triggerMessageId);
      existing.updatedAt = Date.now();
      if (existing.creating) await existing.creating.catch(() => null);
      return Boolean(existing.replyId);
    }

    const entry: ActivePlaceholderEntry = {
      replyId: null, creating: null, boundTriggers: new Set([params.triggerMessageId]), updatedAt: Date.now(),
    };
    this.activeByComment.set(key, entry);

    const creating = (async (): Promise<string | null> => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), PLACEHOLDER_TIMEOUT_MS);
      try {
        const token = await client.fetchTenantAccessToken(creds.appId, creds.appSecret, creds.domain);
        const url = this.buildReplyUrl(creds, params.chatTarget, params.commentId);
        const res = await client.getFetch()(url, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ content: { elements: [{ type: 'text_run', text_run: { text: DOC_COMMENT_WORKING_PLACEHOLDER_TEXT } }] } }),
          signal: controller.signal,
        });
        const parsed = await FeishuProtocol.parseFeishuApiResponse(res);
        if (!parsed.ok) {
          if (FeishuProtocol.isPermissionDenied(parsed.status, parsed.code)) {
            this.deniedUntilByApp.set(appKey, Date.now() + PLACEHOLDER_DENIED_TTL_MS);
            const detail = `Missing Feishu scope docs:document.comment:create (HTTP ${parsed.status}, code=${parsed.code ?? 'unknown'}) — enable Drive comment reply scope`;
            this.recordPermissionWarning(installationId, { scope: 'docs:document.comment:create', code: parsed.code, status: parsed.status, message: detail });
            this.warnThrottled(`doc-ph-create-perm:${appKey}`, detail);
          } else {
            this.warnThrottled(`doc-ph-create:${appKey}`, `Feishu doc comment placeholder create degraded (HTTP ${parsed.status}, code=${parsed.code ?? 'unknown'}): ${parsed.msg || 'failed'}`);
          }
          return null;
        }
        const replyId = typeof parsed.data?.reply_id === 'string' ? parsed.data.reply_id.trim() : '';
        if (!replyId || !FeishuDocCommentPolicy.isValidSafeId(replyId)) return null;
        hooks.onReplyCreated(replyId);
        entry.replyId = replyId;
        entry.updatedAt = Date.now();
        return replyId;
      } catch (err) {
        this.warnThrottled(`doc-ph-create:${appKey}`, `Feishu doc comment placeholder create error: ${err instanceof Error ? err.message : String(err)}`);
        return null;
      } finally {
        clearTimeout(timer);
        entry.creating = null;
        if (!entry.replyId && this.activeByComment.get(key) === entry) this.activeByComment.delete(key);
      }
    })();

    entry.creating = creating;
    return Boolean(await creating);
  }

  async claimForReply(
    installationId: string,
    params: { chatTarget: FeishuDocCommentChatTarget; commentId: string; triggerMessageId?: string },
  ): Promise<string | null> {
    this.pruneState();
    this.markTriggerSettled(installationId, params.triggerMessageId);
    const key = this.commentKey(installationId, params.chatTarget, params.commentId);
    const entry = this.activeByComment.get(key);
    if (!entry) return null;
    if (entry.creating) await entry.creating.catch(() => null);
    if (this.activeByComment.get(key) !== entry) return null;
    this.activeByComment.delete(key);
    for (const tid of entry.boundTriggers) this.markTriggerSettled(installationId, tid);
    return entry.replyId;
  }

  async clearIfUnclaimed(
    client: FeishuApiClient,
    creds: FeishuCredentials,
    installationId: string,
    params: { chatTarget: FeishuDocCommentChatTarget; commentId: string; triggerMessageId: string; status: string },
  ): Promise<boolean> {
    this.pruneState();
    this.markTriggerSettled(installationId, params.triggerMessageId);
    const key = this.commentKey(installationId, params.chatTarget, params.commentId);
    const entry = this.activeByComment.get(key);
    if (!entry) return false;
    if (entry.creating) await entry.creating.catch(() => null);
    if (this.activeByComment.get(key) !== entry) return false;

    entry.boundTriggers.delete(params.triggerMessageId);
    if (entry.boundTriggers.size > 0) return false;
    this.activeByComment.delete(key);
    if (!entry.replyId) return false;

    const deleted = await this.deleteReply(client, creds, installationId, {
      chatTarget: params.chatTarget, commentId: params.commentId, replyId: entry.replyId,
    });
    if (deleted.ok) return true;
    if (deleted.permissionDenied && params.status !== 'disconnected') {
      const text = params.status === 'completed' ? DOC_COMMENT_COMPLETED_FALLBACK_TEXT : DOC_COMMENT_FAILED_FALLBACK_TEXT;
      const updated = await this.updateReply(client, creds, installationId, {
        chatTarget: params.chatTarget, commentId: params.commentId, replyId: entry.replyId,
        elements: [{ type: 'text_run', text_run: { text } }], hasDocsLink: false,
      });
      return updated.ok;
    }
    return false;
  }

  async sendCommentReply(
    client: FeishuApiClient,
    creds: FeishuCredentials,
    installationId: string,
    params: {
      chatTarget: FeishuDocCommentChatTarget; commentId: string; content: string;
      attachments?: OutboundAttachmentPayload[]; triggerMessageId?: string; preservePlaceholder?: boolean;
    },
    hooks: DocCommentOutboundHooks,
  ): Promise<{ httpStatus: number; externalMessageId?: string }> {
    const chunks = FeishuDocCommentPolicy.chunkReplyText(
      FeishuDocCommentPolicy.formatOutboundText(params.content, params.attachments),
    );
    if (chunks.length === 0) throw new Error('Empty Feishu doc comment reply content');

    const placeholderReplyId = params.preservePlaceholder
      ? null
      : await this.claimForReply(installationId, {
          chatTarget: params.chatTarget, commentId: params.commentId, triggerMessageId: params.triggerMessageId,
        });

    const token = await client.fetchTenantAccessToken(creds.appId, creds.appSecret, creds.domain);
    const postUrl = this.buildReplyUrl(creds, params.chatTarget, params.commentId);
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    const postElements = async (elements: FeishuDocCommentElement[]) => {
      const res = await client.getFetch()(postUrl, { method: 'POST', headers, body: JSON.stringify({ content: { elements } }) });
      return FeishuProtocol.parseFeishuApiResponse(res);
    };

    let httpStatus = 200;
    let firstExternalMessageId: string | undefined;
    let stalePlaceholderToDelete: string | null = null;

    const cleanupStalePlaceholder = async () => {
      if (!stalePlaceholderToDelete) return;
      const orphanId = stalePlaceholderToDelete;
      stalePlaceholderToDelete = null;
      await this.deleteReply(client, creds, installationId, {
        chatTarget: params.chatTarget, commentId: params.commentId, replyId: orphanId,
      }).catch(() => {});
    };

    for (let i = 0; i < chunks.length; i += 1) {
      const built = FeishuDocCommentPolicy.buildReplyElements(chunks[i]!);
      if (i === 0 && placeholderReplyId) {
        const updated = await this.updateReply(client, creds, installationId, {
          chatTarget: params.chatTarget, commentId: params.commentId, replyId: placeholderReplyId,
          elements: built.elements, hasDocsLink: built.hasDocsLink,
        });
        if (updated.ok) {
          httpStatus = updated.httpStatus;
          hooks.onReplyCreated(placeholderReplyId);
          firstExternalMessageId = FeishuDocCommentPolicy.encodeMessageId(params.commentId, placeholderReplyId);
          continue;
        }
        if (updated.httpStatus !== 404) stalePlaceholderToDelete = placeholderReplyId;
      }

      let parsed = await postElements(built.elements);
      if (!parsed.ok && built.hasDocsLink && parsed.status >= 400 && parsed.status < 500 && !FeishuProtocol.isPermissionDenied(parsed.status, parsed.code)) {
        parsed = await postElements(FeishuDocCommentPolicy.flattenElementsToTextRun(built.elements));
      }
      if (!parsed.ok) {
        await cleanupStalePlaceholder();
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
        hooks.onReplyCreated(replyId);
        if (!firstExternalMessageId) firstExternalMessageId = FeishuDocCommentPolicy.encodeMessageId(params.commentId, replyId);
      } else {
        hooks.onBotComment?.();
      }
      await cleanupStalePlaceholder();
    }

    return { httpStatus, ...(firstExternalMessageId ? { externalMessageId: firstExternalMessageId } : {}) };
  }

  async updateReply(
    client: FeishuApiClient,
    creds: FeishuCredentials,
    installationId: string,
    params: { chatTarget: FeishuDocCommentChatTarget; commentId: string; replyId: string; elements: FeishuDocCommentElement[]; hasDocsLink: boolean },
  ): Promise<DocCommentReplyUpdateResult> {
    const appKey = `${creds.domain || 'feishu'}:${creds.appId}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), PLACEHOLDER_TIMEOUT_MS);
    try {
      const token = await client.fetchTenantAccessToken(creds.appId, creds.appSecret, creds.domain);
      const url = this.buildReplyUrl(creds, params.chatTarget, params.commentId, params.replyId);
      const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json; charset=utf-8' };
      const sendPut = async (elements: FeishuDocCommentElement[]) => {
        const res = await client.getFetch()(url, { method: 'PUT', headers, body: JSON.stringify({ content: { elements } }), signal: controller.signal });
        return FeishuProtocol.parseFeishuApiResponse(res);
      };
      let parsed = await sendPut(params.elements);
      if (!parsed.ok && params.hasDocsLink && parsed.status >= 400 && parsed.status < 500 && !FeishuProtocol.isPermissionDenied(parsed.status, parsed.code)) {
        parsed = await sendPut(FeishuDocCommentPolicy.flattenElementsToTextRun(params.elements));
      }
      if (!parsed.ok) {
        if (FeishuProtocol.isPermissionDenied(parsed.status, parsed.code)) {
          this.deniedUntilByApp.set(appKey, Date.now() + PLACEHOLDER_DENIED_TTL_MS);
          const detail = `Missing Feishu scope docs:document.comment:update (HTTP ${parsed.status}, code=${parsed.code ?? 'unknown'}) — enable Drive comment update scope for in-place placeholder updates`;
          this.recordPermissionWarning(installationId, { scope: 'docs:document.comment:update', code: parsed.code, status: parsed.status, message: detail });
          this.warnThrottled(`doc-ph-update-perm:${appKey}`, detail);
          return { ok: false, httpStatus: parsed.status, code: parsed.code, msg: parsed.msg, permissionDenied: true };
        }
        this.warnThrottled(`doc-ph-update:${appKey}`, `Feishu doc comment reply update degraded (HTTP ${parsed.status}, code=${parsed.code ?? 'unknown'}): ${parsed.msg || 'failed'}`);
        return { ok: false, httpStatus: parsed.status, code: parsed.code, msg: parsed.msg };
      }
      return { ok: true, httpStatus: parsed.status };
    } catch (err) {
      this.warnThrottled(`doc-ph-update:${appKey}`, `Feishu doc comment reply update error: ${err instanceof Error ? err.message : String(err)}`);
      return { ok: false, httpStatus: 0 };
    } finally {
      clearTimeout(timer);
    }
  }

  async deleteReply(
    client: FeishuApiClient,
    creds: FeishuCredentials,
    installationId: string,
    params: { chatTarget: FeishuDocCommentChatTarget; commentId: string; replyId: string },
  ): Promise<{ ok: boolean; permissionDenied?: boolean }> {
    const appKey = `${creds.domain || 'feishu'}:${creds.appId}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), PLACEHOLDER_TIMEOUT_MS);
    try {
      const token = await client.fetchTenantAccessToken(creds.appId, creds.appSecret, creds.domain);
      const url = this.buildReplyUrl(creds, params.chatTarget, params.commentId, params.replyId, false);
      const res = await client.getFetch()(url, { method: 'DELETE', headers: { Authorization: `Bearer ${token}` }, signal: controller.signal });
      const parsed = await FeishuProtocol.parseFeishuApiResponse(res);
      if (!parsed.ok) {
        if (FeishuProtocol.isPermissionDenied(parsed.status, parsed.code)) {
          const detail = `Missing Feishu scope docs:document.comment:delete (HTTP ${parsed.status}, code=${parsed.code ?? 'unknown'}) — enable Drive comment delete scope to clean up cancelled placeholders`;
          this.recordPermissionWarning(installationId, { scope: 'docs:document.comment:delete', code: parsed.code, status: parsed.status, message: detail });
          this.warnThrottled(`doc-ph-del-perm:${appKey}`, detail);
          return { ok: false, permissionDenied: true };
        }
        return { ok: false };
      }
      return { ok: true };
    } catch (err) {
      this.warnThrottled(`doc-ph-del:${appKey}`, `Feishu doc comment placeholder delete error: ${err instanceof Error ? err.message : String(err)}`);
      return { ok: false };
    } finally {
      clearTimeout(timer);
    }
  }
}
