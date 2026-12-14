import { Injectable, Logger } from '@nestjs/common';
import type { BridgeReplyTarget } from './bridge-chat-policy.policy.js';
import { FeishuMediaOutboundPolicy, type FeishuOutboundMediaKind } from './feishu-media-outbound.policy.js';
import { FeishuProtocol, type FeishuMediaRef } from './feishu-protocol.policy.js';
import type { InboundAttachmentPayload, OutboundAttachmentPayload } from './im-bridge-adapter.interface.js';

export interface FeishuApiClient {
  fetchTenantAccessToken(appId: string, appSecret: string, domain?: string, options?: { bypassCache?: boolean }): Promise<string>;
  getFetch(): typeof fetch;
}

export interface FeishuCredentials { appId: string; appSecret: string; domain?: string; }
export interface FeishuMediaBudget { count: number; totalBytes: number; }

const WARN_THROTTLE_MS = 10 * 60 * 1000;
const MEDIA_TIMEOUT_MS = 8_000;
const UPLOAD_TIMEOUT_MS = 45_000;
export const MAX_FEISHU_MEDIA_COUNT = 6;
export const MAX_FEISHU_OUTBOUND_MEDIA_COUNT = 20;
const MAX_SINGLE_MEDIA_BYTES = 10 * 1024 * 1024;
export const MAX_FEISHU_OUTBOUND_FILE_BYTES = 30 * 1024 * 1024;
export const MAX_FEISHU_TOTAL_MEDIA_BYTES = 32 * 1024 * 1024;

@Injectable()
export class FeishuMediaService {
  private readonly logger = new Logger(FeishuMediaService.name);
  private readonly lastWarnAt = new Map<string, number>();
  private readonly fallbackCoverKeys = new Map<string, string>();

  private warnThrottled(key: string, message: string): void {
    const now = Date.now();
    const prev = this.lastWarnAt.get(key) ?? 0;
    if (now - prev >= WARN_THROTTLE_MS) {
      this.lastWarnAt.set(key, now);
      this.logger.warn(message);
    }
  }

  fallbackPlaceholder(mediaRefs: FeishuMediaRef[]): string {
    if (mediaRefs.some((m) => m.kind === 'image')) return '[飞书图片]';
    if (mediaRefs.some((m) => m.kind === 'file')) return '[飞书文件]';
    return '';
  }

  async downloadRefsForMessage(
    client: FeishuApiClient, creds: FeishuCredentials, messageId: string, refs: FeishuMediaRef[], budget: FeishuMediaBudget,
  ): Promise<InboundAttachmentPayload[]> {
    const out: InboundAttachmentPayload[] = [];
    for (const ref of refs) {
      if (budget.count >= MAX_FEISHU_MEDIA_COUNT || budget.totalBytes >= MAX_FEISHU_TOTAL_MEDIA_BYTES) break;
      const downloaded = await this.downloadSingleResource(client, creds, messageId, ref, budget);
      if (downloaded) out.push(downloaded);
    }
    return out;
  }

  async downloadHistoryAttachments(
    client: FeishuApiClient,
    creds: FeishuCredentials,
    candidates: Array<{ externalMessageId: string; isQuotedParent?: boolean; mediaRefs: FeishuMediaRef[] }>,
    budget: FeishuMediaBudget,
  ): Promise<Map<string, InboundAttachmentPayload[]>> {
    const map = new Map<string, InboundAttachmentPayload[]>();
    const quoted = candidates.filter((c) => c.isQuotedParent && c.mediaRefs.length > 0);
    const recent = [...candidates].filter((c) => !c.isQuotedParent && c.mediaRefs.length > 0).reverse();
    for (const candidate of [...quoted, ...recent]) {
      if (budget.count >= MAX_FEISHU_MEDIA_COUNT || budget.totalBytes >= MAX_FEISHU_TOTAL_MEDIA_BYTES) break;
      const downloaded = await this.downloadRefsForMessage(client, creds, candidate.externalMessageId, candidate.mediaRefs, budget);
      if (downloaded.length > 0) map.set(candidate.externalMessageId, downloaded);
    }
    return map;
  }

