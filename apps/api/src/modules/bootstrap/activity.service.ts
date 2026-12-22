import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
} from '@nestjs/common';
import { Prisma, type ChatPrismaClient } from '@bubai/db';
import { serializeMessagePreview } from '@bubx/bot-adapters/workshop';
import { AuthService } from '../../auth/auth.service.js';
import { WorkspaceAccessPolicy } from '../../auth/workspace-access.policy.js';
import { PRISMA_CLIENT } from '../../common/constants/injection-tokens.js';
import { UUID_REGEX } from '../../common/constants/patterns.js';
import type { ChannelRow } from '../../common/events/domain-events.js';
import { ChannelAccessPolicy } from '../channels/policies/channel-access.policy.js';
import { VisibleReadsService } from '../channels/services/visible-reads.service.js';
import { MessageMapper, type MessageDisplayRow } from '../messages/mappers/message.mapper.js';
import { ActivityReadService } from './activity-read.service.js';

interface ActivityMessageRow extends MessageDisplayRow {
  activityAt: Date;
  rootUnread: boolean;
}

@Injectable()
export class ActivityService {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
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

    const orgWhere = this.channelAccess.channelOrgWhere(organizationId);
    const hasOrgFilter = Object.keys(orgWhere).length > 0;
    const channelWhere: Prisma.ChannelWhereInput = {
      archived: false,
      kind: { not: 'bridge' },
      AND: [
        {
          OR: [
            { kind: { not: 'dm' }, visibility: { not: 'private' } },
            { createdByUserId: userId },
            { members: { some: { userId } } },
          ],
        },
        ...(hasOrgFilter ? [orgWhere] : []),
      ],
    };

    const [marks, channelRows, readRows, threadReadRows, currentUser] = await Promise.all([
      this.activityRead.loadActivityMarks(userId),
      this.prisma.channel.findMany({
        where: channelWhere,
        orderBy: { createdAt: 'asc' },
      }),
      this.prisma.channelRead.findMany({
        where: hasOrgFilter ? { userId, channel: orgWhere } : { userId },
      }),
      this.prisma.threadRead.findMany({
        where: hasOrgFilter ? { userId, channel: orgWhere } : { userId },
      }),
      this.prisma.user.findUnique({
        where: { id: userId },
        select: { id: true, name: true, email: true },
      }),
    ]);

    const currentUserName = currentUser
      ? this.authService.resolveDisplayName(currentUser.name, currentUser.email)
      : undefined;
    const readMap = new Map(readRows.map((r) => [r.channelId, r]));
    const threadReadMap = new Map(threadReadRows.map((r) => [r.rootMessageId, r.lastReadAt]));

    const activeChannels = (channelRows as ChannelRow[]).filter((ch) => {
      if (ch.kind === 'bridge' || ch.archived || !this.channelAccess.channelBelongsToOrg(ch, organizationId)) return false;
      const readRow = readMap.get(ch.id);
      if (readRow?.hidden || readRow?.muted) return false;
      return true;
    });

    if (activeChannels.length === 0) {
      return { totalUnread: 0, items: [] };
    }

    const channelMap = new Map(activeChannels.map((ch) => [ch.id, ch]));
    const channelIdList = Prisma.join(activeChannels.map((ch) => Prisma.sql`${ch.id}::uuid`));

