import { ForbiddenException, Inject, Injectable } from '@nestjs/common';
import { Prisma, type ChatPrismaClient } from '@bubai/db';
import { WorkspaceAccessPolicy } from '../../auth/workspace-access.policy.js';
import { PRISMA_CLIENT } from '../../common/constants/injection-tokens.js';
import { ChannelAccessPolicy } from '../channels/policies/channel-access.policy.js';
import { MessageMapper, type MessageDisplayRow } from '../messages/mappers/message.mapper.js';

@Injectable()
export class SearchService {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    private readonly workspaceAccess: WorkspaceAccessPolicy,
    private readonly channelAccess: ChannelAccessPolicy,
    private readonly messageMapper: MessageMapper,
  ) {}

  async search(params: {
    query: string;
    channelId?: string;
    userId: string;
    organizationId: string | null;
  }) {
    if (!(await this.workspaceAccess.hasWorkspaceAccess(params.userId, params.organizationId))) {
      throw new ForbiddenException('Forbidden');
    }
    const q = params.query.trim();
    if (!q) return { results: [] };

    const searchChannels = await this.prisma.$queryRaw<
      Array<{ id: string; kind: string; dmKey: string | null; organizationId: string | null }>
    >(Prisma.sql`
      SELECT id, kind, dm_key AS "dmKey", organization_id AS "organizationId"
      FROM channels
      WHERE kind <> 'bridge'
        AND (
          (kind <> 'dm' AND visibility <> 'private')
          OR created_by_user_id = ${params.userId}
          OR EXISTS (
            SELECT 1 FROM channel_members cm
            WHERE cm.channel_id = channels.id AND cm.user_id = ${params.userId}
          )
          OR (kind = 'dm' AND ('u:' || ${params.userId}) = ANY(string_to_array(dm_key, '|')))
        )
      ${params.channelId ? Prisma.sql`AND id = ${params.channelId}::uuid` : Prisma.empty}
      AND (
        NOT archived
        OR created_by_user_id = ${params.userId}
        OR EXISTS (
          SELECT 1 FROM channel_members cm
          WHERE cm.channel_id = channels.id AND cm.user_id = ${params.userId}
        )
      )
    `);

    const allowed = searchChannels.filter((channel) =>
      this.channelAccess.channelBelongsToOrg(channel, params.organizationId),
    );
    if (!allowed.length) return { results: [] };

    const pattern = `%${q.replace(/[\\%_]/g, '\\$&')}%`;
    const channelIdList = Prisma.join(allowed.map((ch) => Prisma.sql`${ch.id}::uuid`));
    const rows = await this.prisma.$queryRaw<MessageDisplayRow[]>(Prisma.sql`
      SELECT
        id,
        channel_id AS "channelId",
        thread_id AS "threadId",
        reply_to_id AS "replyToId",
        sender_user_id AS "senderUserId",
        sender_agent_id AS "senderAgentId",
        content,
        card,
        attachments,
        botmux_session_id AS "botmuxSessionId",
        adapter_meta AS "adapterMeta",
        created_at AS "createdAt",
        updated_at AS "updatedAt",
        deleted_at AS "deletedAt"
      FROM messages
      WHERE deleted_at IS NULL
        AND content ILIKE ${pattern}
        AND channel_id IN (${channelIdList})
      ORDER BY created_at DESC, id DESC
      LIMIT 30
    `);

    return {
      results: rows.map((m) => this.messageMapper.formatMessageRow(m)),
    };
  }
}
