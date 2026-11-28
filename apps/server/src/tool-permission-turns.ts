import { and, agentProfiles, channels, eq, inArray, isNull, messages, sql, type ChatDb } from '@buzz-botmux/db';
import { channelAccessCondition } from './channel-access';

// Permission cards are tied to the local agent's owner and its still-running reply.
export function toolPermissionTurns(db: ChatDb, ids: string[], viewerId?: string, orgId?: string | null) {
  return db.select({
    messageId: messages.id, agentId: agentProfiles.agentId, ownerId: agentProfiles.ownerUserId,
    channelId: channels.id, threadId: messages.threadId, organizationId: channels.organizationId,
    title: messages.card,
  }).from(messages)
    .innerJoin(agentProfiles, eq(agentProfiles.agentId, messages.senderAgentId))
    .innerJoin(channels, eq(channels.id, messages.channelId))
    .where(and(
      inArray(messages.id, ids), isNull(messages.deletedAt),
      sql`${messages.card}->>'status' = 'running'`,
      viewerId ? eq(agentProfiles.ownerUserId, viewerId) : undefined,
      viewerId ? channelAccessCondition(viewerId) : undefined,
      orgId ? eq(channels.organizationId, orgId) : undefined,
    ));
}
