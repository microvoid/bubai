import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma, type ChatPrismaClient } from '@buzz-botmux/db';
import { AuthService } from '../../../auth/auth.service.js';
import { PRISMA_CLIENT } from '../../../common/constants/injection-tokens.js';
import { UUID_REGEX } from '../../../common/constants/patterns.js';
import type { ChannelRow } from '../../../common/events/domain-events.js';
import { ChannelAccessPolicy } from '../policies/channel-access.policy.js';
import { VisibleReadsService, type VisibleRoot } from './visible-reads.service.js';

const MESSAGE_ACTIVITY_AT = Prisma.sql`CASE WHEN card->>'status' = 'completed'
  THEN COALESCE(updated_at, created_at) ELSE created_at END`;

@Injectable()
export class ChannelPreferencesService {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    private readonly authService: AuthService,
    private readonly channelAccess: ChannelAccessPolicy,
    private readonly visibleReads: VisibleReadsService,
  ) {}

  async setPinned(channelId: string, userId: string, pinned: boolean) {
    if (typeof pinned !== 'boolean') {
      throw new BadRequestException('Expected a pin setting');
    }
    await this.prisma.channelRead.upsert({
      where: { channelId_userId: { channelId, userId } },
      create: { channelId, userId, pinned },
      update: { pinned },
    });
    return { pinned };
  }

  async readVisible(params: {
    channelId: string;
    userId: string;
    authUserId: string | null;
    bodyUserId?: string;
    orgId: string | null;
    preloaded: ChannelRow | null;
    batch?: VisibleRoot[];
  }) {
    const { channelId, userId, batch } = params;
    if (
      !Array.isArray(batch) ||
      !batch.length ||
      batch.length > 100 ||
      !batch.every(
        (row) =>
          row &&
          typeof row.id === 'string' &&
          UUID_REGEX.test(row.id) &&
          Number.isSafeInteger(row.activityAt),
      )
    ) {
      throw new BadRequestException('Expected 1–100 visible message IDs and activity timestamps');
    }

    const channel =
      params.preloaded ??
      ((await this.prisma.channel.findUnique({ where: { id: channelId } })) as ChannelRow | null);
    const needsAccessCheck = !params.preloaded || (!params.authUserId && Boolean(params.bodyUserId));
    if (
      !channel ||
      !this.channelAccess.channelBelongsToOrg(channel, params.orgId) ||
      (needsAccessCheck && !(await this.channelAccess.canReadChannel(channel, userId)))
    ) {
      throw new NotFoundException('Channel not found');
    }

    const acknowledgedIds = await this.visibleReads.acknowledgeVisibleRoots(channelId, userId, batch);
    const [user, read] = await Promise.all([
      this.prisma.user.findUnique({
        where: { id: userId },
        select: { name: true, email: true },
      }),
      this.prisma.channelRead.findUnique({
        where: { channelId_userId: { channelId, userId } },
      }),
    ]);
    const { rawUnread, firstUnreadMessageId, mentionCount } =
      await this.visibleReads.channelUnreadCounts(
        channelId,
        userId,
        user ? this.authService.resolveDisplayName(user.name, user.email) : undefined,
      );
    const markedUnread = Boolean(read?.markedUnread);
    return {
      acknowledgedIds,
      unreadCount: markedUnread ? Math.max(1, rawUnread) : rawUnread,
      firstUnreadMessageId,
      mentionCount,
      markedUnread,
    };
  }

  async markRead(channelId: string, userId: string, includeThreads = false) {
    const now = new Date();
    let threadWritePromise: Promise<unknown> = Promise.resolve();

    if (includeThreads) {
      const threadRows = await this.prisma.$queryRaw<{ threadId: string }[]>(Prisma.sql`
        SELECT DISTINCT thread_id AS "threadId"
        FROM messages
        WHERE channel_id = ${channelId}::uuid
          AND thread_id IS NOT NULL
          AND deleted_at IS NULL
      `);
      if (threadRows.length > 0) {
        const values = Prisma.join(
          threadRows.map(
            (row) => Prisma.sql`(${channelId}::uuid, ${row.threadId}::uuid, ${userId}, ${now})`,
          ),
        );
        threadWritePromise = this.prisma.$executeRaw(Prisma.sql`
          INSERT INTO thread_reads (channel_id, root_message_id, user_id, last_read_at)
          VALUES ${values}
          ON CONFLICT (root_message_id, user_id)
          DO UPDATE SET last_read_at = GREATEST(thread_reads.last_read_at, EXCLUDED.last_read_at)
        `);
      }
    } else {
      const existingRead = await this.prisma.channelRead.findUnique({
        where: { channelId_userId: { channelId, userId } },
        select: { lastReadAt: true },
      });
      const prevLastRead = existingRead?.lastReadAt ?? new Date(0);
      const unreadThreadRows = await this.prisma.$queryRaw<{ threadId: string }[]>(Prisma.sql`
        SELECT DISTINCT thread_id AS "threadId"
        FROM messages
        WHERE channel_id = ${channelId}::uuid
          AND thread_id IS NOT NULL
          AND deleted_at IS NULL
          AND (sender_user_id IS NULL OR sender_user_id <> ${userId})
          AND ${MESSAGE_ACTIVITY_AT} > ${prevLastRead}
      `);
      if (unreadThreadRows.length > 0) {
        threadWritePromise = this.prisma.threadRead.createMany({
          data: unreadThreadRows.map((row) => ({
            channelId,
            rootMessageId: row.threadId,
            userId,
            lastReadAt: prevLastRead,
          })),
          skipDuplicates: true,
        });
      }
    }

    await Promise.all([
      threadWritePromise,
      this.prisma.$executeRaw(Prisma.sql`
        INSERT INTO channel_reads (channel_id, user_id, last_read_at, marked_unread, hidden)
        VALUES (${channelId}::uuid, ${userId}, ${now}, false, false)
        ON CONFLICT (channel_id, user_id)
        DO UPDATE SET
          last_read_at = GREATEST(channel_reads.last_read_at, EXCLUDED.last_read_at),
          marked_unread = false,
          hidden = false
      `),
      this.prisma.$executeRaw(Prisma.sql`
        DELETE FROM visible_root_reads r USING messages m
        WHERE r.message_id = m.id
          AND m.channel_id = ${channelId}::uuid
          AND r.user_id = ${userId}
          AND r.activity_at <= ${now}
      `),
    ]);
    return { ok: true, channelId, userId, lastReadAt: now.getTime() };
  }

  async markUnread(channelId: string, userId: string) {
    await this.prisma.channelRead.upsert({
      where: { channelId_userId: { channelId, userId } },
      create: { channelId, userId, markedUnread: true },
      update: { markedUnread: true },
    });
    return { ok: true, channelId, userId, markedUnread: true };
  }

  async setMute(channelId: string, userId: string, muted: boolean) {
    await this.prisma.channelRead.upsert({
      where: { channelId_userId: { channelId, userId } },
      create: { channelId, userId, muted },
      update: { muted },
    });
    return { ok: true, channelId, userId, muted };
  }

  async setHidden(channelId: string, userId: string, hidden: boolean) {
    await this.prisma.channelRead.upsert({
      where: { channelId_userId: { channelId, userId } },
      create: { channelId, userId, hidden },
      update: { hidden },
    });
    return { ok: true, channelId, userId, hidden };
  }

  async setPlacement(
    channelId: string,
    userId: string,
    body: { starred?: boolean; groupId?: string | null },
  ) {
    const insertStarred = body.starred !== undefined ? Boolean(body.starred) : false;
    const insertGroupId = body.groupId !== undefined ? (body.groupId ? body.groupId : null) : null;
    const updateData: { starred?: boolean; groupId?: string | null } = {};
    if (body.starred !== undefined) updateData.starred = Boolean(body.starred);
    if (body.groupId !== undefined) updateData.groupId = body.groupId ? body.groupId : null;

    const saved = await this.prisma.channelRead.upsert({
      where: { channelId_userId: { channelId, userId } },
      create: { channelId, userId, starred: insertStarred, groupId: insertGroupId },
      update: updateData,
      select: { starred: true, groupId: true },
    });

    return {
      ok: true,
      channelId,
      userId,
      starred: Boolean(saved?.starred),
      groupId: saved?.groupId ?? null,
    };
  }
}
