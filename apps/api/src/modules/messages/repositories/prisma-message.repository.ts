import { Inject, Injectable } from '@nestjs/common';
import {
  Prisma,
  type ChatPrismaClient,
  type MessageAttachment,
  type MessageCardData,
} from '@bubai/db';
import { PRISMA_CLIENT } from '../../../common/constants/injection-tokens.js';
import type { ChannelRow } from '../../../common/events/domain-events.js';
import type {
  MessageReactionRow,
  MessageRepository,
  MessageTableRow,
  ReplyPreviewRow,
  UnreadReplySummaryRow,
} from './message.repository.interface.js';

interface LateralReplyRawRow {
  threadId: string;
  replyCount: number;
  id: string;
  channelId: string;
  replyToId: string | null;
  senderUserId: string | null;
  senderAgentId: string | null;
  content: string;
  card: MessageCardData | null;
  attachments: MessageAttachment[] | null;
  botmuxSessionId: string | null;
  createdAt: Date;
  updatedAt: Date | null;
  deletedAt: Date | null;
}

@Injectable()
export class PrismaMessageRepository implements MessageRepository {
  constructor(@Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient) {}

  async listChannelRootMessages(params: {
    channelId: string;
    limit: number;
    beforeDate?: Date;
    beforeId?: string;
  }): Promise<MessageTableRow[]> {
    const { channelId, limit, beforeDate, beforeId } = params;
    if (beforeDate && beforeId) {
      const rows = await this.prisma.$queryRaw<MessageTableRow[]>(Prisma.sql`
        SELECT
          id,
          channel_id AS "channelId",
          thread_id AS "threadId",
          reply_to_id AS "replyToId",
          agent_request_id AS "agentRequestId",
          sender_user_id AS "senderUserId",
          sender_agent_id AS "senderAgentId",
          content,
          card,
          attachments,
          botmux_session_id AS "botmuxSessionId",
          adapter_meta AS "adapterMeta",
          created_at AS "createdAt",
          updated_at AS "updatedAt",
          deleted_at AS "deletedAt"
        FROM messages
        WHERE channel_id = ${channelId}::uuid
          AND thread_id IS NULL
          AND deleted_at IS NULL
          AND (created_at, id) < (
            SELECT anchor.created_at, anchor.id FROM messages AS anchor
            WHERE anchor.id = ${beforeId}::uuid AND anchor.channel_id = ${channelId}::uuid
          )
        ORDER BY created_at DESC, id DESC
        LIMIT ${limit}
      `);
      return rows;
    }

    const rows = await this.prisma.message.findMany({
      where: {
        channelId,
        threadId: null,
        deletedAt: null,
        ...(beforeDate ? { createdAt: { lt: beforeDate } } : {}),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit,
    });
    return rows as unknown as MessageTableRow[];
  }

  async findActiveMessageById(messageId: string): Promise<MessageTableRow | null> {
    const row = await this.prisma.message.findFirst({
      where: { id: messageId, deletedAt: null },
    });
    return (row as unknown as MessageTableRow | null) ?? null;
  }

  async findMessageById(messageId: string): Promise<MessageTableRow | null> {
    const row = await this.prisma.message.findUnique({ where: { id: messageId } });
    return (row as unknown as MessageTableRow | null) ?? null;
  }

  async findActiveMessageWithChannel(
    messageId: string,
  ): Promise<{ msg: MessageTableRow; ch: ChannelRow } | null> {
    const row = await this.prisma.message.findFirst({
      where: { id: messageId, deletedAt: null },
      include: { channel: true },
    });
    if (!row) return null;
    const { channel, ...msg } = row;
    return {
      msg: msg as unknown as MessageTableRow,
      ch: channel as unknown as ChannelRow,
    };
  }

  async updateActiveMessageContent(
    messageId: string,
    content: string,
    adapterMeta?: Record<string, unknown> | null,
  ): Promise<MessageTableRow | null> {
    const existing = await this.prisma.message.findFirst({
      where: { id: messageId, deletedAt: null },
      select: { id: true },
    });
    if (!existing) return null;
    const updated = await this.prisma.message.update({
      where: { id: messageId },
      data: {
        content,
        ...(adapterMeta !== undefined
          ? { adapterMeta: (adapterMeta ?? Prisma.DbNull) as unknown as Prisma.InputJsonValue }
          : {}),
        updatedAt: new Date(),
      },
    });
    return updated as unknown as MessageTableRow;
  }

  async softDeleteMessage(messageId: string): Promise<MessageTableRow | null> {
    try {
      const deleted = await this.prisma.message.update({
        where: { id: messageId },
        data: { deletedAt: new Date() },
      });
      return deleted as unknown as MessageTableRow;
    } catch {
      return null;
    }
  }

  async findChannelById(channelId: string): Promise<ChannelRow | null> {
    const row = await this.prisma.channel.findUnique({ where: { id: channelId } });
    return (row as unknown as ChannelRow | null) ?? null;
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
    return this.prisma.$transaction(async (tx) => {
      let inserted: MessageTableRow | undefined;
      try {
        const created = await tx.message.create({
          data: {
            ...(params.messageId ? { id: params.messageId } : {}),
            channelId: params.channelId,
            threadId: params.threadId,
            replyToId: params.replyToId,
            senderUserId: params.senderUserId,
            content: params.content,
            attachments: (params.attachments ?? Prisma.DbNull) as unknown as Prisma.InputJsonValue,
            ...(params.adapterMeta !== undefined
              ? {
                  adapterMeta: (params.adapterMeta ??
                    Prisma.DbNull) as unknown as Prisma.InputJsonValue,
                }
              : {}),
          },
        });
        inserted = created as unknown as MessageTableRow;
      } catch (err) {
        if ((err as { code?: string })?.code === 'P2002') {
          return { saved: undefined, reference: undefined };
        }
        throw err;
      }

      if (!params.shareToChannel) return { saved: inserted, reference: undefined };
      const ref = await tx.message.create({
        data: {
          channelId: params.channelId,
          senderUserId: params.senderUserId,
          replyToId: inserted.id,
          content: `[View thread reply](#channel=${params.channelId}&message=${inserted.id})`,
        },
      });
      return { saved: inserted, reference: ref as unknown as MessageTableRow };
    });
  }

  async unhideChannelReads(channelId: string): Promise<void> {
    await this.prisma.channelRead.updateMany({
      where: { channelId },
      data: { hidden: false },
    });
  }

  async findThreadRoot(channelId: string, rootMessageId: string): Promise<MessageTableRow | null> {
    const row = await this.prisma.message.findFirst({
      where: {
        channelId,
        id: rootMessageId,
        threadId: null,
        deletedAt: null,
      },
    });
    return (row as unknown as MessageTableRow | null) ?? null;
  }

  async loadThreadDetailData(channelId: string, rootMessageId: string) {
    const [threadMessages, pinRows, reactionRows] = await Promise.all([
      this.prisma.message.findMany({
        where: { channelId, deletedAt: null, OR: [{ id: rootMessageId }, { threadId: rootMessageId }] },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      }),
      this.prisma.$queryRaw<Array<{ messageId: string }>>(Prisma.sql`
        SELECT p.message_id AS "messageId" FROM message_pins p
        INNER JOIN messages m ON m.id = p.message_id
        WHERE p.channel_id = ${channelId}::uuid AND m.deleted_at IS NULL
          AND (m.id = ${rootMessageId}::uuid OR m.thread_id = ${rootMessageId}::uuid)
      `),
      this.prisma.$queryRaw<MessageReactionRow[]>(Prisma.sql`
        SELECT r.message_id AS "messageId", r.user_id AS "userId", r.emoji, r.created_at AS "createdAt"
        FROM message_reactions r INNER JOIN messages m ON m.id = r.message_id
        WHERE m.channel_id = ${channelId}::uuid AND m.deleted_at IS NULL
          AND (m.id = ${rootMessageId}::uuid OR m.thread_id = ${rootMessageId}::uuid)
        ORDER BY r.created_at ASC
      `),
    ]);
    let root: MessageTableRow | null = null;
    const replies: MessageTableRow[] = [];
    for (const row of threadMessages as unknown as MessageTableRow[]) {
      if (row.id === rootMessageId) root = row;
      else if (row.threadId === rootMessageId) replies.push(row);
    }
    const loadedIds = new Set<string>(root ? [root.id, ...replies.map((r) => r.id)] : []);
    const externalReplyIds = root
      ? [...new Set([root, ...replies].map((m) => m.replyToId).filter((id): id is string => Boolean(id && !loadedIds.has(id))))]
      : [];
    const quotedMessages = externalReplyIds.length > 0
      ? ((await this.prisma.message.findMany({
          where: { channelId, id: { in: externalReplyIds }, deletedAt: null },
        })) as unknown as MessageTableRow[])
      : [];
    return { root, replies, pinnedIds: pinRows.map((p) => p.messageId), reactionRows, quotedMessages };
  }

  async markThreadRead(
    channelId: string,
    rootMessageId: string,
    userId: string,
    now: Date,
  ): Promise<void> {
    await this.prisma.$executeRaw(Prisma.sql`
      INSERT INTO thread_reads (channel_id, root_message_id, user_id, last_read_at)
      VALUES (${channelId}::uuid, ${rootMessageId}::uuid, ${userId}, ${now})
      ON CONFLICT (root_message_id, user_id)
      DO UPDATE SET last_read_at = GREATEST(thread_reads.last_read_at, EXCLUDED.last_read_at)
    `);
  }

  async getReactionsForMessages(messageIds: string[]): Promise<MessageReactionRow[]> {
    if (messageIds.length === 0) return [];
    const rows = await this.prisma.messageReaction.findMany({
      where: { messageId: { in: messageIds } },
      orderBy: { createdAt: 'asc' },
    });
    return rows as unknown as MessageReactionRow[];
  }

  async loadRootMessageEnrichments(params: {
    channelId: string;
    rootIds: string[];
    userId?: string;
    previewContentMaxChars: number;
    previewLimit: number;
  }) {
    const { channelId, rootIds, userId, previewContentMaxChars, previewLimit } = params;
    const rootIdList = Prisma.join(rootIds.map((id) => Prisma.sql`${id}::uuid`));
    const contentLen = previewContentMaxChars + 1;

    const [rawReplyRows, reactionRows, pinRows, unreadReplyRows] = await Promise.all([
      this.prisma.$queryRaw<LateralReplyRawRow[]>(Prisma.sql`
        SELECT
          tc.thread_id AS "threadId",
          tc.reply_count AS "replyCount",
          lr.id,
          lr.channel_id AS "channelId",
          lr.reply_to_id AS "replyToId",
          lr.sender_user_id AS "senderUserId",
          lr.sender_agent_id AS "senderAgentId",
          lr.content,
          lr.card,
          lr.attachments,
          lr.botmux_session_id AS "botmuxSessionId",
          lr.created_at AS "createdAt",
          lr.updated_at AS "updatedAt",
          lr.deleted_at AS "deletedAt"
        FROM (
          SELECT thread_id, count(*)::int AS reply_count
          FROM messages
          WHERE channel_id = ${channelId}::uuid
            AND thread_id IN (${rootIdList})
            AND deleted_at IS NULL
          GROUP BY thread_id
        ) AS tc
        INNER JOIN LATERAL (
          SELECT
            id,
            channel_id,
            thread_id,
            reply_to_id,
            sender_user_id,
            sender_agent_id,
            left(content, ${contentLen}) AS content,
            CASE
              WHEN card ? 'progress' AND jsonb_typeof(card->'progress') = 'object'
              THEN jsonb_set(card, '{progress,steps}', '[]'::jsonb, true)
              ELSE card
            END AS card,
            attachments,
            botmux_session_id,
            created_at,
            updated_at,
            deleted_at
          FROM messages
          WHERE channel_id = ${channelId}::uuid
            AND thread_id = tc.thread_id
            AND deleted_at IS NULL
          ORDER BY created_at DESC, id DESC
          LIMIT ${previewLimit}
        ) AS lr ON true
        ORDER BY lr.created_at ASC, lr.id ASC
      `),
      this.getReactionsForMessages(rootIds),
      this.prisma.messagePin.findMany({
        where: { channelId, messageId: { in: rootIds } },
        select: { messageId: true },
      }),
      userId
        ? this.prisma.$queryRaw<UnreadReplySummaryRow[]>(Prisma.sql`
            SELECT
              m.thread_id AS "threadId",
              count(*)::int AS "unreadCount",
              (array_agg(m.id ORDER BY m.created_at ASC, m.id ASC))[1] AS "firstUnreadId"
            FROM messages m
            LEFT JOIN thread_reads tr
              ON tr.root_message_id = m.thread_id AND tr.user_id = ${userId}
            LEFT JOIN channel_reads cr
              ON cr.channel_id = m.channel_id AND cr.user_id = ${userId}
            WHERE m.channel_id = ${channelId}::uuid
              AND m.thread_id IN (${rootIdList})
              AND m.deleted_at IS NULL
              AND (m.sender_user_id IS NULL OR m.sender_user_id <> ${userId})
              AND (
                COALESCE(tr.last_read_at, cr.last_read_at) IS NULL
                OR m.activity_at > COALESCE(tr.last_read_at, cr.last_read_at)
              )
            GROUP BY m.thread_id
          `)
        : Promise.resolve([]),
    ]);

    const replyRows: ReplyPreviewRow[] = rawReplyRows.map((r) => ({
      threadId: r.threadId,
      replyCount: Number(r.replyCount),
      reply: {
        id: r.id,
        channelId: r.channelId,
        threadId: r.threadId,
        replyToId: r.replyToId,
        senderUserId: r.senderUserId,
        senderAgentId: r.senderAgentId,
        content: r.content,
        card: r.card,
        attachments: r.attachments,
        botmuxSessionId: r.botmuxSessionId,
        createdAt: r.createdAt,
        updatedAt: r.updatedAt,
        deletedAt: r.deletedAt,
      },
    }));

    return {
      replyRows,
      reactionRows,
      pinnedIds: pinRows.map((p) => p.messageId),
      unreadReplyRows: unreadReplyRows.map((u) => ({
        threadId: u.threadId,
        unreadCount: Number(u.unreadCount),
        firstUnreadId: u.firstUnreadId ?? null,
      })),
    };
  }
}
