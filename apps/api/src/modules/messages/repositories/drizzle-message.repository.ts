import { Inject, Injectable } from '@nestjs/common';
import {
  and,
  asc,
  channelReads,
  channels,
  desc,
  eq,
  inArray,
  isNull,
  lt,
  messagePins,
  messageReactions,
  messages,
  sql,
  threadReads,
  type ChatDb,
  type MessageAttachment,
  type MessageCardData,
} from '@buzz-botmux/db';
import { DRIZZLE_DB } from '../../../common/constants/injection-tokens.js';
import type { ChannelRow } from '../../../common/events/domain-events.js';
import type {
  MessageReactionRow,
  MessageRepository,
  MessageTableRow,
  ReplyPreviewRow,
  UnreadReplySummaryRow,
} from './message.repository.interface.js';

@Injectable()
export class DrizzleMessageRepository implements MessageRepository {
  constructor(@Inject(DRIZZLE_DB) private readonly db: ChatDb) {}

  async listChannelRootMessages(params: {
    channelId: string;
    limit: number;
    beforeDate?: Date;
    beforeId?: string;
  }): Promise<MessageTableRow[]> {
    const { channelId, limit, beforeDate, beforeId } = params;
    const conditions = [
      eq(messages.channelId, channelId),
      isNull(messages.threadId),
      isNull(messages.deletedAt),
    ];

    if (beforeDate) {
      conditions.push(
        beforeId
          ? sql`(${messages.createdAt}, ${messages.id}) < (
              SELECT anchor.created_at, anchor.id FROM ${messages} AS anchor
              WHERE anchor.id = ${beforeId}::uuid AND anchor.channel_id = ${channelId}::uuid
            )`
          : lt(messages.createdAt, beforeDate),
      );
    }

    return this.db
      .select()
      .from(messages)
      .where(and(...conditions))
      .orderBy(desc(messages.createdAt), desc(messages.id))
      .limit(limit);
  }

  async findActiveMessageById(messageId: string): Promise<MessageTableRow | null> {
    const [row] = await this.db
      .select()
      .from(messages)
      .where(and(eq(messages.id, messageId), isNull(messages.deletedAt)));
    return row ?? null;
  }

  async findMessageById(messageId: string): Promise<MessageTableRow | null> {
    const [row] = await this.db.select().from(messages).where(eq(messages.id, messageId));
    return row ?? null;
  }

  async findActiveMessageWithChannel(
    messageId: string,
  ): Promise<{ msg: MessageTableRow; ch: ChannelRow } | null> {
    const [found] = await this.db
      .select({ msg: messages, ch: channels })
      .from(messages)
      .innerJoin(channels, eq(channels.id, messages.channelId))
      .where(and(eq(messages.id, messageId), isNull(messages.deletedAt)));
    return found ?? null;
  }

  async updateActiveMessageContent(
    messageId: string,
    content: string,
    adapterMeta?: Record<string, unknown> | null,
  ): Promise<MessageTableRow | null> {
    const [updated] = await this.db
      .update(messages)
      .set({
        content,
        ...(adapterMeta !== undefined ? { adapterMeta } : {}),
        updatedAt: new Date(),
      })
      .where(and(eq(messages.id, messageId), isNull(messages.deletedAt)))
      .returning();
    return updated ?? null;
  }

  async softDeleteMessage(messageId: string): Promise<MessageTableRow | null> {
    const [deleted] = await this.db
      .update(messages)
      .set({ deletedAt: new Date() })
      .where(eq(messages.id, messageId))
      .returning();
    return deleted ?? null;
  }

  async findChannelById(channelId: string): Promise<ChannelRow | null> {
    const [row] = await this.db.select().from(channels).where(eq(channels.id, channelId));
    return row ?? null;
  }

  async insertWsMessage(params: {
    messageId?: string;
    channelId: string;
    threadId: string | null;
    replyToId: string | null;
    senderUserId: string;
    content: string;
    attachments: MessageAttachment[] | null;
    adapterMeta?: Record<string, unknown> | null;
    shareToChannel: boolean;
  }): Promise<{ saved?: MessageTableRow; reference?: MessageTableRow }> {
    return this.db.transaction(async (tx) => {
      const [inserted] = await tx
        .insert(messages)
        .values({
          id: params.messageId,
          channelId: params.channelId,
          threadId: params.threadId,
          replyToId: params.replyToId,
          senderUserId: params.senderUserId,
          content: params.content,
          attachments: params.attachments,
          ...(params.adapterMeta !== undefined ? { adapterMeta: params.adapterMeta } : {}),
        })
        .onConflictDoNothing({ target: messages.id })
        .returning();
      if (!inserted || !params.shareToChannel) return { saved: inserted, reference: undefined };
      const [ref] = await tx
        .insert(messages)
        .values({
          channelId: params.channelId,
          senderUserId: params.senderUserId,
          replyToId: inserted.id,
          content: `[View thread reply](#channel=${params.channelId}&message=${inserted.id})`,
        })
        .returning();
      return { saved: inserted, reference: ref };
    });
  }

  async unhideChannelReads(channelId: string): Promise<void> {
    await this.db
      .update(channelReads)
      .set({ hidden: false })
      .where(eq(channelReads.channelId, channelId));
  }

  async findThreadRoot(channelId: string, rootMessageId: string): Promise<MessageTableRow | null> {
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
    return root ?? null;
  }

  async loadThreadDetailData(channelId: string, rootMessageId: string) {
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
    return {
      root: root ?? null,
      replies,
      pinnedIds: pinRows.map((p) => p.messageId),
    };
  }

