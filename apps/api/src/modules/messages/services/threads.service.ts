import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import {
  and,
  asc,
  eq,
  isNull,
  messagePins,
  messages,
  sql,
  threadReads,
  type ChatDb,
} from '@buzz-botmux/db';
import { DRIZZLE_DB } from '../../../common/constants/injection-tokens.js';
import { MessageMapper } from '../mappers/message.mapper.js';

@Injectable()
export class ThreadsService {
  constructor(
    @Inject(DRIZZLE_DB) private readonly db: ChatDb,
    private readonly messageMapper: MessageMapper,
  ) {}

  async getThreadPreview(channelId: string, rootMessageId: string, userId: string) {
    const [root] = await this.db
      .select()
      .from(messages)
      .where(
        and(
          eq(messages.channelId, channelId),
          eq(messages.id, rootMessageId),
          isNull(messages.threadId),
          isNull(messages.deletedAt),
        ),
      );
    if (!root) throw new NotFoundException('Thread root not found');

    const [{ replyCount, replyPreviews, unreadReplyCount }] =
      await this.messageMapper.formatMessagesWithReplyPreviews(channelId, [root], userId);
    return { replyCount, replyPreviews, unreadReplyCount: unreadReplyCount ?? 0 };
  }

  async getThreadDetail(channelId: string, rootMessageId: string) {
    const [[root], replies, pinRows] = await Promise.all([
      this.db
        .select()
        .from(messages)
        .where(
          and(
            eq(messages.channelId, channelId),
            eq(messages.id, rootMessageId),
            isNull(messages.deletedAt),
          ),
        ),
      this.db
        .select()
        .from(messages)
        .where(
          and(
            eq(messages.channelId, channelId),
            eq(messages.threadId, rootMessageId),
            isNull(messages.deletedAt),
          ),
        )
        .orderBy(asc(messages.createdAt)),
      this.db
        .select({ messageId: messagePins.messageId })
        .from(messagePins)
        .where(eq(messagePins.channelId, channelId)),
    ]);
    if (!root) throw new NotFoundException('Thread root not found');

    const reactionMap = await this.messageMapper.getReactionsForMessages([
      root.id,
      ...replies.map((r) => r.id),
    ]);
    const pinned = new Set(pinRows.map((pin) => pin.messageId));

    return {
      root: this.messageMapper.formatMessageRow(
        root,
        replies.length,
        reactionMap.get(root.id) || [],
        pinned.has(root.id),
      ),
      replies: replies.map((r) =>
        this.messageMapper.formatMessageRow(r, 0, reactionMap.get(r.id) || [], pinned.has(r.id)),
      ),
    };
  }

  async markThreadRead(channelId: string, rootMessageId: string, userId: string) {
    const now = new Date();
    await this.db
      .insert(threadReads)
      .values({ channelId, rootMessageId, userId, lastReadAt: now })
      .onConflictDoUpdate({
        target: [threadReads.rootMessageId, threadReads.userId],
        set: { lastReadAt: sql`greatest(${threadReads.lastReadAt}, excluded.last_read_at)` },
      });
    return { ok: true, channelId, rootMessageId, userId, lastReadAt: now.getTime() };
  }
}
