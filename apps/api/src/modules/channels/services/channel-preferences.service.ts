import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { authSchema } from '@bubai/auth';
import {
  and,
  channelReads,
  channels,
  eq,
  isNotNull,
  isNull,
  messages,
  sql,
  threadReads,
  type ChatDb,
} from '@buzz-botmux/db';
import { AuthService } from '../../../auth/auth.service.js';
import { DRIZZLE_DB } from '../../../common/constants/injection-tokens.js';
import { UUID_REGEX } from '../../../common/constants/patterns.js';
import type { ChannelRow } from '../../../common/events/domain-events.js';
import { ChannelAccessPolicy } from '../policies/channel-access.policy.js';
import { VisibleReadsService, type VisibleRoot } from './visible-reads.service.js';

@Injectable()
export class ChannelPreferencesService {
  constructor(
    @Inject(DRIZZLE_DB) private readonly db: ChatDb,
    private readonly authService: AuthService,
    private readonly channelAccess: ChannelAccessPolicy,
    private readonly visibleReads: VisibleReadsService,
  ) {}

  async setPinned(channelId: string, userId: string, pinned: boolean) {
    if (typeof pinned !== 'boolean') {
      throw new BadRequestException('Expected a pin setting');
    }
    await this.db
      .insert(channelReads)
      .values({ channelId, userId, pinned })
      .onConflictDoUpdate({
        target: [channelReads.channelId, channelReads.userId],
        set: { pinned },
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
      (await this.db.select().from(channels).where(eq(channels.id, channelId)))[0] ??
      null;
    const needsAccessCheck = !params.preloaded || (!params.authUserId && Boolean(params.bodyUserId));
    if (
      !channel ||
      !this.channelAccess.channelBelongsToOrg(channel, params.orgId) ||
      (needsAccessCheck && !(await this.channelAccess.canReadChannel(channel, userId)))
    ) {
      throw new NotFoundException('Channel not found');
    }

    const acknowledgedIds = await this.visibleReads.acknowledgeVisibleRoots(channelId, userId, batch);
    const [[user], [read]] = await Promise.all([
      this.db
        .select({ name: authSchema.user.name, email: authSchema.user.email })
        .from(authSchema.user)
        .where(eq(authSchema.user.id, userId)),
      this.db
        .select()
        .from(channelReads)
        .where(and(eq(channelReads.channelId, channelId), eq(channelReads.userId, userId))),
    ]);
    const { rawUnread, firstUnreadMessageId, mentionCount } =
      await this.visibleReads.channelUnreadCounts(
        channelId,
        userId,
        user && this.authService.resolveDisplayName(user.name, user.email),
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
      const threadRows = await this.db
        .selectDistinct({ threadId: messages.threadId })
        .from(messages)
        .where(
          and(
            eq(messages.channelId, channelId),
            isNotNull(messages.threadId),
            isNull(messages.deletedAt),
          ),
        );
      const threadValues = threadRows
        .filter((row): row is { threadId: string } => Boolean(row.threadId))
        .map((row) => ({ channelId, rootMessageId: row.threadId, userId, lastReadAt: now }));
      if (threadValues.length > 0) {
        threadWritePromise = this.db
          .insert(threadReads)
          .values(threadValues)
          .onConflictDoUpdate({
            target: [threadReads.rootMessageId, threadReads.userId],
            set: { lastReadAt: sql`greatest(${threadReads.lastReadAt}, excluded.last_read_at)` },
          });
      }
    } else {
      const [existingRead] = await this.db
        .select({ lastReadAt: channelReads.lastReadAt })
        .from(channelReads)
        .where(and(eq(channelReads.channelId, channelId), eq(channelReads.userId, userId)));
      const prevLastRead = existingRead?.lastReadAt ?? new Date(0);
      const unreadThreadRows = await this.db
        .selectDistinct({ threadId: messages.threadId })
        .from(messages)
        .where(
          and(
            eq(messages.channelId, channelId),
            isNotNull(messages.threadId),
            isNull(messages.deletedAt),
            sql`(${messages.senderUserId} IS NULL OR ${messages.senderUserId} <> ${userId})`,
            sql`${this.visibleReads.messageActivityAt} > ${prevLastRead.toISOString()}::timestamptz`,
          ),
        );
      const preserveValues = unreadThreadRows
        .filter((row): row is { threadId: string } => Boolean(row.threadId))
        .map((row) => ({
          channelId,
          rootMessageId: row.threadId,
          userId,
          lastReadAt: prevLastRead,
        }));
      if (preserveValues.length > 0) {
        threadWritePromise = this.db
          .insert(threadReads)
          .values(preserveValues)
          .onConflictDoNothing();
      }
    }

    await Promise.all([
      threadWritePromise,
      this.db
        .insert(channelReads)
        .values({ channelId, userId, lastReadAt: now, markedUnread: false, hidden: false })
        .onConflictDoUpdate({
          target: [channelReads.channelId, channelReads.userId],
          set: {
            lastReadAt: sql`greatest(${channelReads.lastReadAt}, excluded.last_read_at)`,
            markedUnread: false,
            hidden: false,
          },
        }),
      this.db.execute(sql`DELETE FROM visible_root_reads r USING ${messages}
        WHERE r.message_id = ${messages.id} AND ${messages.channelId} = ${channelId}
          AND r.user_id = ${userId} AND r.activity_at <= ${now.toISOString()}::timestamptz`),
    ]);
    return { ok: true, channelId, userId, lastReadAt: now.getTime() };
  }

  async markUnread(channelId: string, userId: string) {
    await this.db
      .insert(channelReads)
      .values({ channelId, userId, markedUnread: true })
      .onConflictDoUpdate({
        target: [channelReads.channelId, channelReads.userId],
        set: { markedUnread: true },
      });
    return { ok: true, channelId, userId, markedUnread: true };
  }

  async setMute(channelId: string, userId: string, muted: boolean) {
    await this.db
      .insert(channelReads)
      .values({ channelId, userId, muted })
      .onConflictDoUpdate({
        target: [channelReads.channelId, channelReads.userId],
        set: { muted },
      });
    return { ok: true, channelId, userId, muted };
  }

  async setHidden(channelId: string, userId: string, hidden: boolean) {
    await this.db
      .insert(channelReads)
      .values({ channelId, userId, hidden })
      .onConflictDoUpdate({
        target: [channelReads.channelId, channelReads.userId],
        set: { hidden },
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
    const updateSet: { starred?: boolean; groupId?: string | null } = {};
    if (body.starred !== undefined) updateSet.starred = Boolean(body.starred);
    if (body.groupId !== undefined) updateSet.groupId = body.groupId ? body.groupId : null;

    const [saved] = await this.db
      .insert(channelReads)
      .values({ channelId, userId, starred: insertStarred, groupId: insertGroupId })
      .onConflictDoUpdate({
        target: [channelReads.channelId, channelReads.userId],
        set:
          Object.keys(updateSet).length > 0
            ? updateSet
            : { starred: sql`${channelReads.starred}` },
      })
      .returning({ starred: channelReads.starred, groupId: channelReads.groupId });

    return {
      ok: true,
      channelId,
      userId,
      starred: Boolean(saved?.starred),
      groupId: saved?.groupId ?? null,
    };
  }
}
