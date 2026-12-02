import { Inject, Injectable } from '@nestjs/common';
import { authSchema } from '@bubai/auth';
import {
  and,
  asc,
  channelMembers,
  channelReads,
  channels,
  eq,
  inArray,
  isNull,
  messages,
  sidebarGroups,
  sql,
  type ChatDb,
} from '@buzz-botmux/db';
import { DRIZZLE_DB } from '../../../common/constants/injection-tokens.js';
import { ChannelAccessPolicy } from '../policies/channel-access.policy.js';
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
export class DrizzleChannelReadRepository implements ChannelReadRepository {
  constructor(
    @Inject(DRIZZLE_DB) private readonly db: ChatDb,
    private readonly channelAccess: ChannelAccessPolicy,
  ) {}

  async loadUserChannelsSnapshot(userId: string) {
    const [channelRows, readRows, userRows] = await Promise.all([
      this.db
        .select()
        .from(channels)
        .where(this.channelAccess.channelAccessCondition(userId))
        .orderBy(asc(channels.createdAt)),
      this.db.select().from(channelReads).where(eq(channelReads.userId, userId)),
      this.db
        .select({
          id: authSchema.user.id,
          name: authSchema.user.name,
          email: authSchema.user.email,
        })
        .from(authSchema.user)
        .where(eq(authSchema.user.id, userId)),
    ]);
    return {
      channels: channelRows,
      reads: readRows as ChannelReadRow[],
      user: (userRows[0] as UserIdentityRow | undefined) ?? null,
    };
  }

  async loadChannelsForUnread(userId: string, orgId: string | null, channelId?: string) {
    const [rows, [user]] = await Promise.all([
      this.db
        .select({ channel: channels, read: channelReads })
        .from(channels)
        .leftJoin(
          channelReads,
          and(eq(channelReads.channelId, channels.id), eq(channelReads.userId, userId)),
        )
        .where(
          and(
            this.channelAccess.channelAccessCondition(userId),
            channelId ? eq(channels.id, channelId) : undefined,
            orgId
              ? sql`(${channels.organizationId} = ${orgId} OR ${channels.organizationId} IS NULL)`
              : undefined,
          ),
        ),
      this.db
        .select({
          id: authSchema.user.id,
          name: authSchema.user.name,
          email: authSchema.user.email,
        })
        .from(authSchema.user)
        .where(eq(authSchema.user.id, userId)),
    ]);
    return {
      rows: rows as ChannelWithReadRow[],
      user: (user as UserIdentityRow | undefined) ?? null,
    };
  }

  async loadMembersAndLastActivity(channelIds: string[]): Promise<{
    members: ChannelMemberRow[];
    activities: ChannelLastActivityRow[];
  }> {
    if (channelIds.length === 0) return { members: [], activities: [] };
    const [memberRows, activityRows] = await Promise.all([
      this.db.select().from(channelMembers).where(inArray(channelMembers.channelId, channelIds)),
      this.db
        .select({
          channelId: messages.channelId,
          lastMessageAt:
            sql<number>`(extract(epoch from max(${messages.createdAt})) * 1000)::bigint`.mapWith(
              Number,
            ),
        })
        .from(messages)
        .where(and(inArray(messages.channelId, channelIds), isNull(messages.deletedAt)))
        .groupBy(messages.channelId),
    ]);
    return { members: memberRows, activities: activityRows };
  }

  async listSidebarGroups(userId: string): Promise<SidebarGroupRow[]> {
    return this.db
      .select()
      .from(sidebarGroups)
      .where(eq(sidebarGroups.userId, userId))
      .orderBy(asc(sidebarGroups.createdAt));
  }

  async listChannelMembers(channelId: string) {
    const [channel, members] = await Promise.all([
      this.db
        .select()
        .from(channels)
        .where(eq(channels.id, channelId))
        .then((r) => r[0] ?? null),
      this.db
        .select()
        .from(channelMembers)
        .where(eq(channelMembers.channelId, channelId))
        .orderBy(asc(channelMembers.createdAt)),
    ]);
    return { channel, members };
  }

  async upsertAgentMember(
    channelId: string,
    agentId: string,
    autoReply: boolean,
  ): Promise<ChannelMemberRow> {
    const triggerMode = autoReply ? 'always' : 'mention';
    const [row] = await this.db
      .insert(channelMembers)
      .values({ channelId, agentId, autoReply, triggerMode })
      .onConflictDoUpdate({
        target: [channelMembers.channelId, channelMembers.agentId],
        set: { autoReply, triggerMode },
      })
      .returning();
    return row;
  }

  async upsertUserMemberAndUnhide(channelId: string, userId: string): Promise<ChannelMemberRow> {
    return this.db.transaction(async (tx) => {
      const [member] = await tx
        .insert(channelMembers)
        .values({ channelId, userId })
        .onConflictDoUpdate({
          target: [channelMembers.channelId, channelMembers.userId],
          set: { userId },
        })
        .returning();
      await tx
        .insert(channelReads)
        .values({ channelId, userId, hidden: false })
        .onConflictDoUpdate({
          target: [channelReads.channelId, channelReads.userId],
          set: { hidden: false },
        });
      return member;
    });
  }
}
