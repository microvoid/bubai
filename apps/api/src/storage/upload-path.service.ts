import { Injectable } from '@nestjs/common';

export type UploadScope = 'chat' | 'avatar';

export interface BuildUploadObjectPathParams {
  scope: UploadScope;
  publicAccess: boolean;
  storedName: string;
  organizationId?: string | null;
  channelId?: string | null;
  userId?: string | null;
  now?: Date;
}

@Injectable()
export class UploadPathService {
  sanitizeSegment(value: string | null | undefined, fallback: string): string {
    const cleaned = (value ?? '')
      .trim()
      .replace(/[^a-zA-Z0-9._-]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 64);
    return cleaned || fallback;
  }

  /**
   * Builds the canonical object path (relative to S3_PREFIX) for an uploaded file.
   *
   * Layout:
   * - Public channel chat:  `public/project/{orgId}/chat/{channelId}/{yyyy}/{mm}/{storedName}`
   * - Private/DM chat:      `private/project/{orgId}/chat/{channelId}/{yyyy}/{mm}/{storedName}`
   * - Public user avatar:   `public/user/{userId}/avatar/{storedName}`
   * - Unscoped fallback:    `private/misc/{yyyy}/{mm}/{storedName}`
   */
  buildObjectPath(params: BuildUploadObjectPathParams): string {
    const tier = params.publicAccess ? 'public' : 'private';
    if (params.scope === 'avatar') {
      const userSeg = this.sanitizeSegment(params.userId, 'anonymous');
      return `${tier}/user/${userSeg}/avatar/${params.storedName}`;
    }

    const date = params.now ?? new Date();
    const year = String(date.getUTCFullYear());
    const month = String(date.getUTCMonth() + 1).padStart(2, '0');

    if (params.channelId) {
      const orgSeg = this.sanitizeSegment(params.organizationId, 'default');
      const channelSeg = this.sanitizeSegment(params.channelId, 'unknown');
      return `${tier}/project/${orgSeg}/chat/${channelSeg}/${year}/${month}/${params.storedName}`;
    }

    return `${tier}/misc/${year}/${month}/${params.storedName}`;
  }
}
