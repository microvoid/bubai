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
