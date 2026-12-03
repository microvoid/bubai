import { Inject, Injectable } from '@nestjs/common';
import { Prisma, type ChatPrismaClient, type MessageCardData } from '@buzz-botmux/db';
import { PRISMA_CLIENT } from '../../../common/constants/injection-tokens.js';

export interface RunningPermissionTurnRow {
  messageId: string;
  agentId: string;
  ownerId: string | null;
  channelId: string;
  threadId: string | null;
  organizationId: string | null;
  title: MessageCardData | null;
}

@Injectable()
export class ToolPermissionTurnsService {
  constructor(@Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient) {}

  findRunningPermissionTurns(
    ids: string[],
    viewerId?: string,
    orgId?: string | null,
  ): Promise<RunningPermissionTurnRow[]> {
    if (ids.length === 0) return Promise.resolve([]);
    const idList = Prisma.join(ids.map((id) => Prisma.sql`${id}::uuid`));
    return this.prisma.$queryRaw<RunningPermissionTurnRow[]>(Prisma.sql`
      SELECT
        m.id AS "messageId",
        ap.agent_id AS "agentId",
        ap.owner_user_id AS "ownerId",
        c.id AS "channelId",
        m.thread_id AS "threadId",
        c.organization_id AS "organizationId",
        m.card AS "title"
      FROM messages m
      INNER JOIN agent_profiles ap ON ap.agent_id = m.sender_agent_id
      INNER JOIN channels c ON c.id = m.channel_id
      WHERE m.id IN (${idList})
        AND m.deleted_at IS NULL
        AND m.card->>'status' = 'running'
        ${viewerId ? Prisma.sql`AND ap.owner_user_id = ${viewerId}` : Prisma.empty}
        ${
          viewerId
            ? Prisma.sql`AND (
                (c.kind <> 'dm' AND c.visibility <> 'private')
                OR c.created_by_user_id = ${viewerId}
                OR EXISTS (SELECT 1 FROM channel_members cm WHERE cm.channel_id = c.id AND cm.user_id = ${viewerId})
                OR (c.kind = 'dm' AND ('u:' || ${viewerId}) = ANY(string_to_array(c.dm_key, '|')))
              )`
            : Prisma.empty
        }
        ${orgId ? Prisma.sql`AND c.organization_id = ${orgId}` : Prisma.empty}
    `);
  }
}
