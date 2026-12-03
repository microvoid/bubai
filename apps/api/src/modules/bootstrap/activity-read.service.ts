import { Inject, Injectable } from '@nestjs/common';
import { Prisma, type ChatPrismaClient } from '@buzz-botmux/db';
import { PRISMA_CLIENT } from '../../common/constants/injection-tokens.js';

export type ActivityReadMark = {
  scope: string;
  grouped: boolean;
  through: string | Date;
  unread: boolean;
};

const MESSAGE_ACTIVITY_AT = Prisma.sql`CASE WHEN m.card->>'status' = 'completed'
  THEN COALESCE(m.updated_at, m.created_at) ELSE m.created_at END`;

@Injectable()
export class ActivityReadService {
  constructor(@Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient) {}

  async loadActivityMarks(userId: string): Promise<Map<string, ActivityReadMark>> {
    const rows = await this.prisma.activityReadMark.findMany({
      where: { userId },
      select: { scope: true, grouped: true, through: true, unread: true },
    });
    return new Map(rows.map((row) => [(row.grouped ? 'thread:' : 'message:') + row.scope, row]));
  }

  async setActivityRead(
    channelId: string,
    userId: string,
    messageId: string,
    grouped: boolean,
    unread: boolean,
    activityMs: number,
  ): Promise<boolean> {
    const rows = await this.prisma.$queryRaw<
      Array<{ threadId: string | null; activity: Date }>
    >(Prisma.sql`
      SELECT
        m.thread_id AS "threadId",
        ${MESSAGE_ACTIVITY_AT} AS "activity"
      FROM messages m
      INNER JOIN channels c ON c.id = m.channel_id
      WHERE m.id = ${messageId}::uuid
        AND m.channel_id = ${channelId}::uuid
        AND m.deleted_at IS NULL
        AND (
          (c.kind <> 'dm' AND c.visibility <> 'private')
          OR c.created_by_user_id = ${userId}
          OR EXISTS (SELECT 1 FROM channel_members cm WHERE cm.channel_id = c.id AND cm.user_id = ${userId})
          OR (c.kind = 'dm' AND ('u:' || ${userId}) = ANY(string_to_array(c.dm_key, '|')))
        )
      LIMIT 1
    `);
    const row = rows[0];
    if (!row || (grouped && !row.threadId) || new Date(row.activity).getTime() !== activityMs) {
      return false;
    }
    const scope = (grouped ? row.threadId : messageId)!;
    const through = new Date(activityMs);
    await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw(Prisma.sql`
        INSERT INTO activity_read_marks (user_id, scope, grouped, through, unread)
        VALUES (${userId}, ${scope}::uuid, ${grouped}, ${through}, ${unread})
        ON CONFLICT (user_id, scope, grouped) DO UPDATE
          SET through = EXCLUDED.through, unread = EXCLUDED.unread
          WHERE activity_read_marks.through <= EXCLUDED.through
      `);
      if (unread) return;
      if (grouped && row.threadId) {
        await tx.$executeRaw(Prisma.sql`
          INSERT INTO thread_reads (user_id, channel_id, root_message_id, last_read_at)
          VALUES (${userId}, ${channelId}::uuid, ${row.threadId}::uuid, ${through})
          ON CONFLICT (root_message_id, user_id)
          DO UPDATE SET last_read_at = GREATEST(thread_reads.last_read_at, EXCLUDED.last_read_at)
        `);
      } else if (!row.threadId) {
        const batch = JSON.stringify([{ id: messageId, activityAt: activityMs }]);
        await tx.$executeRaw(Prisma.sql`
          WITH visible AS (
            SELECT DISTINCT m.id AS id, ${MESSAGE_ACTIVITY_AT} AS activity_at
            FROM messages m
            JOIN jsonb_to_recordset(${batch}::jsonb) AS seen(id uuid, "activityAt" bigint)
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
            ON CONFLICT (message_id, user_id) DO UPDATE SET activity_at = EXCLUDED.activity_at
              WHERE visible_root_reads.activity_at < EXCLUDED.activity_at
          )
          UPDATE channel_reads SET marked_unread = false
          WHERE channel_id = ${channelId}::uuid AND user_id = ${userId}
            AND marked_unread AND EXISTS (SELECT 1 FROM visible)
        `);
      }
    });
    return true;
  }

  markedActivityCount(mark: ActivityReadMark | undefined, at: number, natural: number): number {
    return mark && new Date(mark.through).getTime() >= at
      ? mark.unread
        ? Math.max(1, natural)
        : 0
      : natural;
  }
}
