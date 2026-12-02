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
    const [channelRows, user] = await Promise.all([
      this.prisma.channel.findMany({
        where: {
          AND: [
            this.channelAccessWhere(userId),
            ...(channelId ? [{ id: channelId }] : []),
            ...(orgId ? [{ OR: [{ organizationId: orgId }, { organizationId: null }] }] : []),
          ],
        },
        include: {
          reads: { where: { userId } },
        },
      }),
      this.prisma.user.findUnique({
        where: { id: userId },
        select: { id: true, name: true, email: true },
      }),
    ]);

    const rows: ChannelWithReadRow[] = channelRows.map(({ reads, ...channel }) => ({
      channel: channel as ChannelRow,
      read: (reads[0] as ChannelReadRow | undefined) ?? null,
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
    const row = await this.prisma.channelMember.upsert({
      where: { channelId_agentId: { channelId, agentId } },
      create: { channelId, agentId, autoReply },
      update: { autoReply },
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
