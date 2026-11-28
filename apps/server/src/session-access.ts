import { and, botmuxBindings, channels, eq, inArray, messages, sql, type ChatDb } from '@buzz-botmux/db';
import { channelAccessCondition } from './channel-access';

/** A terminal contains the whole session, including messages from earlier channel bindings. */
export async function sessionChannelAccess(
  db: ChatDb,
  sessionIds: string[],
  organizationId: string | null | undefined,
  viewerId: string | null | undefined,
) {
  const access = new Map<string, boolean>();
  if (!sessionIds.length) return access;
  const visible = sql<boolean>`coalesce(${and(
    organizationId ? eq(channels.organizationId, organizationId) : undefined,
    channelAccessCondition(viewerId),
  )}, false)`;
  const [bindings, records] = await Promise.all([
    db.selectDistinct({ sessionId: botmuxBindings.sessionId, visible }).from(botmuxBindings)
      .innerJoin(channels, eq(channels.id, botmuxBindings.channelId)).where(inArray(botmuxBindings.sessionId, sessionIds)),
    db.selectDistinct({ sessionId: messages.botmuxSessionId, visible }).from(messages)
      .innerJoin(channels, eq(channels.id, messages.channelId)).where(inArray(messages.botmuxSessionId, sessionIds)),
  ]);
  for (const row of [...bindings, ...records]) {
    if (row.sessionId) access.set(row.sessionId, (access.get(row.sessionId) ?? true) && row.visible);
  }
  return access;
}
