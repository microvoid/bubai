import { channelReads, messages, sql, visibleRootReads, type ChatDb } from '@buzz-botmux/db';

export const messageActivityAt = sql<Date>`CASE WHEN ${messages.card}->>'status' = 'completed'
  THEN COALESCE(${messages.updatedAt}, ${messages.createdAt}) ELSE ${messages.createdAt} END`;

export function unreadRootCondition(userId: string) {
  return sql`NOT EXISTS (
    SELECT 1 FROM ${channelReads} WHERE ${channelReads.channelId} = ${messages.channelId}
      AND ${channelReads.userId} = ${userId} AND ${channelReads.lastReadAt} >= ${messageActivityAt}
  ) AND NOT EXISTS (
    SELECT 1 FROM ${visibleRootReads} WHERE ${visibleRootReads.messageId} = ${messages.id}
      AND ${visibleRootReads.userId} = ${userId} AND ${visibleRootReads.activityAt} >= ${messageActivityAt}
  )`;
}

export interface VisibleRoot {
  id: string;
  activityAt: number;
}

export async function acknowledgeVisibleRoots(db: ChatDb, channelId: string, userId: string, batch: readonly VisibleRoot[]) {
  if (!batch.length) return [];
  // Resolve the version on the server. A receipt for a running card cannot
  // acknowledge its later completion, including a replay after reconnect.
  const result = await db.execute<{ id: string }>(sql`
    WITH visible AS (
      SELECT DISTINCT ${messages.id} AS id, ${messageActivityAt} AS activity_at
      FROM ${messages}
      JOIN jsonb_to_recordset(${JSON.stringify(batch)}::jsonb) AS seen(id uuid, "activityAt" bigint)
        ON seen.id = ${messages.id}
      WHERE ${messages.channelId} = ${channelId} AND ${messages.threadId} IS NULL
        AND ${messages.deletedAt} IS NULL AND ${messages.senderUserId} IS DISTINCT FROM ${userId}
        AND floor(extract(epoch FROM ${messageActivityAt}) * 1000)::bigint = seen."activityAt"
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
  return result.rows.map(row => row.id);
}