  async markThreadRead(
    channelId: string,
    rootMessageId: string,
    userId: string,
    now: Date,
  ): Promise<void> {
    await this.db
      .insert(threadReads)
      .values({ channelId, rootMessageId, userId, lastReadAt: now })
      .onConflictDoUpdate({
        target: [threadReads.rootMessageId, threadReads.userId],
        set: { lastReadAt: sql`greatest(${threadReads.lastReadAt}, excluded.last_read_at)` },
      });
  }

  async getReactionsForMessages(messageIds: string[]): Promise<MessageReactionRow[]> {
    if (messageIds.length === 0) return [];
    return this.db
      .select()
      .from(messageReactions)
      .where(inArray(messageReactions.messageId, messageIds))
      .orderBy(asc(messageReactions.createdAt));
  }

  async loadRootMessageEnrichments(params: {
    channelId: string;
    rootIds: string[];
    userId?: string;
    previewContentMaxChars: number;
    previewLimit: number;
  }) {
    const { channelId, rootIds, userId, previewContentMaxChars, previewLimit } = params;
    const threadCounts = this.db
      .select({
        threadId: messages.threadId,
        replyCount: sql<number>`count(*)::int`.as('reply_count'),
      })
      .from(messages)
      .where(
        and(
          eq(messages.channelId, channelId),
          inArray(messages.threadId, rootIds),
          isNull(messages.deletedAt),
        ),
      )
      .groupBy(messages.threadId)
      .as('threadCounts');

    const latestReplies = this.db
      .select({
        id: messages.id,
        channelId: messages.channelId,
        threadId: messages.threadId,
        replyToId: messages.replyToId,
        senderUserId: messages.senderUserId,
        senderAgentId: messages.senderAgentId,
        content: sql<string>`left(${messages.content}, ${previewContentMaxChars + 1})`.as(
          'content',
        ),
        card: sql<MessageCardData | null>`CASE WHEN ${messages.card} ? 'progress' AND jsonb_typeof(${messages.card}->'progress') = 'object' THEN jsonb_set(${messages.card}, '{progress,steps}', '[]'::jsonb, true) ELSE ${messages.card} END`.as(
          'card',
        ),
        attachments: messages.attachments,
        botmuxSessionId: messages.botmuxSessionId,
        createdAt: messages.createdAt,
        updatedAt: messages.updatedAt,
        deletedAt: messages.deletedAt,
      })
      .from(messages)
      .where(
        and(
          eq(messages.channelId, channelId),
          eq(messages.threadId, threadCounts.threadId),
          isNull(messages.deletedAt),
        ),
      )
      .orderBy(desc(messages.createdAt), desc(messages.id))
      .limit(previewLimit)
      .as('latestReplies');

    const effectiveActivityAt = sql<Date>`CASE WHEN ${messages.card}->>'status' = 'completed' AND ${messages.updatedAt} IS NOT NULL THEN ${messages.updatedAt} ELSE ${messages.createdAt} END`;

    const [rawReplyRows, reactionRows, pinRows, unreadReplyRows] = await Promise.all([
      this.db
        .select()
        .from(threadCounts)
        .innerJoinLateral(latestReplies, sql`true`)
        .orderBy(asc(latestReplies.createdAt), asc(latestReplies.id)),
      this.getReactionsForMessages(rootIds),
      this.db
        .select({ messageId: messagePins.messageId })
        .from(messagePins)
        .where(and(eq(messagePins.channelId, channelId), inArray(messagePins.messageId, rootIds))),
      userId
        ? this.db
            .select({
              threadId: messages.threadId,
              unreadCount: sql<number>`count(*)::int`,
              firstUnreadId: sql<string>`(array_agg(${messages.id} ORDER BY ${messages.createdAt} ASC, ${messages.id} ASC))[1]`,
            })
            .from(messages)
            .leftJoin(
              threadReads,
              and(eq(threadReads.rootMessageId, messages.threadId), eq(threadReads.userId, userId)),
            )
            .leftJoin(
              channelReads,
              and(eq(channelReads.channelId, messages.channelId), eq(channelReads.userId, userId)),
            )
            .where(
              and(
                eq(messages.channelId, channelId),
                inArray(messages.threadId, rootIds),
                isNull(messages.deletedAt),
                sql`(${messages.senderUserId} IS NULL OR ${messages.senderUserId} <> ${userId})`,
                sql`(COALESCE(${threadReads.lastReadAt}, ${channelReads.lastReadAt}) IS NULL OR ${effectiveActivityAt} > COALESCE(${threadReads.lastReadAt}, ${channelReads.lastReadAt}))`,
              ),
            )
            .groupBy(messages.threadId)
        : Promise.resolve([]),
    ]);

    const replyRows: ReplyPreviewRow[] = rawReplyRows
      .filter((r) => Boolean(r.threadCounts.threadId))
      .map((r) => ({
        threadId: r.threadCounts.threadId!,
        replyCount: r.threadCounts.replyCount,
        reply: r.latestReplies,
      }));

    return {
      replyRows,
      reactionRows,
      pinnedIds: pinRows.map((p) => p.messageId),
      unreadReplyRows: unreadReplyRows
        .filter((u) => Boolean(u.threadId))
        .map((u) => ({
          threadId: u.threadId!,
          unreadCount: u.unreadCount,
          firstUnreadId: u.firstUnreadId ?? null,
        })) as UnreadReplySummaryRow[],
    };
  }
}
