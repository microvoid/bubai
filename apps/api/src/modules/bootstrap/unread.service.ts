import { BadRequestException, ForbiddenException, Inject, Injectable } from '@nestjs/common';
import { authSchema } from '@bubai/auth';
import { and, channelReads, channels, eq, sql, type ChatDb } from '@buzz-botmux/db';
import { AuthService } from '../../auth/auth.service.js';
import { WorkspaceAccessPolicy } from '../../auth/workspace-access.policy.js';
import { DRIZZLE_DB } from '../../common/constants/injection-tokens.js';
import { UUID_REGEX } from '../../common/constants/patterns.js';
import { ChannelAccessPolicy } from '../channels/policies/channel-access.policy.js';
import { VisibleReadsService } from '../channels/services/visible-reads.service.js';

@Injectable()
export class UnreadService {
  constructor(
    @Inject(DRIZZLE_DB) private readonly db: ChatDb,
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
        .select({ name: authSchema.user.name, email: authSchema.user.email })
        .from(authSchema.user)
        .where(eq(authSchema.user.id, userId)),
    ]);

    const name = user && this.authService.resolveDisplayName(user.name, user.email);
    const visible = rows.filter(
      ({ channel, read }) => !read?.hidden && this.channelAccess.channelBelongsToOrg(channel, orgId),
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
