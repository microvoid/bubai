import { Injectable } from '@nestjs/common';

export type UploadScope = 'chat' | 'avatar';

export interface BuildUploadObjectPathParams {
  scope: UploadScope;
  storedName: string;
  organizationId?: string | null;
  channelId?: string | null;
  userId?: string | null;
  now?: Date;
}

@Injectable()
export class UploadPathService {
  static encodeObjectKeyPath(objectKey: string): string {
    return objectKey
      .trim()
      .replace(/^\/+|\/+$/g, '')
      .split('/')
      .filter(Boolean)
      .map((segment) => encodeURIComponent(segment))
      .join('/');
  }

  static toAppUploadUrl(objectKey: string): string {
    return `/api/uploads/${UploadPathService.encodeObjectKeyPath(objectKey)}`;
  }

  static normalizeDisplayFilename(rawName: string | null | undefined): string {
    if (typeof rawName !== 'string') return 'file';
    const base = (rawName.normalize('NFC').split(/[\\/]/).pop() ?? '').trim();
    let cleaned = '';
    for (let i = 0; i < base.length; i += 1) {
      const code = base.charCodeAt(i);
      if (code > 0x1f && code !== 0x7f) {
        cleaned += base[i];
      }
    }
    return cleaned.trim() || 'file';
  }

  static sanitizeStoredFilename(rawName: string | null | undefined, maxUtf8Bytes = 120): string {
    const base = UploadPathService.normalizeDisplayFilename(rawName);
    const sanitized = base
      .replace(/[^a-zA-Z0-9._\u4e00-\u9fa5-]+/g, '_')
      .replace(/\.{2,}/g, '_')
      .replace(/^[._]+/, '');
    if (!sanitized) return 'file';
    if (Buffer.byteLength(sanitized, 'utf8') <= maxUtf8Bytes) {
      return sanitized;
    }

    const lastDot = sanitized.lastIndexOf('.');
    const hasExt = lastDot > 0 && lastDot < sanitized.length - 1;
    const rawExt = hasExt ? sanitized.slice(lastDot) : '';
    const ext = Buffer.byteLength(rawExt, 'utf8') <= 16 ? rawExt : '';
    const stem = ext ? sanitized.slice(0, lastDot) : sanitized;
    const maxStemBytes = Math.max(1, maxUtf8Bytes - Buffer.byteLength(ext, 'utf8'));

    let truncatedStem = '';
    let usedBytes = 0;
    for (const ch of stem) {
      const chBytes = Buffer.byteLength(ch, 'utf8');
      if (usedBytes + chBytes > maxStemBytes) break;
      truncatedStem += ch;
      usedBytes += chBytes;
    }
    const candidate = `${truncatedStem.replace(/[._-]+$/, '') || 'file'}${ext}`;
    return Buffer.byteLength(candidate, 'utf8') <= maxUtf8Bytes ? candidate : 'file';
  }

  sanitizeSegment(value: string | null | undefined, fallback: string): string {
    const cleaned = (value ?? '')
      .trim()
      .replace(/[^a-zA-Z0-9._-]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 64);
    return cleaned || fallback;
  }

  /**
   * Builds the canonical object path (relative to optional S3_PREFIX) for an uploaded file.
   *
   * Layout:
   * - Channel / DM chat: `organization/{orgId}/uploads/channel/{channelId}/{yyyy}/{mm}/{storedName}`
   * - Org unscoped misc: `organization/{orgId}/uploads/misc/{yyyy}/{mm}/{storedName}`
   * - User avatar:       `user/{userId}/uploads/avatar/{storedName}`
   */
  buildObjectPath(params: BuildUploadObjectPathParams): string {
    if (params.scope === 'avatar') {
      const userSeg = this.sanitizeSegment(params.userId, 'anonymous');
      return `user/${userSeg}/uploads/avatar/${params.storedName}`;
    }

    const orgSeg = this.sanitizeSegment(params.organizationId, 'default');
    const date = params.now ?? new Date();
    const year = String(date.getUTCFullYear());
    const month = String(date.getUTCMonth() + 1).padStart(2, '0');

    if (params.channelId) {
      const channelSeg = this.sanitizeSegment(params.channelId, 'unknown');
      return `organization/${orgSeg}/uploads/channel/${channelSeg}/${year}/${month}/${params.storedName}`;
    }

    return `organization/${orgSeg}/uploads/misc/${year}/${month}/${params.storedName}`;
  }
}