    const rows = await this.prisma.$queryRaw<ActivityMessageRow[]>(Prisma.sql`
      WITH target_channels AS (
        SELECT
          cid,
          COALESCE(cr.last_read_at, '-infinity'::timestamptz) AS last_read_at
        FROM unnest(ARRAY[${channelIdList}]) AS cid
        LEFT JOIN channel_reads cr
          ON cr.channel_id = cid AND cr.user_id = ${userId}
      ),
      candidates AS (
        ${
          includeRead
            ? Prisma.sql`
              SELECT r.*
              FROM target_channels tc
              CROSS JOIN LATERAL (
                SELECT
                  m.id, m.channel_id, m.thread_id, m.reply_to_id,
                  m.sender_user_id, m.sender_agent_id, m.content, m.card,
                  m.attachments, m.botmux_session_id, m.adapter_meta,
                  m.created_at, m.updated_at, m.deleted_at, m.activity_at,
                  (
                    m.activity_at > tc.last_read_at
                    AND NOT EXISTS (
                      SELECT 1 FROM visible_root_reads vrr
                      WHERE vrr.message_id = m.id AND vrr.user_id = ${userId}
                        AND vrr.activity_at >= m.activity_at
                    )
                  ) AS root_unread
                FROM messages m
                WHERE m.channel_id = tc.cid
                  AND m.thread_id IS NULL
                  AND m.deleted_at IS NULL
                  AND (m.sender_user_id IS NULL OR m.sender_user_id <> ${userId})
                ORDER BY m.activity_at DESC, m.id DESC
                LIMIT 300
              ) r
            `
            : Prisma.sql`
              SELECT r.*
              FROM target_channels tc
              CROSS JOIN LATERAL (
                SELECT
                  m.id, m.channel_id, m.thread_id, m.reply_to_id,
                  m.sender_user_id, m.sender_agent_id, m.content, m.card,
                  m.attachments, m.botmux_session_id, m.adapter_meta,
                  m.created_at, m.updated_at, m.deleted_at, m.activity_at,
                  true AS root_unread
                FROM messages m
                WHERE m.channel_id = tc.cid
                  AND m.thread_id IS NULL
                  AND m.deleted_at IS NULL
                  AND m.activity_at > tc.last_read_at
                  AND (m.sender_user_id IS NULL OR m.sender_user_id <> ${userId})
                  AND NOT EXISTS (
                    SELECT 1 FROM visible_root_reads vrr
                    WHERE vrr.message_id = m.id AND vrr.user_id = ${userId}
                      AND vrr.activity_at >= m.activity_at
                  )
                ORDER BY m.activity_at DESC, m.id DESC
                LIMIT 300
              ) r
              UNION ALL
              SELECT
                m.id, m.channel_id, m.thread_id, m.reply_to_id,
                m.sender_user_id, m.sender_agent_id, m.content, m.card,
                m.attachments, m.botmux_session_id, m.adapter_meta,
                m.created_at, m.updated_at, m.deleted_at, m.activity_at,
                false AS root_unread
              FROM (
                SELECT DISTINCT scope
                FROM activity_read_marks
                WHERE user_id = ${userId} AND unread = true
              ) arm
              INNER JOIN messages m ON m.id = arm.scope
              INNER JOIN target_channels tc ON tc.cid = m.channel_id
              WHERE m.thread_id IS NULL
                AND m.deleted_at IS NULL
                AND (m.sender_user_id IS NULL OR m.sender_user_id <> ${userId})
                AND (
                  m.activity_at <= tc.last_read_at
                  OR EXISTS (
                    SELECT 1 FROM visible_root_reads vrr
                    WHERE vrr.message_id = m.id AND vrr.user_id = ${userId}
                      AND vrr.activity_at >= m.activity_at
                  )
                )
            `
        }
        UNION ALL
        SELECT t.*
        FROM target_channels tc
        CROSS JOIN LATERAL (
          SELECT
            m.id, m.channel_id, m.thread_id, m.reply_to_id,
            m.sender_user_id, m.sender_agent_id, m.content, m.card,
            m.attachments, m.botmux_session_id, m.adapter_meta,
            m.created_at, m.updated_at, m.deleted_at, m.activity_at,
            false AS root_unread
          FROM messages m
          WHERE m.channel_id = tc.cid
            AND m.thread_id IS NOT NULL
            AND m.deleted_at IS NULL
            AND (m.sender_user_id IS NULL OR m.sender_user_id <> ${userId})
          ORDER BY m.activity_at DESC
          LIMIT 300
        ) t
      )
      SELECT
        id,
        channel_id AS "channelId",
        thread_id AS "threadId",
        reply_to_id AS "replyToId",
        sender_user_id AS "senderUserId",
        sender_agent_id AS "senderAgentId",
        content,
        card,
        attachments,
        botmux_session_id AS "botmuxSessionId",
        adapter_meta AS "adapterMeta",
        created_at AS "createdAt",
        updated_at AS "updatedAt",
        deleted_at AS "deletedAt",
        activity_at AS "activityAt",
        root_unread AS "rootUnread"
      FROM candidates
      ORDER BY activity_at DESC
      LIMIT 300
    `);

    const senderUserIds = [
      ...new Set(rows.map((r) => r.senderUserId).filter((id): id is string => Boolean(id))),
    ];
    const senderAgentIds = [
      ...new Set(rows.map((r) => r.senderAgentId).filter((id): id is string => Boolean(id))),
    ];

    const [userRows, profileRows] = await Promise.all([
      senderUserIds.length > 0
        ? this.prisma.user.findMany({
            where: { id: { in: senderUserIds } },
            select: { id: true, name: true, email: true },
          })
        : Promise.resolve([]),
      senderAgentIds.length > 0
        ? this.prisma.agentProfile.findMany({
            where: { agentId: { in: senderAgentIds } },
            select: { agentId: true, displayName: true, defaultName: true },
          })
        : Promise.resolve([]),
    ]);

    const userNameMap = new Map(
      userRows.map((u) => [u.id, this.authService.resolveDisplayName(u.name, u.email)]),
    );
    if (currentUser) userNameMap.set(currentUser.id, currentUserName!);
    const botNameMap = new Map(
      profileRows.map((p) => [p.agentId, p.displayName?.trim() || p.defaultName?.trim() || p.agentId]),
    );

    const senderNameFor = (m: MessageDisplayRow) =>
      m.senderUserId
        ? userNameMap.get(m.senderUserId) || m.senderUserId
        : m.senderAgentId
          ? botNameMap.get(m.senderAgentId) || m.senderAgentId
          : 'Unknown';

    const items: Array<Record<string, unknown> & { unreadCount: number; createdAt: number }> = [];
    const threadGroups = new Map<
      string,
      { latest: MessageDisplayRow; activityMs: number; count: number; hasMention: boolean }
    >();

    for (const row of rows) {
      const { activityAt, rootUnread, ...msg } = row;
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
            channelName: ch.kind === 'dm' ? ch.topic || ch.name : ch.name,
            channelKind: ch.kind as 'channel' | 'dm',
            threadId: msg.threadId,
            messageId: msg.id,
            senderName: senderNameFor(msg),
            excerpt: serializeMessagePreview(msg.content, { attachments: msg.attachments }) || '[Attachment]',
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
            channelName: ch.kind === 'dm' ? ch.topic || ch.name : ch.name,
            channelKind: ch.kind as 'channel' | 'dm',
            messageId: msg.id,
            senderName: senderNameFor(msg),
            excerpt: serializeMessagePreview(msg.content, { attachments: msg.attachments }) || '[Attachment]',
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
        channelName: ch.kind === 'dm' ? ch.topic || ch.name : ch.name,
        channelKind: ch.kind as 'channel' | 'dm',
        threadId: rootId,
        messageId: group.latest.id,
        senderName: senderNameFor(group.latest),
        excerpt: serializeMessagePreview(group.latest.content, { attachments: group.latest.attachments }) || '[Attachment]',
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
