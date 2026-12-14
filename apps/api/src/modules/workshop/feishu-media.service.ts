import { Injectable, Logger } from '@nestjs/common';
import { FeishuProtocol, type FeishuMediaRef } from './feishu-protocol.policy.js';
import type {
  InboundAttachmentPayload,
  OutboundAttachmentPayload,
} from './im-bridge-adapter.interface.js';

export interface FeishuApiClient {
  fetchTenantAccessToken(
    appId: string,
    appSecret: string,
    domain?: string,
    options?: { bypassCache?: boolean },
  ): Promise<string>;
  getFetch(): typeof fetch;
}

export interface FeishuCredentials {
  appId: string;
  appSecret: string;
  domain?: string;
}

export interface FeishuMediaBudget {
  count: number;
  totalBytes: number;
}

const WARN_THROTTLE_MS = 10 * 60 * 1000;
const MEDIA_TIMEOUT_MS = 8_000;
const UPLOAD_TIMEOUT_MS = 15_000;
export const MAX_FEISHU_MEDIA_COUNT = 6;
const MAX_SINGLE_MEDIA_BYTES = 10 * 1024 * 1024;
export const MAX_FEISHU_OUTBOUND_FILE_BYTES = 20 * 1024 * 1024;
export const MAX_FEISHU_TOTAL_MEDIA_BYTES = 32 * 1024 * 1024;

@Injectable()
export class FeishuMediaService {
  private readonly logger = new Logger(FeishuMediaService.name);
  private readonly lastWarnAt = new Map<string, number>();

  private warnThrottled(key: string, message: string): void {
    const now = Date.now();
    const prev = this.lastWarnAt.get(key) ?? 0;
    if (now - prev >= WARN_THROTTLE_MS) {
      this.lastWarnAt.set(key, now);
      this.logger.warn(message);
    }
  }

