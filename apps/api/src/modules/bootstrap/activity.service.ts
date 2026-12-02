import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
} from '@nestjs/common';
import { authSchema } from '@bubai/auth';
import {
  agentProfiles,
  and,
  asc,
  channelReads,
  channels,
  desc,
  eq,
  inArray,
  isNull,
  messages,
  sql,
  threadReads,
  type ChatDb,
} from '@buzz-botmux/db';
import { AuthService } from '../../auth/auth.service.js';
import { WorkspaceAccessPolicy } from '../../auth/workspace-access.policy.js';
import { DRIZZLE_DB } from '../../common/constants/injection-tokens.js';
import { UUID_REGEX } from '../../common/constants/patterns.js';
import { ChannelAccessPolicy } from '../channels/policies/channel-access.policy.js';
import { VisibleReadsService } from '../channels/services/visible-reads.service.js';
import { MessageMapper } from '../messages/mappers/message.mapper.js';
import { ActivityReadService } from './activity-read.service.js';

@Injectable()
export class ActivityService {
  constructor(
    @Inject(DRIZZLE_DB) private readonly db: ChatDb,
    private readonly authService: AuthService,
    private readonly workspaceAccess: WorkspaceAccessPolicy,
    private readonly channelAccess: ChannelAccessPolicy,
    private readonly visibleReads: VisibleReadsService,
    private readonly messageMapper: MessageMapper,
    private readonly activityRead: ActivityReadService,
  ) {}

  async updateActivityReadMark(params: {
    channelId: string;
    messageId: string;
    userId: string;
    orgId: string | null;
    grouped?: boolean;
    unread?: boolean;
    activityAt?: number;
  }) {
    if (!(await this.workspaceAccess.hasWorkspaceAccess(params.userId, params.orgId))) {
      throw new ForbiddenException('Forbidden');
    }
    if (
      !UUID_REGEX.test(params.messageId) ||
      typeof params.unread !== 'boolean' ||
      typeof params.grouped !== 'boolean' ||
      !Number.isSafeInteger(params.activityAt)
    ) {
      throw new BadRequestException('Invalid activity selection');
    }
    const updated = await this.activityRead.setActivityRead(
      params.channelId,
      params.userId,
      params.messageId,
      params.grouped,
      params.unread,
      params.activityAt!,
    );
    if (!updated) throw new ConflictException('Activity changed or unavailable');
    return { ok: true };
  }

