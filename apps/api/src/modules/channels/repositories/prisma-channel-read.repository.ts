import { Inject, Injectable } from '@nestjs/common';
import { Prisma, type ChatPrismaClient } from '@bubai/db';
import { PRISMA_CLIENT } from '../../../common/constants/injection-tokens.js';
import type { ChannelRow } from '../../../common/events/domain-events.js';
import type {
  ChannelLastActivityRow,
  ChannelMemberIdRow,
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
      kind: { not: 'bridge' },
      OR: [
        { visibility: 'public', kind: { not: 'dm' } },
        { createdByUserId: userId },
        { members: { some: { userId } } },
      ],
    };
  }

  async loadUserChannelsSnapshot(
    userId: string,
    organizationId?: string | null,
    opts?: { strictOrg?: boolean },
  ) {
    const orgWhere: Prisma.ChannelWhereInput = opts?.strictOrg
      ? { organizationId: organizationId ?? null }
      : organizationId
        ? { OR: [{ organizationId }, { organizationId: null }] }
        : {};
    const hasOrgFilter = Object.keys(orgWhere).length > 0;
    const channelWhere: Prisma.ChannelWhereInput = hasOrgFilter
      ? { AND: [this.channelAccessWhere(userId), orgWhere] }
      : this.channelAccessWhere(userId);
    const [channelRows, readRows, user] = await Promise.all([
      this.prisma.channel.findMany({
        where: channelWhere,
        orderBy: { createdAt: 'asc' },
      }),
      this.prisma.channelRead.findMany({
        where: hasOrgFilter ? { userId, channel: orgWhere } : { userId },
      }),
      this.prisma.user.findUnique({
        where: { id: userId },
        select: { id: true, name: true, email: true, locale: true },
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
          maxAgentMentionHops: number | null;
          archived: boolean;
          autoTitleStatus: string;
          dmKey: string | null;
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
          c.max_agent_mention_hops AS "maxAgentMentionHops",
          c.archived,
          c.auto_title_status AS "autoTitleStatus",
          c.dm_key AS "dmKey",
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
        WHERE c.kind <> 'bridge'
          AND (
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
        maxAgentMentionHops: r.maxAgentMentionHops,
        archived: r.archived,
        autoTitleStatus: r.autoTitleStatus,
        dmKey: r.dmKey,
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
    members: ChannelMemberIdRow[];
    activities: ChannelLastActivityRow[];
  }> {
    if (channelIds.length === 0) return { members: [], activities: [] };
    const idList = Prisma.join(channelIds.map((id) => Prisma.sql`${id}::uuid`));

    const [members, activityRows] = await Promise.all([
      this.prisma.channelMember.findMany({
        where: { channelId: { in: channelIds } },
        select: { channelId: true, userId: true, agentId: true },
      }),
      this.prisma.$queryRaw<{ channelId: string; lastMessageAt: string | number }[]>(Prisma.sql`
        SELECT
          c.cid AS "channelId",
          (extract(epoch from lm.created_at) * 1000)::bigint AS "lastMessageAt"
        FROM unnest(ARRAY[${idList}]) AS c(cid)
        CROSS JOIN LATERAL (
          SELECT m.created_at
          FROM messages m
          WHERE m.channel_id = c.cid
            AND m.deleted_at IS NULL
          ORDER BY m.created_at DESC
          LIMIT 1
        ) lm
      `),
    ]);
    return {
      members: members as ChannelMemberIdRow[],
      activities: activityRows.map((row) => ({
        channelId: row.channelId,
        lastMessageAt: Number(row.lastMessageAt),
      })),
    };
  }

  async listSidebarGroups(
    userId: string,
    organizationId: string | null = null,
  ): Promise<SidebarGroupRow[]> {
    const rows = await this.prisma.sidebarGroup.findMany({
      where: { userId, organizationId },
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
