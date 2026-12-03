import { Inject, Injectable } from '@nestjs/common';
import { Prisma, type ChatPrismaClient } from '@buzz-botmux/db';
import { PRISMA_CLIENT } from '../../../common/constants/injection-tokens.js';
import type { ChannelRow } from '../../../common/events/domain-events.js';
import type {
  ChannelLastActivityRow,
  ChannelMemberRow,
  ChannelReadRepository,
  ChannelReadRow,
  ChannelWithReadRow,
  SidebarGroupRow,
  UserIdentityRow,
} from './channel-read.repository.interface.js';

@Injectable()
export class PrismaChannelReadRepository implements ChannelReadRepository {
  constructor(@Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient) {}

  private channelAccessWhere(userId: string) {
    return {
      OR: [
        { visibility: 'public', kind: { not: 'dm' } },
        { createdByUserId: userId },
        { members: { some: { userId } } },
      ],
    };
  }

  async loadUserChannelsSnapshot(userId: string) {
    const [channelRows, readRows, user] = await Promise.all([
      this.prisma.channel.findMany({
        where: this.channelAccessWhere(userId),
        orderBy: { createdAt: 'asc' },
      }),
      this.prisma.channelRead.findMany({
        where: { userId },
      }),
      this.prisma.user.findUnique({
        where: { id: userId },
        select: { id: true, name: true, email: true },
      }),
    ]);
    return {
      channels: channelRows as ChannelRow[],
      reads: readRows as ChannelReadRow[],
      user: (user as UserIdentityRow | null) ?? null,
    };
  }

  async loadChannelsForUnread(userId: string, orgId: string | null, channelId?: string) {
    const [rawRows, user] = await Promise.all([
      this.prisma.$queryRaw<
        Array<{
          id: string;
          name: string;
          topic: string;
          ttlSeconds: number | null;
          expiresAt: Date | null;
          visibility: string;
          kind: string;
          replyMode: string;
          archived: boolean;
          dmKey: string | null;
          soloAgentId: string | null;
          soloWorkspaceId: string | null;
          soloTitle: string | null;
          soloSeedDigest: string | null;
          organizationId: string | null;
          createdByUserId: string | null;
          createdAt: Date;
          readChannelId: string | null;
          readUserId: string | null;
          readLastReadAt: Date | null;
          readMuted: boolean | null;
          readHidden: boolean | null;
          readMarkedUnread: boolean | null;
          readPinned: boolean | null;
          readStarred: boolean | null;
          readGroupId: string | null;
        }>
      >(Prisma.sql`
        SELECT
          c.id,
          c.name,
          c.topic,
          c.ttl_seconds AS "ttlSeconds",
          c.expires_at AS "expiresAt",
          c.visibility,
          c.kind,
          c.reply_mode AS "replyMode",
          c.archived,
          c.dm_key AS "dmKey",
          c.solo_agent_id AS "soloAgentId",
          c.solo_workspace_id AS "soloWorkspaceId",
          c.solo_title AS "soloTitle",
          c.solo_seed_digest AS "soloSeedDigest",
          c.organization_id AS "organizationId",
          c.created_by_user_id AS "createdByUserId",
          c.created_at AS "createdAt",
          cr.channel_id AS "readChannelId",
          cr.user_id AS "readUserId",
          cr.last_read_at AS "readLastReadAt",
          cr.muted AS "readMuted",
          cr.hidden AS "readHidden",
          cr.marked_unread AS "readMarkedUnread",
          cr.pinned AS "readPinned",
          cr.starred AS "readStarred",
          cr.group_id AS "readGroupId"
        FROM channels c
        LEFT JOIN channel_reads cr
          ON cr.channel_id = c.id AND cr.user_id = ${userId}
        WHERE (
          (c.visibility = 'public' AND c.kind <> 'dm')
          OR c.created_by_user_id = ${userId}
          OR EXISTS (
            SELECT 1 FROM channel_members cm
            WHERE cm.channel_id = c.id AND cm.user_id = ${userId}
          )
        )
        ${channelId ? Prisma.sql`AND c.id = ${channelId}::uuid` : Prisma.empty}
        ${orgId ? Prisma.sql`AND (c.organization_id = ${orgId} OR c.organization_id IS NULL)` : Prisma.empty}
      `),
      this.prisma.user.findUnique({
        where: { id: userId },
        select: { id: true, name: true, email: true },
      }),
    ]);

    const rows: ChannelWithReadRow[] = rawRows.map((r) => ({
      channel: {
        id: r.id,
        name: r.name,
        topic: r.topic,
        ttlSeconds: r.ttlSeconds,
        expiresAt: r.expiresAt,
        visibility: r.visibility,
        kind: r.kind,
        replyMode: r.replyMode,
        archived: r.archived,
        dmKey: r.dmKey,
        soloAgentId: r.soloAgentId,
        soloWorkspaceId: r.soloWorkspaceId,
        soloTitle: r.soloTitle,
        soloSeedDigest: r.soloSeedDigest,
        organizationId: r.organizationId,
        createdByUserId: r.createdByUserId,
        createdAt: r.createdAt,
      },
      read: r.readChannelId
        ? {
            channelId: r.readChannelId,
            userId: r.readUserId!,
            lastReadAt: r.readLastReadAt!,
            muted: Boolean(r.readMuted),
            hidden: Boolean(r.readHidden),
            markedUnread: Boolean(r.readMarkedUnread),
            pinned: Boolean(r.readPinned),
            starred: Boolean(r.readStarred),
            groupId: r.readGroupId,
          }
        : null,
    }));

    return {
      rows,
      user: (user as UserIdentityRow | null) ?? null,
    };
  }

