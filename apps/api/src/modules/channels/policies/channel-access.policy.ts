import { Inject, Injectable } from '@nestjs/common';
import { authSchema } from '@bubai/auth';
import {
  and,
  channelMembers,
  channelReads,
  channels,
  eq,
  sql,
  type ChatDb,
} from '@buzz-botmux/db';
import { WorkspaceAccessPolicy } from '../../../auth/workspace-access.policy.js';
import { DRIZZLE_DB } from '../../../common/constants/injection-tokens.js';
import { UUID_REGEX } from '../../../common/constants/patterns.js';
import type { ChannelRow } from '../../../common/events/domain-events.js';
import { AppConfigService } from '../../../config/app-config.service.js';

@Injectable()
export class ChannelAccessPolicy {
  constructor(
    @Inject(DRIZZLE_DB) private readonly db: ChatDb,
    private readonly config: AppConfigService,
    private readonly workspaceAccess: WorkspaceAccessPolicy,
  ) {}

  channelAccessCondition(userId?: string | typeof authSchema.user.id | null) {
    const publicChannel = sql`(${channels.kind} <> 'dm' AND ${channels.visibility} <> 'private')`;
    if (!userId) return publicChannel;
    return sql`(${publicChannel} OR ${channels.createdByUserId} = ${userId}
      OR EXISTS (SELECT 1 FROM ${channelMembers}
        WHERE ${channelMembers.channelId} = ${channels.id} AND ${channelMembers.userId} = ${userId})
      OR (${channels.kind} = 'dm' AND ('u:' || ${userId}) = ANY(string_to_array(${channels.dmKey}, '|'))))`;
  }

  async canReadChannel(channel: ChannelRow, userId?: string | null): Promise<boolean> {
    if (channel.kind !== 'dm' && channel.visibility !== 'private') return true;
    if (!userId) return false;
    const [row] = await this.db
      .select({ id: channels.id })
      .from(channels)
      .where(and(eq(channels.id, channel.id), this.channelAccessCondition(userId)));
    return (
      Boolean(row) &&
      (!this.config.authRequired ||
        (await this.workspaceAccess.isOrgMember(userId, channel.organizationId)))
    );
  }

  channelBelongsToOrg(
    channel: { organizationId: string | null },
    organizationId?: string | null,
  ): boolean {
    if (this.config.authRequired) return channel.organizationId === (organizationId ?? null);
    if (!organizationId) return true;
    return !channel.organizationId || channel.organizationId === organizationId;
  }

  async getChannelOrgId(channelId: string): Promise<string | null> {
    if (!UUID_REGEX.test(channelId)) return null;
    const [row] = await this.db
      .select({ organizationId: channels.organizationId })
      .from(channels)
      .where(eq(channels.id, channelId))
      .limit(1);
    return row?.organizationId ?? null;
  }

  requiresAgentMembership(channel: Pick<ChannelRow, 'kind' | 'visibility'>): boolean {
    return this.config.authRequired || channel.kind === 'dm' || channel.visibility === 'private';
  }

  async isBotChannelMember(channelId: string, botId: string): Promise<boolean> {
    const [row] = await this.db
      .select({ id: channelMembers.id })
      .from(channelMembers)
      .where(and(eq(channelMembers.channelId, channelId), eq(channelMembers.agentId, botId)))
      .limit(1);
    return Boolean(row);
  }

  async channelForHistory(
    channelId: string | undefined,
    userId: string,
    organizationId: string | null,
    directoryPreview = false,
    preloadedChannel?: ChannelRow | null,
  ): Promise<{ channel: ChannelRow; read: typeof channelReads.$inferSelect | null } | null> {
    if (!channelId || !UUID_REGEX.test(channelId) || (this.config.authRequired && !organizationId)) {
      return null;
    }
    let row: { channel: ChannelRow; read: typeof channelReads.$inferSelect | null } | undefined;
    if (preloadedChannel && preloadedChannel.id === channelId) {
      if (!this.channelBelongsToOrg(preloadedChannel, organizationId)) return null;
      const [readRows, orgOk] = await Promise.all([
        this.db
          .select()
          .from(channelReads)
          .where(and(eq(channelReads.channelId, channelId), eq(channelReads.userId, userId)))
          .limit(1),
        organizationId
          ? this.workspaceAccess.isOrgMember(userId, organizationId)
          : Promise.resolve(true),
      ]);
      if (!orgOk) return null;
      row = { channel: preloadedChannel, read: readRows[0] ?? null };
    } else {
      [row] = await this.db
        .select({ channel: channels, read: channelReads })
        .from(channels)
        .leftJoin(
          channelReads,
          and(eq(channelReads.channelId, channels.id), eq(channelReads.userId, userId)),
        )
        .where(
          and(
            eq(channels.id, channelId),
            this.channelAccessCondition(userId),
            organizationId
              ? sql`EXISTS (
                  SELECT 1 FROM ${authSchema.member} WHERE ${authSchema.member.organizationId} = ${organizationId}
                    AND ${authSchema.member.userId} = ${userId}
                )`
              : undefined,
          ),
        );
      if (!row || !this.channelBelongsToOrg(row.channel, organizationId)) return null;
    }

    const openPreview =
      directoryPreview && row.channel.kind === 'channel' && row.channel.visibility !== 'private';
    if (row.read?.hidden && !openPreview) return null;
    if (openPreview && row.channel.archived && row.channel.createdByUserId !== userId) {
      const [member] = await this.db
        .select({ id: channelMembers.id })
        .from(channelMembers)
        .where(and(eq(channelMembers.channelId, channelId), eq(channelMembers.userId, userId)));
      if (!member) return null;
    }
    return row;
  }
}
