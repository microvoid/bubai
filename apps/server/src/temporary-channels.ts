import { and, channels, eq, sql, type ChatDb } from '@buzz-botmux/db';

export function archiveExpiredChannels(db: ChatDb) {
  return db.update(channels).set({ archived: true })
    .where(and(eq(channels.archived, false), sql`${channels.expiresAt} <= now()`)).returning();
}
