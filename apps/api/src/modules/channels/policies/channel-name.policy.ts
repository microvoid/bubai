import { randomBytes } from 'node:crypto';
import { Injectable } from '@nestjs/common';

export const DEFAULT_CHANNEL_NAME_MAX_LENGTH = 48;

@Injectable()
export class ChannelNamePolicy {
  static normalizeChannelName(raw: string, maxLength = DEFAULT_CHANNEL_NAME_MAX_LENGTH): string {
    if (!raw || maxLength <= 0) return '';
    const cleaned = raw
      .trim()
      .toLowerCase()
      .replace(/[^\p{L}\p{N}_-]+/gu, '-')
      .replace(/-+/g, '-')
      .replace(/^-+|-+$/g, '');
    if (!cleaned) return '';
    const chars = Array.from(cleaned);
    if (chars.length <= maxLength) return cleaned;
    return chars.slice(0, maxLength).join('').replace(/-+$/g, '');
  }

  static generateUntitledChannelSlug(): string {
    return `untitled-${randomBytes(4).toString('hex')}`;
  }

  static isUniqueConstraintError(err: unknown): boolean {
    const e = err as {
      code?: unknown;
      cause?: { code?: unknown; originalCode?: unknown };
      meta?: { driverAdapterError?: { cause?: { originalCode?: unknown } } };
    } | null;
    return (
      e?.code === 'P2002' ||
      e?.code === '23505' ||
      e?.cause?.code === '23505' ||
      e?.cause?.originalCode === '23505' ||
      e?.meta?.driverAdapterError?.cause?.originalCode === '23505'
    );
  }
}
