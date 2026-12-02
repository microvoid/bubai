import type { ChatDb } from '@buzz-botmux/db';
import type { ChannelUnreadSummary, VisibleRoot } from '../services/visible-reads.service.js';

export interface VisibleReadsRepository {
  acknowledgeVisibleRoots(
    channelId: string,
    userId: string,
    batch: readonly VisibleRoot[],
    tx?: Pick<ChatDb, 'execute'>,
  ): Promise<string[]>;

  batchChannelUnreadCounts(
    channelIds: string[],
    userId: string,
    mentionRegex: string,
  ): Promise<Map<string, ChannelUnreadSummary>>;
}
