import { ForbiddenException, Inject, Injectable } from '@nestjs/common';
import {
  and,
  channelMembers,
  channels,
  desc,
  eq,
  ilike,
  inArray,
  isNull,
  messages,
  sql,
  type ChatDb,
} from '@buzz-botmux/db';
import { WorkspaceAccessPolicy } from '../../auth/workspace-access.policy.js';
import { DRIZZLE_DB } from '../../common/constants/injection-tokens.js';
import { ChannelAccessPolicy } from '../channels/policies/channel-access.policy.js';
import { MessageMapper } from '../messages/mappers/message.mapper.js';

@Injectable()
export class SearchService {
  constructor(
    @Inject(DRIZZLE_DB) private readonly db: ChatDb,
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

    const searchChannels = await this.db
      .select({
        id: channels.id,
        kind: channels.kind,
        dmKey: channels.dmKey,
        organizationId: channels.organizationId,
      })
      .from(channels)
      .where(
        and(
          this.channelAccess.channelAccessCondition(params.userId),
          params.channelId ? eq(channels.id, params.channelId) : undefined,
          sql`(NOT ${channels.archived} OR ${channels.createdByUserId} = ${params.userId} OR EXISTS (
            SELECT 1 FROM ${channelMembers} WHERE ${channelMembers.channelId} = ${channels.id}
              AND ${channelMembers.userId} = ${params.userId}))`,
        ),
      );

    const allowed = searchChannels.filter((channel) =>
      this.channelAccess.channelBelongsToOrg(channel, params.organizationId),
    );
    if (!allowed.length) return { results: [] };

    const pattern = `%${q.replace(/[\\%_]/g, '\\$&')}%`;
    const rows = await this.db
      .select()
      .from(messages)
      .where(
        and(
          isNull(messages.deletedAt),
          ilike(messages.content, pattern),
          inArray(
            messages.channelId,
            allowed.map((channel) => channel.id),
          ),
        ),
      )
      .orderBy(desc(messages.createdAt), desc(messages.id))
      .limit(30);

    return {
      results: rows.map((m) => this.messageMapper.formatMessageRow(m)),
    };
  }
}
