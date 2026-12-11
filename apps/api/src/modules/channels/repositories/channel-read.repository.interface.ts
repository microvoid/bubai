import type {
  ChannelMemberRecord,
  ChannelReadRecord,
  SidebarGroupRecord,
} from '@bubai/db';
import type { ChannelRow } from '../../../common/events/domain-events.js';

export type ChannelReadRow = ChannelReadRecord;
export type ChannelMemberRow = ChannelMemberRecord;
export type SidebarGroupRow = SidebarGroupRecord;

export interface UserIdentityRow {
  id: string;
  name: string;
  email: string;
  locale?: string | null;
}

export interface ChannelMemberIdRow {
  channelId: string;
  userId: string | null;
  agentId: string | null;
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
  loadUserChannelsSnapshot(
    userId: string,
    organizationId?: string | null,
    opts?: { strictOrg?: boolean },
  ): Promise<{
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
    members: ChannelMemberIdRow[];
    activities: ChannelLastActivityRow[];
  }>;

  listSidebarGroups(userId: string, organizationId?: string | null): Promise<SidebarGroupRow[]>;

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