  async listActivity(userId: string, organizationId: string | null, includeRead: boolean) {
    if (!(await this.workspaceAccess.hasWorkspaceAccess(userId, organizationId))) {
      throw new ForbiddenException('Forbidden');
    }

    const [marks, channelRows, readRows, threadReadRows, currentUserRows] = await Promise.all([
      this.activityRead.loadActivityMarks(userId),
      this.db
        .select()
        .from(channels)
        .where(this.channelAccess.channelAccessCondition(userId))
        .orderBy(asc(channels.createdAt)),
      this.db.select().from(channelReads).where(eq(channelReads.userId, userId)),
      this.db.select().from(threadReads).where(eq(threadReads.userId, userId)),
      this.db
        .select({
          id: authSchema.user.id,
          name: authSchema.user.name,
          email: authSchema.user.email,
        })
        .from(authSchema.user)
        .where(eq(authSchema.user.id, userId))
        .limit(1),
    ]);

    const currentUserName = currentUserRows[0]
      ? this.authService.resolveDisplayName(currentUserRows[0].name, currentUserRows[0].email)
      : undefined;
    const readMap = new Map(readRows.map((r) => [r.channelId, r]));
    const threadReadMap = new Map(threadReadRows.map((r) => [r.rootMessageId, r.lastReadAt]));

    const activeChannels = channelRows.filter((ch) => {
      if (ch.archived || !this.channelAccess.channelBelongsToOrg(ch, organizationId)) return false;
      const readRow = readMap.get(ch.id);
      if (readRow?.hidden || readRow?.muted) return false;
      return true;
    });

    if (activeChannels.length === 0) {
      return { totalUnread: 0, items: [] };
    }

    const channelMap = new Map(activeChannels.map((ch) => [ch.id, ch]));
    const effectiveActivityAt = sql<Date>`CASE WHEN ${messages.card}->>'status' = 'completed' AND ${messages.updatedAt} IS NOT NULL THEN ${messages.updatedAt} ELSE ${messages.createdAt} END`;
    const rows = await this.db
      .select({
        msg: messages,
        activityAt: effectiveActivityAt,
        rootUnread: sql<boolean>`(${this.visibleReads.unreadRootCondition(userId)})`,
      })
      .from(messages)
      .where(
        and(
          inArray(
            messages.channelId,
            activeChannels.map((ch) => ch.id),
          ),
          includeRead
            ? undefined
            : sql`(${messages.threadId} IS NOT NULL OR (${this.visibleReads.unreadRootCondition(userId)}) OR EXISTS (
                SELECT 1 FROM activity_read_marks WHERE user_id = ${userId} AND scope = ${messages.id} AND unread))`,
          isNull(messages.deletedAt),
          sql`(${messages.senderUserId} IS NULL OR ${messages.senderUserId} <> ${userId})`,
        ),
      )
      .orderBy(desc(effectiveActivityAt))
      .limit(300);

    const senderUserIds = [
      ...new Set(rows.map((r) => r.msg.senderUserId).filter((id): id is string => Boolean(id))),
    ];
    const senderAgentIds = [
      ...new Set(rows.map((r) => r.msg.senderAgentId).filter((id): id is string => Boolean(id))),
    ];

    const [userRows, profileRows] = await Promise.all([
      senderUserIds.length > 0
        ? this.db
            .select({
              id: authSchema.user.id,
              name: authSchema.user.name,
              email: authSchema.user.email,
            })
            .from(authSchema.user)
            .where(inArray(authSchema.user.id, senderUserIds))
        : Promise.resolve([]),
      senderAgentIds.length > 0
        ? this.db
            .select({
              id: agentProfiles.agentId,
              displayName: agentProfiles.displayName,
              defaultName: agentProfiles.defaultName,
            })
            .from(agentProfiles)
            .where(inArray(agentProfiles.agentId, senderAgentIds))
        : Promise.resolve([]),
    ]);

    const userNameMap = new Map(
      userRows.map((u) => [u.id, this.authService.resolveDisplayName(u.name, u.email)]),
    );
    if (currentUserRows[0]) userNameMap.set(currentUserRows[0].id, currentUserName!);
    const botNameMap = new Map(
      profileRows.map((p) => [p.id, p.displayName?.trim() || p.defaultName?.trim() || p.id]),
    );

    const senderNameFor = (m: typeof messages.$inferSelect) =>
      m.senderUserId
        ? userNameMap.get(m.senderUserId) || m.senderUserId
        : m.senderAgentId
          ? botNameMap.get(m.senderAgentId) || m.senderAgentId
          : 'Unknown';

    const items: Array<Record<string, unknown> & { unreadCount: number; createdAt: number }> = [];
    const threadGroups = new Map<
      string,
      { latest: typeof messages.$inferSelect; activityMs: number; count: number; hasMention: boolean }
    >();

    for (const { msg, activityAt, rootUnread } of rows) {
      const ch = channelMap.get(msg.channelId);
      if (!ch) continue;
      const channelLastRead = readMap.get(ch.id)?.lastReadAt;
      const activityMs = new Date(activityAt).getTime();

      if (msg.threadId) {
        const watermark = threadReadMap.get(msg.threadId) ?? channelLastRead;
        const natural = watermark && activityMs <= watermark.getTime() ? 0 : 1;
        const isMention = this.visibleReads.messageMentionsUser(msg.content, currentUserName);
        const existing = threadGroups.get(msg.threadId);
        if (!existing) {
          threadGroups.set(msg.threadId, {
            latest: msg,
            activityMs,
            count: natural,
            hasMention: isMention,
          });
        } else {
          existing.count += natural;
          if (isMention) existing.hasMention = true;
        }
        if (isMention) {
          items.push({
            id: `mention:${msg.id}`,
            kind: 'mention',
            channelId: ch.id,
            channelName: ch.kind === 'dm' ? ch.topic || ch.name : ch.soloTitle || ch.name,
            channelKind: ch.kind as 'channel' | 'dm',
            threadId: msg.threadId,
            messageId: msg.id,
            senderName: senderNameFor(msg),
            excerpt: msg.content.trim().slice(0, 140) || '[Attachment]',
            unreadCount: this.activityRead.markedActivityCount(
              marks.get(`message:${msg.id}`),
              activityMs,
              natural,
            ),
            createdAt: activityMs,
            message: this.messageMapper.formatMessageRow(msg),
          });
        }
      } else {
        const isMention = this.visibleReads.messageMentionsUser(msg.content, currentUserName);
        if (isMention || ch.kind === 'dm') {
          items.push({
            id: `${isMention ? 'mention' : 'dm'}:${msg.id}`,
            kind: isMention ? 'mention' : 'dm',
            channelId: ch.id,
            channelName: ch.kind === 'dm' ? ch.topic || ch.name : ch.soloTitle || ch.name,
            channelKind: ch.kind as 'channel' | 'dm',
            messageId: msg.id,
            senderName: senderNameFor(msg),
            excerpt: msg.content.trim().slice(0, 140) || '[Attachment]',
            unreadCount: this.activityRead.markedActivityCount(
              marks.get(`message:${msg.id}`),
              activityMs,
              rootUnread ? 1 : 0,
            ),
            createdAt: activityMs,
            message: this.messageMapper.formatMessageRow(msg),
          });
        }
      }
    }

    for (const [rootId, group] of threadGroups) {
      const ch = channelMap.get(group.latest.channelId);
      if (!ch) continue;
      items.push({
        id: `thread:${rootId}`,
        kind: 'thread',
        channelId: ch.id,
        channelName: ch.kind === 'dm' ? ch.topic || ch.name : ch.soloTitle || ch.name,
        channelKind: ch.kind as 'channel' | 'dm',
        threadId: rootId,
        messageId: group.latest.id,
        senderName: senderNameFor(group.latest),
        excerpt: group.latest.content.trim().slice(0, 140) || '[Attachment]',
        unreadCount: this.activityRead.markedActivityCount(
          marks.get(`thread:${rootId}`),
          group.activityMs,
          group.count,
        ),
        createdAt: group.activityMs,
        message: this.messageMapper.formatMessageRow(group.latest),
      });
    }

    items.sort((a, b) => b.createdAt - a.createdAt);
    const unreadItems = items.filter((item) => item.unreadCount > 0);
    return {
      totalUnread: unreadItems.length,
      items: (includeRead ? items : unreadItems).slice(0, 50),
    };
  }
}
