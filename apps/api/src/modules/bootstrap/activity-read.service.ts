import { Inject, Injectable } from '@nestjs/common';
import { and, channels, eq, messages, sql, type ChatDb } from '@buzz-botmux/db';
import { DRIZZLE_DB } from '../../common/constants/injection-tokens.js';
import { ChannelAccessPolicy } from '../channels/policies/channel-access.policy.js';
import { VisibleReadsService } from '../channels/services/visible-reads.service.js';

export type ActivityReadMark = {
  scope: string;
  grouped: boolean;
  through: string | Date;
  unread: boolean;
};

@Injectable()
export class ActivityReadService {
  constructor(
    @Inject(DRIZZLE_DB) private readonly db: ChatDb,
    private readonly channelAccess: ChannelAccessPolicy,
    private readonly visibleReads: VisibleReadsService,
  ) {}

  async loadActivityMarks(userId: string): Promise<Map<string, ActivityReadMark>> {
    const { rows } = await this.db.execute<ActivityReadMark>(
      sql`SELECT scope, grouped, through, unread FROM activity_read_marks WHERE user_id = ${userId}`,
    );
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
    const [row] = await this.db
      .select({ threadId: messages.threadId, activity: this.visibleReads.messageActivityAt })
      .from(messages)
      .innerJoin(channels, eq(channels.id, messages.channelId))
      .where(
        and(
          eq(messages.id, messageId),
          eq(messages.channelId, channelId),
          sql`${messages.deletedAt} IS NULL`,
          this.channelAccess.channelAccessCondition(userId),
        ),
      )
      .limit(1);
    if (!row || (grouped && !row.threadId) || new Date(row.activity).getTime() !== activityMs) {
      return false;
    }
    const scope = (grouped ? row.threadId : messageId)!;
    const through = new Date(activityMs).toISOString();
    await this.db.transaction(async (tx) => {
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
        await this.visibleReads.acknowledgeVisibleRoots(
          channelId,
          userId,
          [{ id: messageId, activityAt: activityMs }],
          tx,
        );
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