  async loadMembersAndLastActivity(channelIds: string[]): Promise<{
    members: ChannelMemberRow[];
    activities: ChannelLastActivityRow[];
  }> {
    if (channelIds.length === 0) return { members: [], activities: [] };
    const idList = Prisma.join(channelIds.map((id) => Prisma.sql`${id}::uuid`));

    const [members, activityRows] = await Promise.all([
      this.prisma.channelMember.findMany({
        where: { channelId: { in: channelIds } },
      }),
      this.prisma.$queryRaw<{ channelId: string; lastMessageAt: string | number }[]>(Prisma.sql`
        SELECT
          channel_id AS "channelId",
          (extract(epoch from max(created_at)) * 1000)::bigint AS "lastMessageAt"
        FROM messages
        WHERE channel_id IN (${idList}) AND deleted_at IS NULL
        GROUP BY channel_id
      `),
    ]);
    return {
      members: members as ChannelMemberRow[],
      activities: activityRows.map((row) => ({
        channelId: row.channelId,
        lastMessageAt: Number(row.lastMessageAt),
      })),
    };
  }

  async listSidebarGroups(userId: string): Promise<SidebarGroupRow[]> {
    const rows = await this.prisma.sidebarGroup.findMany({
      where: { userId },
      orderBy: { createdAt: 'asc' },
    });
    return rows as SidebarGroupRow[];
  }

  async listChannelMembers(channelId: string) {
    const [channel, members] = await Promise.all([
      this.prisma.channel.findUnique({ where: { id: channelId } }),
      this.prisma.channelMember.findMany({
        where: { channelId },
        orderBy: { createdAt: 'asc' },
      }),
    ]);
    return {
      channel: (channel as ChannelRow | null) ?? null,
      members: members as ChannelMemberRow[],
    };
  }

  async upsertAgentMember(
    channelId: string,
    agentId: string,
    autoReply: boolean,
  ): Promise<ChannelMemberRow> {
    const triggerMode = autoReply ? 'always' : 'mention';
    const row = await this.prisma.channelMember.upsert({
      where: { channelId_agentId: { channelId, agentId } },
      create: { channelId, agentId, autoReply, triggerMode },
      update: { autoReply, triggerMode },
    });
    return row as ChannelMemberRow;
  }

  async upsertUserMemberAndUnhide(channelId: string, userId: string): Promise<ChannelMemberRow> {
    return this.prisma.$transaction(async (tx) => {
      const member = await tx.channelMember.upsert({
        where: { channelId_userId: { channelId, userId } },
        create: { channelId, userId },
        update: { userId },
      });
      await tx.channelRead.upsert({
        where: { channelId_userId: { channelId, userId } },
        create: { channelId, userId, hidden: false },
        update: { hidden: false },
      });
      return member as ChannelMemberRow;
    });
  }
}
