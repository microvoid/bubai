import { Injectable } from '@nestjs/common';
import type { ChannelReadRecord } from '@bubai/db';
import { REPLY_MODES, type ReplyMode } from '../../../common/constants/patterns.js';
import type { ChannelRow } from '../../../common/events/domain-events.js';
import { AppConfigService } from '../../../config/app-config.service.js';

@Injectable()
export class ChannelMapper {
  constructor(private readonly config: AppConfigService) {}

  parseReplyMode(value: unknown, fallback?: ReplyMode): ReplyMode {
    const fb = fallback ?? this.config.defaultReplyMode;
    return typeof value === 'string' && (REPLY_MODES as readonly string[]).includes(value)
      ? (value as ReplyMode)
      : fb;
  }

  toChannelInfo(ch: ChannelRow) {
    const autoTitleStatus =
      ch.autoTitleStatus === 'untitled' ||
      ch.autoTitleStatus === 'auto' ||
      ch.autoTitleStatus === 'manual'
        ? ch.autoTitleStatus
        : 'manual';
    return {
      id: ch.id,
      name: ch.name,
      topic: ch.topic,
      kind: ch.kind as 'channel' | 'dm',
      visibility: ch.visibility as 'public' | 'private',
      ttlSeconds: ch.ttlSeconds ?? undefined,
      expiresAt: ch.expiresAt?.getTime(),
      replyMode: this.parseReplyMode(ch.replyMode),
      maxAgentMentionHops: typeof ch.maxAgentMentionHops === 'number' ? ch.maxAgentMentionHops : null,
      archived: ch.archived,
      autoTitleStatus: autoTitleStatus as 'untitled' | 'auto' | 'manual',
      createdByUserId: ch.createdByUserId || undefined,
      dmKey: ch.dmKey || undefined,
      organizationId: ch.organizationId || undefined,
      createdAt: ch.createdAt.getTime(),
    };
  }

  toChannelMetadata(ch: ChannelRow, read?: ChannelReadRecord | null) {
    return {
      ...this.toChannelInfo(ch),
      lastReadAt: read?.lastReadAt.getTime(),
      muted: Boolean(read?.muted),
      markedUnread: Boolean(read?.markedUnread),
      starred: Boolean(read?.starred),
      pinned: Boolean(read?.pinned),
      groupId: read?.groupId || undefined,
    };
  }
}
