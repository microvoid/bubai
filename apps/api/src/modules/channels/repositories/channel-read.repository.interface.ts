import type { channelMembers, channelReads, sidebarGroups } from '@buzz-botmux/db';
import type { ChannelRow } from '../../../common/events/domain-events.js';

export type ChannelReadRow = typeof channelReads.$inferSelect;
export type ChannelMemberRow = typeof channelMembers.$inferSelect;
export type SidebarGroupRow = typeof sidebarGroups.$inferSelect;

export interface UserIdentityRow {
  id: string;
  name: string;
  email: string;
}

export interface ChannelWithReadRow {
  channel: ChannelRow;
  read: ChannelReadRow | null;
}

export interface ChannelLastActivityRow {
  channelId: string;
  lastMessageAt: number;
}

export interface ChannelReadRepository {
  loadUserChannelsSnapshot(userId: string): Promise<{
    channels: ChannelRow[];
    reads: ChannelReadRow[];
    user: UserIdentityRow | null;
  }>;

  loadChannelsForUnread(
    userId: string,
    orgId: string | null,
    channelId?: string,
  ): Promise<{
    rows: ChannelWithReadRow[];
    user: UserIdentityRow | null;
  }>;

  loadMembersAndLastActivity(channelIds: string[]): Promise<{
    members: ChannelMemberRow[];
    activities: ChannelLastActivityRow[];
  }>;

  listSidebarGroups(userId: string): Promise<SidebarGroupRow[]>;

  listChannelMembers(channelId: string): Promise<{
    channel: ChannelRow | null;
    members: ChannelMemberRow[];
  }>;

  upsertAgentMember(
    channelId: string,
    agentId: string,
    autoReply: boolean,
  ): Promise<ChannelMemberRow>;

  upsertUserMemberAndUnhide(channelId: string, userId: string): Promise<ChannelMemberRow>;
}
