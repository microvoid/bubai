import { and, channels, eq, messages, sql, type ChatDb } from '@buzz-botmux/db';
import { channelAccessCondition } from './channel-access';
import { acknowledgeVisibleRoots, messageActivityAt } from './visible-reads';

type Mark = { scope: string; grouped: boolean; through: string | Date; unread: boolean };

export async function loadActivityMarks(db: ChatDb, userId: string) {
  const { rows } = await db.execute<Mark>(sql`SELECT scope, grouped, through, unread FROM activity_read_marks WHERE user_id = ${userId}`);
  return new Map(rows.map(row => [(row.grouped ? 'thread:' : 'message:') + row.scope, row]));
}

export async function setActivityRead(db: ChatDb, channelId: string, userId: string, messageId: string,
  grouped: boolean, unread: boolean, activityMs: number) {
  const [row] = await db.select({ threadId: messages.threadId, activity: messageActivityAt }).from(messages)
    .innerJoin(channels, eq(channels.id, messages.channelId))
    .where(and(eq(messages.id, messageId), eq(messages.channelId, channelId),
      sql`${messages.deletedAt} IS NULL`, channelAccessCondition(userId))).limit(1);
  if (!row || (grouped && !row.threadId) || new Date(row.activity).getTime() !== activityMs) return false;
  const scope = (grouped ? row.threadId : messageId)!;
  const through = new Date(activityMs).toISOString();
  await db.transaction(async tx => {
    await tx.execute(sql`INSERT INTO activity_read_marks (user_id, scope, grouped, through, unread)
      VALUES (${userId}, ${scope}::uuid, ${grouped}, ${through}::timestamptz, ${unread})
      ON CONFLICT (user_id, scope, grouped) DO UPDATE SET through=excluded.through, unread=excluded.unread
      WHERE activity_read_marks.through <= excluded.through`);
    if (unread) return;
    if (grouped && row.threadId) {
      await tx.execute(sql`INSERT INTO thread_reads (user_id, channel_id, root_message_id, last_read_at)
        VALUES (${userId}, ${channelId}::uuid, ${row.threadId}::uuid, ${through}::timestamptz)
        ON CONFLICT (root_message_id,user_id) DO UPDATE SET last_read_at=greatest(thread_reads.last_read_at,excluded.last_read_at)`);
    } else if (!row.threadId) {
      await acknowledgeVisibleRoots(tx, channelId, userId, [{id:messageId, activityAt:activityMs}]);
    }
  });
  return true;
}

export function markedActivityCount(mark: Mark | undefined, at: number, natural: number) {
  return mark && new Date(mark.through).getTime() >= at ? (mark.unread ? Math.max(1, natural) : 0) : natural;
}