  async downloadSingleResource(
    client: FeishuApiClient,
    creds: FeishuCredentials,
    messageId: string,
    ref: FeishuMediaRef,
    budget: FeishuMediaBudget,
  ): Promise<InboundAttachmentPayload | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), MEDIA_TIMEOUT_MS);
    try {
      const token = await client.fetchTenantAccessToken(creds.appId, creds.appSecret, creds.domain);
      const url = `${FeishuProtocol.apiBase(creds.domain)}/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(ref.key)}?type=${ref.kind}`;
      const res = await client.getFetch()(url, {
        headers: { Authorization: `Bearer ${token}` },
        signal: controller.signal,
      });
      if (!res.ok) {
        this.warnThrottled(
          `media:${creds.appId}`,
          `Feishu media download failed (HTTP ${res.status}) for ${ref.kind}:${ref.key}`,
        );
        return null;
      }

      const contentLength = Number(res.headers.get('content-length') ?? '0');
      if (
        contentLength > MAX_SINGLE_MEDIA_BYTES ||
        budget.totalBytes + contentLength > MAX_FEISHU_TOTAL_MEDIA_BYTES
      ) {
        return null;
      }

      const buffer = Buffer.from(await res.arrayBuffer());
      if (
        buffer.length === 0 ||
        buffer.length > MAX_SINGLE_MEDIA_BYTES ||
        budget.totalBytes + buffer.length > MAX_FEISHU_TOTAL_MEDIA_BYTES
      ) {
        return null;
      }

      const headerMime = (res.headers.get('content-type') || '').split(';')[0]?.trim().toLowerCase();
      const magic = FeishuMediaOutboundPolicy.detectMagicMime(buffer);
      const mimeType =
        magic?.mime ||
        (headerMime && headerMime !== 'application/octet-stream' ? headerMime : undefined) ||
        (ref.kind === 'image' ? 'image/png' : 'application/octet-stream');
      const ext = magic?.ext || FeishuMediaOutboundPolicy.extFromMime(mimeType) || (ref.kind === 'image' ? '.png' : '');
      const rawName =
        ref.fileName ||
        FeishuMediaOutboundPolicy.extractDispositionFilename(res.headers.get('content-disposition')) ||
        `${ref.kind === 'image' ? 'feishu-image' : 'feishu-file'}-${ref.key.slice(-8)}${ext}`;
      const name = ext && !rawName.includes('.') ? `${rawName}${ext}` : rawName;

      budget.count += 1;
      budget.totalBytes += buffer.length;
      return { name, mimeType, buffer };
    } catch (err) {
      this.warnThrottled(
        `media:${creds.appId}`,
        `Feishu media download error for ${ref.kind}:${ref.key}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async uploadOutboundImage(
    client: FeishuApiClient,
    creds: FeishuCredentials,
    attachment: OutboundAttachmentPayload,
  ): Promise<string | null> {
    if (!attachment.buffer.length || attachment.buffer.length > MAX_SINGLE_MEDIA_BYTES) return null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), UPLOAD_TIMEOUT_MS);
    try {
      const token = await client.fetchTenantAccessToken(creds.appId, creds.appSecret, creds.domain);
      const form = new FormData();
      form.append('image_type', 'message');
      const blob = new Blob([new Uint8Array(attachment.buffer)], {
        type: attachment.mimeType || 'image/png',
      });
      form.append('image', blob, attachment.name || 'image.png');
      const res = await client.getFetch()(`${FeishuProtocol.apiBase(creds.domain)}/open-apis/im/v1/images`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: form,
        signal: controller.signal,
      });
      const parsed = await FeishuProtocol.parseFeishuApiResponse(res);
      const imageKey = typeof parsed.data?.image_key === 'string' ? parsed.data.image_key.trim() : '';
      if (!parsed.ok || !imageKey) {
        this.warnThrottled(
          `upload-img:${creds.appId}`,
          `Feishu image upload failed (HTTP ${parsed.status}, code=${parsed.code ?? 'unknown'}): ${parsed.msg || 'missing image_key'}`,
        );
        return null;
      }
      return imageKey;
    } catch (err) {
      this.warnThrottled(
        `upload-img:${creds.appId}`,
        `Feishu image upload error for ${attachment.name}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async uploadOutboundFile(
    client: FeishuApiClient,
    creds: FeishuCredentials,
    attachment: OutboundAttachmentPayload,
    options?: { forceStream?: boolean; durationMs?: number },
  ): Promise<string | null> {
    if (!attachment.buffer.length || attachment.buffer.length > MAX_FEISHU_OUTBOUND_FILE_BYTES) {
      return null;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), UPLOAD_TIMEOUT_MS);
    try {
      const token = await client.fetchTenantAccessToken(creds.appId, creds.appSecret, creds.domain);
      const fileType = FeishuMediaOutboundPolicy.resolveUploadFileType(
        attachment.name,
        attachment.mimeType,
        Boolean(options?.forceStream),
      );
      const form = new FormData();
      form.append('file_type', fileType);
      form.append('file_name', attachment.name || 'attachment');
      if ((fileType === 'mp4' || fileType === 'opus') && options?.durationMs && options.durationMs > 0) {
        const clampedMs = fileType === 'opus' ? Math.max(1000, Math.round(options.durationMs)) : Math.round(options.durationMs);
        form.append('duration', String(clampedMs));
      }
      const blob = new Blob([new Uint8Array(attachment.buffer)], {
        type: attachment.mimeType || 'application/octet-stream',
      });
      form.append('file', blob, attachment.name || 'attachment');
      const res = await client.getFetch()(`${FeishuProtocol.apiBase(creds.domain)}/open-apis/im/v1/files`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: form,
        signal: controller.signal,
      });
      const parsed = await FeishuProtocol.parseFeishuApiResponse(res);
      const fileKey = typeof parsed.data?.file_key === 'string' ? parsed.data.file_key.trim() : '';
      if (!parsed.ok || !fileKey) {
        this.warnThrottled(
          `upload-file:${creds.appId}`,
          `Feishu file upload failed (HTTP ${parsed.status}, code=${parsed.code ?? 'unknown'}, type=${fileType}): ${parsed.msg || 'missing file_key'}`,
        );
        return null;
      }
      return fileKey;
    } catch (err) {
      this.warnThrottled(
        `upload-file:${creds.appId}`,
        `Feishu file upload error for ${attachment.name}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async sendOutboundAttachments(
    client: FeishuApiClient,
    creds: FeishuCredentials,
    params: {
      chatId: string;
      replyToMessageId?: string;
      attachments: OutboundAttachmentPayload[];
      replyInThread?: boolean;
      uuid?: string;
      replyTarget?: BridgeReplyTarget;
    },
  ): Promise<{ sentCount: number; failedCount: number; externalMessageId?: string }> {
    let sentCount = 0;
    let failedCount = 0;
    let firstExternalMessageId: string | undefined;
    const base = FeishuProtocol.apiBase(creds.domain);
    const cleanReplyId = params.replyToMessageId?.trim() || undefined;
    const replyUrl = cleanReplyId
      ? `${base}/open-apis/im/v1/messages/${encodeURIComponent(cleanReplyId)}/reply`
      : undefined;
    const chatUrl = `${base}/open-apis/im/v1/messages?receive_id_type=chat_id`;
    const capped = params.attachments.slice(0, MAX_FEISHU_OUTBOUND_MEDIA_COUNT);
    const baseUuid = params.uuid?.trim() || undefined;
    const replyInThread = Boolean(cleanReplyId && params.replyInThread);

    for (let idx = 0; idx < capped.length; idx += 1) {
      const att = capped[idx]!;
      const kind = FeishuMediaOutboundPolicy.classifyAttachment(att.name, att.mimeType);
      const attUuid = baseUuid ? `${baseUuid.slice(0, 44)}:m${idx}` : undefined;
      const delivered = await this.sendSingleOutboundAttachment({
        client, creds, attachment: att, kind, replyUrl, chatUrl, chatId: params.chatId,
        replyInThread, replyTarget: params.replyTarget, primaryUuid: attUuid,
        fallbackUuid: baseUuid ? `${baseUuid.slice(0, 43)}:mf${idx}` : undefined,
      });
      if (delivered.ok) {
        sentCount += 1;
        if (!firstExternalMessageId && delivered.externalMessageId) {
          firstExternalMessageId = delivered.externalMessageId;
        }
      } else {
        failedCount += 1;
      }
    }
    return {
      sentCount,
      failedCount,
      ...(firstExternalMessageId ? { externalMessageId: firstExternalMessageId } : {}),
    };
  }

  private async sendSingleOutboundAttachment(params: {
    client: FeishuApiClient;
    creds: FeishuCredentials;
    attachment: OutboundAttachmentPayload;
    kind: FeishuOutboundMediaKind;
    replyUrl?: string;
    chatUrl: string;
    chatId: string;
    replyInThread: boolean;
    replyTarget?: BridgeReplyTarget;
    primaryUuid?: string;
    fallbackUuid?: string;
  }): Promise<{ ok: boolean; externalMessageId?: string }> {
    const { client, creds, attachment, kind, replyUrl, chatUrl, chatId, replyInThread, replyTarget, primaryUuid, fallbackUuid } = params;
    if (kind === 'image') {
      const key = await this.uploadOutboundImage(client, creds, attachment);
      if (!key) return { ok: false };
      return this.deliverMediaMessage(
        client, creds, replyUrl, chatUrl, chatId, 'image',
        FeishuMediaOutboundPolicy.buildMessageContent({ kind: 'image', key }),
        replyInThread, replyTarget, primaryUuid,
      );
    }

    const durationMs = kind === 'media' || kind === 'audio'
      ? FeishuMediaOutboundPolicy.resolveDurationMs(attachment)
      : undefined;
    const key = await this.uploadOutboundFile(client, creds, attachment, { durationMs });
    if (key) {
      let coverImageKey: string | null = null;
      let usedFallbackCover = false;
      const coverCacheKey = `${creds.domain || 'feishu'}:${creds.appId}`;
      if (kind === 'media') {
        const coverBuf = await FeishuMediaOutboundPolicy.extractVideoCoverJpeg(attachment.buffer);
        if (coverBuf) {
          coverImageKey = await this.uploadOutboundImage(client, creds, {
            name: `${attachment.name.replace(/\.[^.]+$/, '') || 'video'}-cover.jpg`,
            mimeType: 'image/jpeg',
            buffer: coverBuf,
          });
        }
        if (!coverImageKey) {
          const cached = this.fallbackCoverKeys.get(coverCacheKey);
          coverImageKey = cached ?? await this.uploadOutboundImage(client, creds, {
            name: 'video-cover.png',
            mimeType: 'image/png',
            buffer: FeishuMediaOutboundPolicy.getDefaultVideoCoverPng(),
          });
          if (coverImageKey) {
            this.fallbackCoverKeys.set(coverCacheKey, coverImageKey);
            usedFallbackCover = true;
          }
        }
      }
      const delivered = await this.deliverMediaMessage(
        client, creds, replyUrl, chatUrl, chatId, kind,
        FeishuMediaOutboundPolicy.buildMessageContent({ kind, key, coverImageKey }),
        replyInThread, replyTarget, primaryUuid,
      );
      if (delivered.ok || kind === 'file') return delivered;
      if (usedFallbackCover) this.fallbackCoverKeys.delete(coverCacheKey);
    }

    if (kind === 'media' || kind === 'audio') {
      const streamKey = await this.uploadOutboundFile(client, creds, attachment, { forceStream: true });
      if (!streamKey) return { ok: false };
      return this.deliverMediaMessage(
        client, creds, replyUrl, chatUrl, chatId, 'file',
        FeishuMediaOutboundPolicy.buildMessageContent({ kind: 'file', key: streamKey }),
        replyInThread, replyTarget, fallbackUuid,
      );
    }
    return { ok: false };
  }

  private async deliverMediaMessage(
    client: FeishuApiClient, creds: FeishuCredentials, replyUrl: string | undefined, chatUrl: string,
    chatId: string, msgType: FeishuOutboundMediaKind, content: string,
    replyInThread: boolean, replyTarget?: BridgeReplyTarget, uuid?: string,
  ): Promise<{ ok: boolean; externalMessageId?: string }> {
    try {
      const token = await client.fetchTenantAccessToken(creds.appId, creds.appSecret, creds.domain);
      const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
      const uuidField = uuid ? { uuid } : {};
      const chatAttempt = { url: chatUrl, body: { receive_id: chatId, msg_type: msgType, content, ...uuidField } };
      const attempts: Array<{ url: string; body: Record<string, unknown> }> = !replyUrl
        ? [chatAttempt]
        : replyInThread
          ? [{ url: replyUrl, body: { msg_type: msgType, content, reply_in_thread: true, ...uuidField } }]
          : replyTarget === 'chat'
            ? [chatAttempt]
            : replyTarget === 'reply_quote'
              ? [{ url: replyUrl, body: { msg_type: msgType, content, ...uuidField } }, chatAttempt]
              : [
                  { url: replyUrl, body: { msg_type: msgType, content, reply_in_thread: true, ...uuidField } },
                  { url: replyUrl, body: { msg_type: msgType, content, ...uuidField } },
                  chatAttempt,
                ];
      let lastFailure = '';
      for (const attempt of attempts) {
        const res = await client.getFetch()(attempt.url, { method: 'POST', headers, body: JSON.stringify(attempt.body) });
        const parsed = await FeishuProtocol.parseFeishuApiResponse(res);
        if (parsed.ok) {
          const externalMessageId =
            typeof parsed.data?.message_id === 'string' ? parsed.data.message_id.trim() || undefined : undefined;
          return { ok: true, ...(externalMessageId ? { externalMessageId } : {}) };
        }
        lastFailure = `HTTP ${parsed.status}, code=${parsed.code ?? 'unknown'}: ${parsed.msg || 'rejected'}`;
      }
      if (lastFailure) {
        this.warnThrottled(`send-media:${creds.appId}:${msgType}`, `Feishu ${msgType} delivery rejected (${lastFailure})`);
      }
    } catch (err) {
      this.warnThrottled(
        `send-media:${creds.appId}`,
        `Feishu ${msgType} delivery failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return { ok: false };
  }
}
