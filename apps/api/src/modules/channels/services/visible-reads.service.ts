import { Inject, Injectable } from '@nestjs/common';
import {
  channelReads,
  messages,
  sql,
  visibleRootReads,
  type ChatDb,
} from '@buzz-botmux/db';
import { VISIBLE_READS_REPOSITORY } from '../../../common/constants/injection-tokens.js';
import type { VisibleReadsRepository } from '../repositories/visible-reads.repository.interface.js';

export interface VisibleRoot {
  id: string;
  activityAt: number;
}

export interface ChannelUnreadSummary {
  rawUnread: number;
  firstUnreadMessageId?: string;
  mentionCount: number;
  threadUnreadCount: number;
}

@Injectable()
export class VisibleReadsService {
  readonly messageActivityAt = sql<Date>`CASE WHEN ${messages.card}->>'status' = 'completed'
    THEN COALESCE(${messages.updatedAt}, ${messages.createdAt}) ELSE ${messages.createdAt} END`;

  constructor(
    @Inject(VISIBLE_READS_REPOSITORY) private readonly repo: VisibleReadsRepository,
  ) {}

  unreadRootCondition(userId: string) {
    return sql`NOT EXISTS (
      SELECT 1 FROM ${channelReads} WHERE ${channelReads.channelId} = ${messages.channelId}
        AND ${channelReads.userId} = ${userId} AND ${channelReads.lastReadAt} >= ${this.messageActivityAt}
    ) AND NOT EXISTS (
      SELECT 1 FROM ${visibleRootReads} WHERE ${visibleRootReads.messageId} = ${messages.id}
        AND ${visibleRootReads.userId} = ${userId} AND ${visibleRootReads.activityAt} >= ${this.messageActivityAt}
    )`;
  }

  async acknowledgeVisibleRoots(
    channelId: string,
    userId: string,
    batch: readonly VisibleRoot[],
    tx?: Pick<ChatDb, 'execute'>,
  ): Promise<string[]> {
    return this.repo.acknowledgeVisibleRoots(channelId, userId, batch, tx);
  }

  messageMentionsUser(content: string, userName?: string): boolean {
    if (!content) return false;
    if (
      /(?:^|[\s([{"'，。！？、])@(?:all|channel|here)(?=$|[\s)\]}"'，。！？、:：,.;!?])/i.test(
        content,
      )
    ) {
      return true;
    }
    const cleanName = userName?.trim();
    if (!cleanName) return false;
    const pattern = new RegExp(
      `(?:^|[\\s([{"'，。！？、])@${this.escapeRegExp(cleanName)}(?=$|[\\s)\\]}"'，。！？、:：,.;!?])`,
      'i',
    );
    return pattern.test(content);
  }

  buildMentionSqlRegex(userName?: string): string {
    const cleanName = userName?.trim();
    const target = cleanName
      ? `(?:all|channel|here|${this.escapeRegExp(cleanName)})`
      : '(?:all|channel|here)';
    return `(?:^|[\\s(\\[{"'，。！？、])@${target}(?:$|[\\s)\\]}"'，。！？、:：,.;!?])`;
  }

  async batchChannelUnreadCounts(
    channelIds: string[],
    userId: string,
    displayName: string | undefined,
  ): Promise<Map<string, ChannelUnreadSummary>> {
    if (channelIds.length === 0) return new Map();
    const mentionRegex = this.buildMentionSqlRegex(displayName);
    return this.repo.batchChannelUnreadCounts(channelIds, userId, mentionRegex);
  }

  async channelUnreadCounts(
    channelId: string,
    userId: string,
    displayName: string | undefined,
  ): Promise<ChannelUnreadSummary> {
    const map = await this.batchChannelUnreadCounts([channelId], userId, displayName);
    return (
      map.get(channelId) ?? {
        rawUnread: 0,
        firstUnreadMessageId: undefined,
        mentionCount: 0,
        threadUnreadCount: 0,
      }
    );
  }

  private escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
}
