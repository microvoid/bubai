import { Inject, Injectable } from '@nestjs/common';
import { Prisma, type ChatDb, type ChatPrismaClient } from '@buzz-botmux/db';
import { PRISMA_CLIENT } from '../../../common/constants/injection-tokens.js';
import type { ChannelUnreadSummary, VisibleRoot } from '../services/visible-reads.service.js';
import type { VisibleReadsRepository } from './visible-reads.repository.interface.js';

interface UnreadRootRow {
  channelId: string;
  rawUnread: number;
  firstUnreadMessageId: string | null;
  mentionCount: number;
}

interface UnreadReplyRow {
  channelId: string;
  threadUnreadCount: number;
  mentionCount: number;
}

const MESSAGE_ACTIVITY_AT = Prisma.sql`CASE WHEN m.card->>'status' = 'completed'
  THEN COALESCE(m.updated_at, m.created_at) ELSE m.created_at END`;

@Injectable()
export class PrismaVisibleReadsRepository implements VisibleReadsRepository {
  constructor(@Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient) {}

  async acknowledgeVisibleRoots(
    channelId: string,
    userId: string,
    batch: readonly VisibleRoot[],
    _tx?: Pick<ChatDb, 'execute'>,
  ): Promise<string[]> {
    if (!batch.length) return [];
    const rows = await this.prisma.$queryRaw<{ id: string }[]>(Prisma.sql`
      WITH visible AS (
        SELECT DISTINCT m.id AS id, ${MESSAGE_ACTIVITY_AT} AS activity_at
        FROM messages m
        JOIN jsonb_to_recordset(${JSON.stringify(batch)}::jsonb) AS seen(id uuid, "activityAt" bigint)
          ON seen.id = m.id
        WHERE m.channel_id = ${channelId}::uuid AND m.thread_id IS NULL
          AND m.deleted_at IS NULL AND m.sender_user_id IS DISTINCT FROM ${userId}
          AND floor(extract(epoch FROM ${MESSAGE_ACTIVITY_AT}) * 1000)::bigint = seen."activityAt"
      ), receipts AS (
        INSERT INTO visible_root_reads (message_id, user_id, activity_at)
        SELECT id, ${userId}, activity_at FROM visible
        WHERE NOT EXISTS (
          SELECT 1 FROM channel_reads cr WHERE cr.channel_id = ${channelId}::uuid
            AND cr.user_id = ${userId} AND cr.last_read_at >= visible.activity_at
        )
        ORDER BY id
        ON CONFLICT (message_id, user_id) DO UPDATE SET activity_at = excluded.activity_at
          WHERE visible_root_reads.activity_at < excluded.activity_at
      ), clear_marker AS (
        UPDATE channel_reads SET marked_unread = false WHERE channel_id = ${channelId}::uuid
          AND user_id = ${userId} AND marked_unread AND EXISTS (SELECT 1 FROM visible)
      )
      SELECT id FROM visible
    `);
    return rows.map((row) => row.id);
  }

  async batchChannelUnreadCounts(
    channelIds: string[],
    userId: string,
    mentionRegex: string,
  ): Promise<Map<string, ChannelUnreadSummary>> {
    const result = new Map<string, ChannelUnreadSummary>();
    if (channelIds.length === 0) return result;
    const channelIdList = Prisma.join(channelIds.map((id) => Prisma.sql`${id}::uuid`));

    const [unreadRootAgg, unreadReplyAgg] = await Promise.all([
      this.prisma.$queryRaw<UnreadRootRow[]>(Prisma.sql`
        SELECT
          m.channel_id AS "channelId",
          count(*)::int AS "rawUnread",
          (array_agg(m.id ORDER BY m.created_at ASC, m.id ASC))[1] AS "firstUnreadMessageId",
          count(*) FILTER (WHERE m.content ~* ${mentionRegex})::int AS "mentionCount"
        FROM messages m
        WHERE m.channel_id IN (${channelIdList})
          AND m.deleted_at IS NULL
          AND (m.sender_user_id IS NULL OR m.sender_user_id <> ${userId})
          AND m.thread_id IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM channel_reads cr
            WHERE cr.channel_id = m.channel_id
              AND cr.user_id = ${userId}
              AND cr.last_read_at >= ${MESSAGE_ACTIVITY_AT}
          )
          AND NOT EXISTS (
            SELECT 1 FROM visible_root_reads vrr
            WHERE vrr.message_id = m.id
              AND vrr.user_id = ${userId}
              AND vrr.activity_at >= ${MESSAGE_ACTIVITY_AT}
          )
        GROUP BY m.channel_id
      `),
      this.prisma.$queryRaw<UnreadReplyRow[]>(Prisma.sql`
        SELECT
          m.channel_id AS "channelId",
          count(*)::int AS "threadUnreadCount",
          count(*) FILTER (WHERE m.content ~* ${mentionRegex})::int AS "mentionCount"
        FROM messages m
        LEFT JOIN thread_reads tr
          ON tr.root_message_id = m.thread_id AND tr.user_id = ${userId}
        LEFT JOIN channel_reads cr
          ON cr.channel_id = m.channel_id AND cr.user_id = ${userId}
        WHERE m.channel_id IN (${channelIdList})
          AND m.deleted_at IS NULL
          AND (m.sender_user_id IS NULL OR m.sender_user_id <> ${userId})
          AND m.thread_id IS NOT NULL
          AND ${MESSAGE_ACTIVITY_AT} > COALESCE(tr.last_read_at, cr.last_read_at, '-infinity'::timestamptz)
        GROUP BY m.channel_id
      `),
    ]);

    const getBucket = (channelId: string) => {
      let bucket = result.get(channelId);
      if (!bucket) {
        bucket = { rawUnread: 0, mentionCount: 0, threadUnreadCount: 0 };
        result.set(channelId, bucket);
      }
      return bucket;
    };
    for (const row of unreadRootAgg) {
      const bucket = getBucket(row.channelId);
      bucket.rawUnread = Number(row.rawUnread);
      bucket.firstUnreadMessageId = row.firstUnreadMessageId ?? undefined;
      bucket.mentionCount += Number(row.mentionCount);
    }
    for (const row of unreadReplyAgg) {
      const bucket = getBucket(row.channelId);
      bucket.threadUnreadCount = Number(row.threadUnreadCount);
      bucket.mentionCount += Number(row.mentionCount);
    }
    return result;
  }
}