  detectMagicMime(buf: Buffer): { mime: string; ext: string } | null {
    if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
      return { mime: 'image/png', ext: '.png' };
    }
    if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
      return { mime: 'image/jpeg', ext: '.jpg' };
    }
    if (buf.length >= 4 && buf.subarray(0, 4).toString('ascii') === 'GIF8') {
      return { mime: 'image/gif', ext: '.gif' };
    }
    if (
      buf.length >= 12 &&
      buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buf.subarray(8, 12).toString('ascii') === 'WEBP'
    ) {
      return { mime: 'image/webp', ext: '.webp' };
    }
    return null;
  }

  extFromMime(mime: string): string {
    const map: Record<string, string> = {
      'image/png': '.png',
      'image/jpeg': '.jpg',
      'image/gif': '.gif',
      'image/webp': '.webp',
      'application/pdf': '.pdf',
      'text/plain': '.txt',
      'application/json': '.json',
    };
    return map[mime.toLowerCase()] ?? '';
  }

  extractDispositionFilename(header: string | null): string | undefined {
    if (!header) return undefined;
    const utf8Match = /filename\*=UTF-8''([^;\s]+)/i.exec(header);
    if (utf8Match?.[1]) {
      try {
        return decodeURIComponent(utf8Match[1]).trim() || undefined;
      } catch {
        // fall through
      }
    }
    const plainMatch = /filename="?([^";\r\n]+)"?/i.exec(header);
    return plainMatch?.[1]?.trim() || undefined;
  }

  fallbackPlaceholder(mediaRefs: FeishuMediaRef[]): string {
    if (mediaRefs.some((m) => m.kind === 'image')) return '[飞书图片]';
    if (mediaRefs.some((m) => m.kind === 'file')) return '[飞书文件]';
    return '';
  }

  async downloadRefsForMessage(
    client: FeishuApiClient,
    creds: FeishuCredentials,
    messageId: string,
    refs: FeishuMediaRef[],
    budget: FeishuMediaBudget,
  ): Promise<InboundAttachmentPayload[]> {
    const out: InboundAttachmentPayload[] = [];
    for (const ref of refs) {
      if (
        budget.count >= MAX_FEISHU_MEDIA_COUNT ||
        budget.totalBytes >= MAX_FEISHU_TOTAL_MEDIA_BYTES
      ) {
        break;
      }
      const downloaded = await this.downloadSingleResource(client, creds, messageId, ref, budget);
      if (downloaded) out.push(downloaded);
    }
    return out;
  }

  async downloadHistoryAttachments(
    client: FeishuApiClient,
    creds: FeishuCredentials,
    candidates: Array<{
      externalMessageId: string;
      isQuotedParent?: boolean;
      mediaRefs: FeishuMediaRef[];
    }>,
    budget: FeishuMediaBudget,
  ): Promise<Map<string, InboundAttachmentPayload[]>> {
    const map = new Map<string, InboundAttachmentPayload[]>();
    const quoted = candidates.filter((c) => c.isQuotedParent && c.mediaRefs.length > 0);
    const recent = [...candidates]
      .filter((c) => !c.isQuotedParent && c.mediaRefs.length > 0)
      .reverse();

    for (const candidate of [...quoted, ...recent]) {
      if (
        budget.count >= MAX_FEISHU_MEDIA_COUNT ||
        budget.totalBytes >= MAX_FEISHU_TOTAL_MEDIA_BYTES
      ) {
        break;
      }
      const downloaded = await this.downloadRefsForMessage(
        client,
        creds,
        candidate.externalMessageId,
        candidate.mediaRefs,
        budget,
      );
      if (downloaded.length > 0) {
        map.set(candidate.externalMessageId, downloaded);
      }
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
      const magic = this.detectMagicMime(buffer);
      const mimeType =
        magic?.mime ||
        (headerMime && headerMime !== 'application/octet-stream' ? headerMime : undefined) ||
        (ref.kind === 'image' ? 'image/png' : 'application/octet-stream');
      const ext = magic?.ext || this.extFromMime(mimeType) || (ref.kind === 'image' ? '.png' : '');
      const rawName =
        ref.fileName ||
        this.extractDispositionFilename(res.headers.get('content-disposition')) ||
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

  private resolveOutboundFileType(name: string, mimeType: string): string {
    const ext = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1).toLowerCase() : '';
    if (ext === 'pdf' || mimeType === 'application/pdf') return 'pdf';
    if (ext === 'doc' || ext === 'docx') return 'doc';
    if (ext === 'xls' || ext === 'xlsx') return 'xls';
    if (ext === 'ppt' || ext === 'pptx') return 'ppt';
    if (ext === 'mp4' || mimeType === 'video/mp4') return 'mp4';
    if (ext === 'opus' || mimeType === 'audio/opus') return 'opus';
    return 'stream';
  }

  async uploadOutboundImage(
    client: FeishuApiClient,
    creds: FeishuCredentials,
    attachment: OutboundAttachmentPayload,
  ): Promise<string | null> {
    if (!attachment.buffer.length || attachment.buffer.length > MAX_SINGLE_MEDIA_BYTES) {
      return null;
    }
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
  ): Promise<string | null> {
    if (!attachment.buffer.length || attachment.buffer.length > MAX_FEISHU_OUTBOUND_FILE_BYTES) {
      return null;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), UPLOAD_TIMEOUT_MS);
    try {
      const token = await client.fetchTenantAccessToken(creds.appId, creds.appSecret, creds.domain);
      const form = new FormData();
      form.append('file_type', this.resolveOutboundFileType(attachment.name, attachment.mimeType));
      form.append('file_name', attachment.name || 'attachment');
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
          `Feishu file upload failed (HTTP ${parsed.status}, code=${parsed.code ?? 'unknown'}): ${parsed.msg || 'missing file_key'}`,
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
      replyToMessageId: string;
      attachments: OutboundAttachmentPayload[];
      replyInThread?: boolean;
      uuid?: string;
    },
  ): Promise<{ sentCount: number; failedCount: number; externalMessageId?: string }> {
    let sentCount = 0;
    let failedCount = 0;
    let firstExternalMessageId: string | undefined;
    const base = FeishuProtocol.apiBase(creds.domain);
    const replyUrl = `${base}/open-apis/im/v1/messages/${encodeURIComponent(params.replyToMessageId)}/reply`;
    const chatUrl = `${base}/open-apis/im/v1/messages?receive_id_type=chat_id`;
    const capped = params.attachments.slice(0, MAX_FEISHU_MEDIA_COUNT);
    const baseUuid = params.uuid?.trim() || undefined;

    for (let idx = 0; idx < capped.length; idx += 1) {
      const att = capped[idx]!;
      const isImage = att.mimeType.toLowerCase().startsWith('image/') && !att.mimeType.toLowerCase().includes('svg');
      const key = isImage
        ? await this.uploadOutboundImage(client, creds, att)
        : await this.uploadOutboundFile(client, creds, att);
      if (!key) {
        failedCount += 1;
        continue;
      }
      const msgType = isImage ? 'image' : 'file';
      const content = JSON.stringify(isImage ? { image_key: key } : { file_key: key });
      // Distinct per-attachment uuid (<= 50 chars) so Feishu never dedupes media against the text reply.
      const attUuid = baseUuid ? `${baseUuid.slice(0, 44)}:m${idx}` : undefined;
      const delivered = await this.deliverMediaMessage(
        client, creds, replyUrl, chatUrl, params.chatId, msgType, content, Boolean(params.replyInThread), attUuid,
      );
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

  private async deliverMediaMessage(
    client: FeishuApiClient, creds: FeishuCredentials, replyUrl: string, chatUrl: string,
    chatId: string, msgType: 'image' | 'file', content: string, replyInThread: boolean, uuid?: string,
  ): Promise<{ ok: boolean; externalMessageId?: string }> {
    try {
      const token = await client.fetchTenantAccessToken(creds.appId, creds.appSecret, creds.domain);
      const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
      const attempts: Array<{ url: string; body: Record<string, unknown> }> = [
        {
          url: replyUrl,
          body: { msg_type: msgType, content, ...(replyInThread ? { reply_in_thread: true } : {}), ...(uuid ? { uuid } : {}) },
        },
      ];
      if (!replyInThread) {
        attempts.push({ url: chatUrl, body: { receive_id: chatId, msg_type: msgType, content, ...(uuid ? { uuid } : {}) } });
      }
      for (const attempt of attempts) {
        const res = await client.getFetch()(attempt.url, { method: 'POST', headers, body: JSON.stringify(attempt.body) });
        const parsed = await FeishuProtocol.parseFeishuApiResponse(res);
        if (parsed.ok) {
          const externalMessageId =
            typeof parsed.data?.message_id === 'string' ? parsed.data.message_id.trim() || undefined : undefined;
          return { ok: true, ...(externalMessageId ? { externalMessageId } : {}) };
        }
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
