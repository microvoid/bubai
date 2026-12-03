import { Inject, Injectable } from '@nestjs/common';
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
  constructor(
    @Inject(VISIBLE_READS_REPOSITORY) private readonly repo: VisibleReadsRepository,
  ) {}

  async acknowledgeVisibleRoots(
    channelId: string,
    userId: string,
    batch: readonly VisibleRoot[],
  ): Promise<string[]> {
    return this.repo.acknowledgeVisibleRoots(channelId, userId, batch);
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
