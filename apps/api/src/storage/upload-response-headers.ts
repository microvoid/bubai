import { Injectable } from '@nestjs/common';

export const SANDBOX_UPLOAD_CSP = "default-src 'none'; sandbox";

export const SAFE_INLINE_IMAGE_MIME_TYPES = new Set<string>([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/avif',
  'image/heic',
  'image/heif',
]);

export const SAFE_INLINE_AUDIO_MIME_TYPES = new Set<string>([
  'audio/mpeg',
  'audio/mp3',
  'audio/mp4',
  'audio/m4a',
  'audio/x-m4a',
  'audio/aac',
  'audio/ogg',
  'audio/opus',
  'audio/wav',
  'audio/x-wav',
  'audio/wave',
  'audio/webm',
  'audio/flac',
  'audio/3gpp',
  'audio/amr',
]);

export const SAFE_INLINE_VIDEO_MIME_TYPES = new Set<string>([
  'video/mp4',
  'video/webm',
  'video/ogg',
  'video/quicktime',
  'video/x-m4v',
  'video/mpeg',
  'video/3gpp',
  'video/x-matroska',
]);

export const SAFE_INLINE_MIME_TYPES = new Set<string>([
  ...SAFE_INLINE_IMAGE_MIME_TYPES,
  ...SAFE_INLINE_AUDIO_MIME_TYPES,
  ...SAFE_INLINE_VIDEO_MIME_TYPES,
  'application/pdf',
]);

function stripControlAndSpecialChars(value: string): string {
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    const ch = value[i]!;
    if (code <= 0x1f || code === 0x7f || ch === '"' || ch === '\\' || ch === ';') {
      out += '_';
    } else {
      out += ch;
    }
  }
  return out;
}

@Injectable()
export class UploadResponseHeaders {
  static normalizeMimeType(rawMime: string | null | undefined): string {
    if (typeof rawMime !== 'string') return '';
    return (rawMime.split(';')[0] ?? '').trim().toLowerCase();
  }

  static isSafeInlineImageMimeType(rawMime: string | null | undefined): boolean {
    return SAFE_INLINE_IMAGE_MIME_TYPES.has(UploadResponseHeaders.normalizeMimeType(rawMime));
  }

  static isSafeInlineMimeType(rawMime: string | null | undefined): boolean {
    const mime = UploadResponseHeaders.normalizeMimeType(rawMime);
    return Boolean(mime) && SAFE_INLINE_MIME_TYPES.has(mime);
  }

  static sanitizeDownloadFilename(rawName: string | null | undefined): string {
    if (typeof rawName !== 'string') return 'download';
    const base = rawName.split(/[\\/]/).pop() ?? '';
    const cleaned = stripControlAndSpecialChars(base).trim().slice(0, 180);
    return cleaned || 'download';
  }

  static buildAttachmentContentDisposition(rawName?: string | null): string {
    const safeName = UploadResponseHeaders.sanitizeDownloadFilename(rawName);
    const asciiFallback =
      safeName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_') || 'download';
    const encoded = encodeURIComponent(safeName).replace(
      /['()*]/g,
      (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
    );
    return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
  }

  static applyUploadResponseHeaders(
    inputHeaders: Record<string, string>,
    options: {
      mimeType?: string | null;
      declaredMimeType?: string | null;
      filename?: string | null;
      forceNoStore?: boolean;
    } = {},
  ): Record<string, string> {
    const headers: Record<string, string> = { ...inputHeaders };
    headers['X-Content-Type-Options'] = 'nosniff';

    const headerContentType = headers['Content-Type'] ?? headers['content-type'];
    const effectiveMime = options.mimeType ?? headerContentType ?? 'application/octet-stream';
    const declaredMime = options.declaredMimeType;

    const inlineAllowed =
      UploadResponseHeaders.isSafeInlineMimeType(effectiveMime) &&
      (!declaredMime || UploadResponseHeaders.isSafeInlineMimeType(declaredMime));

    if (!inlineAllowed) {
      headers['Content-Disposition'] = UploadResponseHeaders.buildAttachmentContentDisposition(
        options.filename,
      );
      headers['Content-Security-Policy'] = SANDBOX_UPLOAD_CSP;
    }

    if (options.forceNoStore) {
      headers['Cache-Control'] = 'private, no-store';
    }

    return headers;
  }
}

export const normalizeMimeType = UploadResponseHeaders.normalizeMimeType;
export const isSafeInlineImageMimeType = UploadResponseHeaders.isSafeInlineImageMimeType;
export const isSafeInlineMimeType = UploadResponseHeaders.isSafeInlineMimeType;
export const sanitizeDownloadFilename = UploadResponseHeaders.sanitizeDownloadFilename;
export const buildAttachmentContentDisposition =
  UploadResponseHeaders.buildAttachmentContentDisposition;
export const applyUploadResponseHeaders = UploadResponseHeaders.applyUploadResponseHeaders;
