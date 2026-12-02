import { Inject, Injectable } from '@nestjs/common';
import { formatLegacyBotmuxTurnFailure } from '@bubx/bot-adapters/botmux/client';
import {
  and,
  asc,
  channelReads,
  desc,
  eq,
  inArray,
  isNull,
  messagePins,
  messageReactions,
  messages,
  sql,
  threadReads,
  type ChatDb,
  type MessageCardData,
} from '@buzz-botmux/db';
import { DRIZZLE_DB } from '../../../common/constants/injection-tokens.js';
import {
  THREAD_REPLY_PREVIEW_LIMIT,
  type ReplyMode,
} from '../../../common/constants/patterns.js';

export interface ReactionGroup {
  emoji: string;
  userIds: string[];
}

export type MessageDisplayRow = Omit<typeof messages.$inferSelect, 'agentRequestId'>;

const REPLY_PREVIEW_MAX_CONTENT_CHARS = 280;

@Injectable()
export class MessageMapper {
  constructor(@Inject(DRIZZLE_DB) private readonly db: ChatDb) {}

  resolveReplyThreadId(
    replyMode: ReplyMode,
    sourceMessageId: string,
    sourceThreadId: string | null | undefined,
    channelKind: string,
  ): string | null {
    if (channelKind === 'dm') {
      return sourceThreadId || null;
    }
    if (replyMode === 'always_thread' || replyMode === 'thread_with_channel_link') {
      return sourceThreadId || sourceMessageId;
    }
    if (replyMode === 'always_channel') {
      return null;
    }
    return sourceThreadId || null;
  }

  formatMessageRow(
    m: MessageDisplayRow,
    replyCount = 0,
    reactions: ReactionGroup[] = [],
    pinned = false,
  ) {
    let { content, card } = m;
    if (m.senderAgentId && card?.status === 'failed') {
      content = formatLegacyBotmuxTurnFailure(content);
      if (card.summary !== undefined) {
        const summary =
          card.summary === m.content ? content : formatLegacyBotmuxTurnFailure(card.summary);
        if (summary !== card.summary) card = { ...card, summary };
      }
    }

    return {
      id: m.id,
      channelId: m.channelId,
      threadId: m.threadId || undefined,
      replyToId: m.replyToId || undefined,
      senderId: m.senderAgentId || m.senderUserId || 'u-owner',
      senderRole: m.senderAgentId ? ('agent' as const) : ('human' as const),
      content,
      card: card || undefined,
      attachments: m.attachments || undefined,
      botmuxSessionId: m.botmuxSessionId || undefined,
      adapterMeta: m.adapterMeta || undefined,
      replyCount,
      reactions,
      pinned,
      createdAt: m.createdAt.getTime(),
      updatedAt: m.updatedAt?.getTime(),
    };
  }

  slimPreviewCard(card: MessageCardData | null | undefined): MessageCardData | undefined {
    if (!card) return undefined;
    return {
      ...card,
      ...(card.progress
        ? {
            progress: {
              activeLabel: card.progress.activeLabel,
              toolCount: card.progress.toolCount,
              steps: [],
              updatedAt: card.progress.updatedAt,
            },
          }
        : {}),
    };
  }

  formatReplyPreviewRow(m: Omit<MessageDisplayRow, 'adapterMeta'>) {
    const formatted = this.formatMessageRow({ ...m, adapterMeta: null }, 0, [], false);
    const content =
      formatted.content.length > REPLY_PREVIEW_MAX_CONTENT_CHARS
        ? `${formatted.content.slice(0, REPLY_PREVIEW_MAX_CONTENT_CHARS)}…`
        : formatted.content;
    return {
      ...formatted,
      content,
      card: this.slimPreviewCard(formatted.card),
    };
  }

  async getReactionsForMessages(messageIds: string[]): Promise<Map<string, ReactionGroup[]>> {
    const map = new Map<string, ReactionGroup[]>();
    if (messageIds.length === 0) return map;

    const rows = await this.db
      .select()
      .from(messageReactions)
      .where(inArray(messageReactions.messageId, messageIds))
      .orderBy(asc(messageReactions.createdAt));

    for (const r of rows) {
      let groups = map.get(r.messageId);
      if (!groups) {
        groups = [];
        map.set(r.messageId, groups);
      }
      let g = groups.find((x) => x.emoji === r.emoji);
      if (!g) {
        g = { emoji: r.emoji, userIds: [] };
        groups.push(g);
      }
      g.userIds.push(r.userId);
    }
    return map;
  }

  async formatMessagesWithReplyPreviews(
    channelId: string,
    roots: (typeof messages.$inferSelect)[],
    userId?: string,
  ) {
    if (roots.length === 0) return [];

    const rootIds = roots.map((root) => root.id);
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
        content: sql<string>`left(${messages.content}, ${REPLY_PREVIEW_MAX_CONTENT_CHARS + 1})`.as(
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
      .limit(THREAD_REPLY_PREVIEW_LIMIT)
      .as('latestReplies');

    const effectiveActivityAt = sql<Date>`CASE WHEN ${messages.card}->>'status' = 'completed' AND ${messages.updatedAt} IS NOT NULL THEN ${messages.updatedAt} ELSE ${messages.createdAt} END`;

    const [replyRows, reactionMap, pinRows, unreadReplyRows] = await Promise.all([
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

    const pinned = new Set(pinRows.map((pin) => pin.messageId));
    const firstUnread = new Map<string, string>();
    const unreadReplyCounts = new Map<string, number>();
    for (const item of unreadReplyRows) {
      if (!item.threadId) continue;
      unreadReplyCounts.set(item.threadId, item.unreadCount);
      if (item.firstUnreadId) firstUnread.set(item.threadId, item.firstUnreadId);
    }

    const summaries = new Map<
      string,
      { replyCount: number; replyPreviews: ReturnType<MessageMapper['formatMessageRow']>[] }
    >();

    for (const { threadCounts: thread, latestReplies: reply } of replyRows) {
      if (!thread.threadId) continue;
      let summary = summaries.get(thread.threadId);
      if (!summary) {
        summary = { replyCount: thread.replyCount, replyPreviews: [] };
        summaries.set(thread.threadId, summary);
      }
      summary.replyPreviews.push(this.formatReplyPreviewRow(reply));
    }

    return roots.map((root) => {
      const summary = summaries.get(root.id);
      const unreadReplyCount = unreadReplyCounts.get(root.id) ?? 0;
      return {
        ...this.formatMessageRow(
          root,
          summary?.replyCount,
          reactionMap.get(root.id),
          pinned.has(root.id),
        ),
        replyPreviews: summary?.replyPreviews ?? [],
        ...(unreadReplyCount > 0
          ? { unreadReplyCount, firstUnreadReplyId: firstUnread.get(root.id) }
          : {}),
      };
    });
  }
}
