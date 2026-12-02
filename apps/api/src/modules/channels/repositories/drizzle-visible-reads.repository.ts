import { Inject, Injectable } from '@nestjs/common';
import {
  and,
  channelReads,
  eq,
  inArray,
  isNotNull,
  isNull,
  messages,
  sql,
  threadReads,
  visibleRootReads,
  type ChatDb,
} from '@buzz-botmux/db';
import { DRIZZLE_DB } from '../../../common/constants/injection-tokens.js';
import type { ChannelUnreadSummary, VisibleRoot } from '../services/visible-reads.service.js';
import type { VisibleReadsRepository } from './visible-reads.repository.interface.js';

@Injectable()
export class DrizzleVisibleReadsRepository implements VisibleReadsRepository {
  private readonly messageActivityAt = sql<Date>`CASE WHEN ${messages.card}->>'status' = 'completed'
    THEN COALESCE(${messages.updatedAt}, ${messages.createdAt}) ELSE ${messages.createdAt} END`;

  constructor(@Inject(DRIZZLE_DB) private readonly db: ChatDb) {}

  private unreadRootCondition(userId: string) {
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
    if (!batch.length) return [];
    const executor = tx ?? this.db;
    const result = await executor.execute<{ id: string }>(sql`
      WITH visible AS (
        SELECT DISTINCT ${messages.id} AS id, ${this.messageActivityAt} AS activity_at
        FROM ${messages}
        JOIN jsonb_to_recordset(${JSON.stringify(batch)}::jsonb) AS seen(id uuid, "activityAt" bigint)
          ON seen.id = ${messages.id}
        WHERE ${messages.channelId} = ${channelId} AND ${messages.threadId} IS NULL
          AND ${messages.deletedAt} IS NULL AND ${messages.senderUserId} IS DISTINCT FROM ${userId}
          AND floor(extract(epoch FROM ${this.messageActivityAt}) * 1000)::bigint = seen."activityAt"
      ), receipts AS (
        INSERT INTO ${visibleRootReads} (message_id, user_id, activity_at)
        SELECT id, ${userId}, activity_at FROM visible
        WHERE NOT EXISTS (
          SELECT 1 FROM ${channelReads} WHERE ${channelReads.channelId} = ${channelId}
            AND ${channelReads.userId} = ${userId} AND ${channelReads.lastReadAt} >= visible.activity_at
        )
        ORDER BY id
        ON CONFLICT (message_id, user_id) DO UPDATE SET activity_at = excluded.activity_at
          WHERE ${visibleRootReads.activityAt} < excluded.activity_at
      ), clear_marker AS (
        UPDATE ${channelReads} SET marked_unread = false WHERE ${channelReads.channelId} = ${channelId}
          AND ${channelReads.userId} = ${userId} AND ${channelReads.markedUnread} AND EXISTS (SELECT 1 FROM visible)
      )
      SELECT id FROM visible
    `);
    return result.rows.map((row) => row.id);
  }

  async batchChannelUnreadCounts(
    channelIds: string[],
    userId: string,
    mentionRegex: string,
  ): Promise<Map<string, ChannelUnreadSummary>> {
    const result = new Map<string, ChannelUnreadSummary>();
    if (channelIds.length === 0) return result;
    const unreadBaseCondition = and(
      inArray(messages.channelId, channelIds),
      isNull(messages.deletedAt),
      sql`(${messages.senderUserId} IS NULL OR ${messages.senderUserId} <> ${userId})`,
    );
    const [unreadRootAgg, unreadReplyAgg] = await Promise.all([
      this.db
        .select({
          channelId: messages.channelId,
          rawUnread: sql<number>`count(*)::int`,
          firstUnreadMessageId: sql<string>`(array_agg(${messages.id} ORDER BY ${messages.createdAt} ASC, ${messages.id} ASC))[1]`,
          mentionCount: sql<number>`count(*) FILTER (WHERE ${messages.content} ~* ${mentionRegex})::int`,
        })
        .from(messages)
        .where(and(unreadBaseCondition, isNull(messages.threadId), this.unreadRootCondition(userId)))
        .groupBy(messages.channelId),
      this.db
        .select({
          channelId: messages.channelId,
          threadUnreadCount: sql<number>`count(*)::int`,
          mentionCount: sql<number>`count(*) FILTER (WHERE ${messages.content} ~* ${mentionRegex})::int`,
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
            unreadBaseCondition,
            isNotNull(messages.threadId),
            sql`${this.messageActivityAt} > COALESCE(${threadReads.lastReadAt}, ${channelReads.lastReadAt}, '-infinity'::timestamptz)`,
          ),
        )
        .groupBy(messages.channelId),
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
      bucket.rawUnread = row.rawUnread;
      bucket.firstUnreadMessageId = row.firstUnreadMessageId;
      bucket.mentionCount += row.mentionCount;
    }
    for (const row of unreadReplyAgg) {
      const bucket = getBucket(row.channelId);
      bucket.threadUnreadCount = row.threadUnreadCount;
      bucket.mentionCount += row.mentionCount;
    }
    return result;
  }
}
