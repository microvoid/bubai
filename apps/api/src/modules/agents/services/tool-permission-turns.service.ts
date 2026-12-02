import { Inject, Injectable } from '@nestjs/common';
import {
  agentProfiles,
  and,
  channels,
  eq,
  inArray,
  isNull,
  messages,
  sql,
  type ChatDb,
} from '@buzz-botmux/db';
import { DRIZZLE_DB } from '../../../common/constants/injection-tokens.js';
import { ChannelAccessPolicy } from '../../channels/policies/channel-access.policy.js';

@Injectable()
export class ToolPermissionTurnsService {
  constructor(
    @Inject(DRIZZLE_DB) private readonly db: ChatDb,
    private readonly channelAccess: ChannelAccessPolicy,
  ) {}

  findRunningPermissionTurns(ids: string[], viewerId?: string, orgId?: string | null) {
    return this.db
      .select({
        messageId: messages.id,
        agentId: agentProfiles.agentId,
        ownerId: agentProfiles.ownerUserId,
        channelId: channels.id,
        threadId: messages.threadId,
        organizationId: channels.organizationId,
        title: messages.card,
      })
      .from(messages)
      .innerJoin(agentProfiles, eq(agentProfiles.agentId, messages.senderAgentId))
      .innerJoin(channels, eq(channels.id, messages.channelId))
      .where(
        and(
          inArray(messages.id, ids),
          isNull(messages.deletedAt),
          sql`${messages.card}->>'status' = 'running'`,
          viewerId ? eq(agentProfiles.ownerUserId, viewerId) : undefined,
          viewerId ? this.channelAccess.channelAccessCondition(viewerId) : undefined,
          orgId ? eq(channels.organizationId, orgId) : undefined,
        ),
      );
  }
}
