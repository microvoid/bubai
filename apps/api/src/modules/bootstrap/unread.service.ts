import { BadRequestException, ForbiddenException, Inject, Injectable } from '@nestjs/common';
import { AuthService } from '../../auth/auth.service.js';
import { WorkspaceAccessPolicy } from '../../auth/workspace-access.policy.js';
import { CHANNEL_READ_REPOSITORY } from '../../common/constants/injection-tokens.js';
import { UUID_REGEX } from '../../common/constants/patterns.js';
import { ChannelAccessPolicy } from '../channels/policies/channel-access.policy.js';
import type { ChannelReadRepository } from '../channels/repositories/channel-read.repository.interface.js';
import { VisibleReadsService } from '../channels/services/visible-reads.service.js';

@Injectable()
export class UnreadService {
  constructor(
    @Inject(CHANNEL_READ_REPOSITORY) private readonly channelReadRepo: ChannelReadRepository,
    private readonly authService: AuthService,
    private readonly workspaceAccess: WorkspaceAccessPolicy,
    private readonly channelAccess: ChannelAccessPolicy,
    private readonly visibleReads: VisibleReadsService,
  ) {}

  async getUnread(userId: string, orgId: string | null, channelId?: string) {
    if (channelId && !UUID_REGEX.test(channelId)) {
      throw new BadRequestException('Invalid channel ID');
    }
    if (!(await this.workspaceAccess.hasWorkspaceAccess(userId, orgId))) {
      throw new ForbiddenException('Forbidden');
    }

    const { rows, user } = await this.channelReadRepo.loadChannelsForUnread(
      userId,
      orgId,
      channelId,
    );

    const name = user ? this.authService.resolveDisplayName(user.name, user.email) : undefined;
    const visible = rows.filter(
      ({ channel, read }) =>
        channel.kind !== 'bridge' && !read?.hidden && this.channelAccess.channelBelongsToOrg(channel, orgId),
    );
    const unreadByChannel = await this.visibleReads.batchChannelUnreadCounts(
      visible.map(({ channel }) => channel.id),
      userId,
      name,
    );

    const summaries = visible.map(({ channel, read }) => {
      const counts = unreadByChannel.get(channel.id);
      const rawUnread = counts?.rawUnread ?? 0;
      const markedUnread = Boolean(read?.markedUnread);
      return {
        id: channel.id,
        markedUnread,
        firstUnreadMessageId: counts?.firstUnreadMessageId,
        mentionCount: counts?.mentionCount ?? 0,
        threadUnreadCount: counts?.threadUnreadCount ?? 0,
        unreadCount: markedUnread ? Math.max(1, rawUnread) : rawUnread,
        lastReadAt: read?.lastReadAt.getTime(),
      };
    });
    return { channels: summaries };
  }
}
