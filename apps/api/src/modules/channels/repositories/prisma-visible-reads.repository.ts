import { Inject, Injectable } from '@nestjs/common';
import { Prisma, type ChatPrismaClient } from '@bubai/db';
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

@Injectable()
export class PrismaVisibleReadsRepository implements VisibleReadsRepository {
  constructor(@Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient) {}

  async acknowledgeVisibleRoots(
    channelId: string,
    userId: string,
    batch: readonly VisibleRoot[],
  ): Promise<string[]> {
    if (!batch.length) return [];
    const rows = await this.prisma.$queryRaw<{ id: string }[]>(Prisma.sql`
      WITH visible AS (
        SELECT DISTINCT m.id AS id, m.activity_at AS activity_at
        FROM messages m
        JOIN jsonb_to_recordset(${JSON.stringify(batch)}::jsonb) AS seen(id uuid, "activityAt" bigint)
          ON seen.id = m.id
        WHERE m.channel_id = ${channelId}::uuid AND m.thread_id IS NULL
          AND m.deleted_at IS NULL AND m.sender_user_id IS DISTINCT FROM ${userId}
          AND floor(extract(epoch FROM m.activity_at) * 1000)::bigint = seen."activityAt"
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
        WITH target_channels AS (
          SELECT
            cid,
            COALESCE(cr.last_read_at, '-infinity'::timestamptz) AS last_read_at
          FROM unnest(ARRAY[${channelIdList}]) AS cid
          LEFT JOIN channel_reads cr
            ON cr.channel_id = cid AND cr.user_id = ${userId}
        ),
        unread_roots AS (
          SELECT
            m.channel_id,
            m.id,
            m.created_at,
            m.content
          FROM target_channels tc
          CROSS JOIN LATERAL (
            SELECT m.channel_id, m.id, m.created_at, m.content
            FROM messages m
            WHERE m.channel_id = tc.cid
              AND m.thread_id IS NULL
              AND m.deleted_at IS NULL
              AND m.activity_at > tc.last_read_at
              AND (m.sender_user_id IS NULL OR m.sender_user_id <> ${userId})
              AND NOT EXISTS (
                SELECT 1 FROM visible_root_reads vrr
                WHERE vrr.message_id = m.id
                  AND vrr.user_id = ${userId}
                  AND vrr.activity_at >= m.activity_at
              )
          ) m
        ),
        first_unread AS (
          SELECT DISTINCT ON (channel_id)
            channel_id,
            id AS first_unread_id
          FROM unread_roots
          ORDER BY channel_id, created_at ASC, id ASC
        )
        SELECT
          u.channel_id AS "channelId",
          count(*)::int AS "rawUnread",
          f.first_unread_id AS "firstUnreadMessageId",
          count(*) FILTER (WHERE u.content ~* ${mentionRegex})::int AS "mentionCount"
        FROM unread_roots u
        LEFT JOIN first_unread f ON f.channel_id = u.channel_id
        GROUP BY u.channel_id, f.first_unread_id
      `),
      this.prisma.$queryRaw<UnreadReplyRow[]>(Prisma.sql`
        WITH target_channels AS (
          SELECT
            cid,
            COALESCE(cr.last_read_at, '-infinity'::timestamptz) AS channel_last_read_at,
            LEAST(
              COALESCE(cr.last_read_at, '-infinity'::timestamptz),
              COALESCE(tr_min.min_last_read_at, 'infinity'::timestamptz)
            ) AS floor_at
          FROM unnest(ARRAY[${channelIdList}]) AS cid
          LEFT JOIN channel_reads cr
            ON cr.channel_id = cid AND cr.user_id = ${userId}
          LEFT JOIN LATERAL (
            SELECT min(tr.last_read_at) AS min_last_read_at
            FROM thread_reads tr
            WHERE tr.user_id = ${userId} AND tr.channel_id = cid
          ) tr_min ON true
        )
        SELECT
          m.channel_id AS "channelId",
          count(*)::int AS "threadUnreadCount",
          count(*) FILTER (WHERE m.content ~* ${mentionRegex})::int AS "mentionCount"
        FROM target_channels tc
        CROSS JOIN LATERAL (
          SELECT m.channel_id, m.content
          FROM messages m
          LEFT JOIN thread_reads tr
            ON tr.root_message_id = m.thread_id AND tr.user_id = ${userId}
          WHERE m.channel_id = tc.cid
            AND m.thread_id IS NOT NULL
            AND m.deleted_at IS NULL
            AND m.activity_at > tc.floor_at
            AND (m.sender_user_id IS NULL OR m.sender_user_id <> ${userId})
            AND m.activity_at > COALESCE(tr.last_read_at, tc.channel_last_read_at)
        ) m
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
