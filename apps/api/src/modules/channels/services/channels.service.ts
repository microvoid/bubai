import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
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
  sql,
  type ChatDb,
} from '@buzz-botmux/db';
import { AuthService } from '../../../auth/auth.service.js';
import { WorkspaceAccessPolicy } from '../../../auth/workspace-access.policy.js';
import { DRIZZLE_DB } from '../../../common/constants/injection-tokens.js';
import { REPLY_MODES } from '../../../common/constants/patterns.js';
import { ChannelUpdatedEvent, type ChannelRow } from '../../../common/events/domain-events.js';
import { EventNames } from '../../../common/events/event-names.js';
import { BroadcastService } from '../../../realtime/broadcast.service.js';
import type {
  ArchiveChannelDto,
  CreateChannelDto,
  UpdateChannelSettingsDto,
} from '../dto/channel.dto.js';
import { ChannelMapper } from '../mappers/channel.mapper.js';
import { ChannelAccessPolicy } from '../policies/channel-access.policy.js';
import { VisibleReadsService } from './visible-reads.service.js';

const ALLOWED_TTL_SECONDS = [1800, 3600, 21600, 43200, 86400, 259200, 604800, 1209600, 2592000];

@Injectable()
export class ChannelsService {
  constructor(
    @Inject(DRIZZLE_DB) private readonly db: ChatDb,
    private readonly authService: AuthService,
    private readonly workspaceAccess: WorkspaceAccessPolicy,
    private readonly channelAccess: ChannelAccessPolicy,
    private readonly channelMapper: ChannelMapper,
    private readonly visibleReads: VisibleReadsService,
    private readonly broadcast: BroadcastService,
    private readonly events: EventEmitter2,
  ) {}

  async ensureOrgDefaultChannel(organizationId: string, createdByUserId: string): Promise<void> {
    const existing = await this.db
      .select({ id: channels.id })
      .from(channels)
      .where(eq(channels.organizationId, organizationId))
      .limit(1);
    if (existing.length > 0) return;
    await this.db
      .insert(channels)
      .values({
        name: 'general',
        topic: '团队与 Agent 实时协作频道',
        kind: 'channel',
        organizationId,
        createdByUserId,
      })
      .onConflictDoNothing();
  }

  async listChannelsWithUnread(userId: string, organizationId?: string | null) {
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

    const currentUserName = userRows[0]
      ? this.authService.resolveDisplayName(userRows[0].name, userRows[0].email)
      : undefined;
    const readMap = new Map(readRows.map((r) => [r.channelId, r]));

    const visibleChannels = channelRows.filter((ch) => {
      if (!this.channelAccess.channelBelongsToOrg(ch, organizationId)) return false;
      if (readMap.get(ch.id)?.hidden) return false;
      return true;
    });

    if (visibleChannels.length === 0) return [];

    const visibleIds = visibleChannels.map((ch) => ch.id);
    const [memberRows, activityRows, unreadByChannel] = await Promise.all([
      this.db.select().from(channelMembers).where(inArray(channelMembers.channelId, visibleIds)),
      this.db
        .select({
          channelId: messages.channelId,
          lastMessageAt:
            sql<number>`(extract(epoch from max(${messages.createdAt})) * 1000)::bigint`.mapWith(
              Number,
            ),
        })
        .from(messages)
        .where(and(inArray(messages.channelId, visibleIds), isNull(messages.deletedAt)))
        .groupBy(messages.channelId),
      this.visibleReads.batchChannelUnreadCounts(visibleIds, userId, currentUserName),
    ]);

    const memberIdsByChannel = new Map<string, Set<string>>();
    for (const row of memberRows) {
      let set = memberIdsByChannel.get(row.channelId);
      if (!set) {
        set = new Set<string>();
        memberIdsByChannel.set(row.channelId, set);
      }
      if (row.userId) set.add(row.userId);
      if (row.agentId) set.add(row.agentId);
    }
    const lastMessageByChannel = new Map(activityRows.map((row) => [row.channelId, row.lastMessageAt]));

    return visibleChannels.map((ch) => {
      const readRow = readMap.get(ch.id);
      const counts = unreadByChannel.get(ch.id);
      const rawUnread = counts?.rawUnread ?? 0;
      const markedUnread = Boolean(readRow?.markedUnread);
      const memberIds = new Set(memberIdsByChannel.get(ch.id) ?? []);
      if (ch.createdByUserId) memberIds.add(ch.createdByUserId);
      return {
        ...this.channelMapper.toChannelMetadata(ch, readRow),
        lastMessageAt: lastMessageByChannel.get(ch.id) ?? null,
        memberIds: Array.from(memberIds),
        unreadCount: markedUnread ? Math.max(1, rawUnread) : rawUnread,
        firstUnreadMessageId: counts?.firstUnreadMessageId,
        threadUnreadCount: counts?.threadUnreadCount ?? 0,
        mentionCount: counts?.mentionCount ?? 0,
      };
    });
  }

  async createChannel(userId: string, organizationId: string | null, body: CreateChannelDto) {
    const cleanName = (body.name || '')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, '-');
    if (!cleanName) throw new BadRequestException('Channel name required');

    const visibility = body.visibility ?? 'public';
    if (!['public', 'private'].includes(visibility)) {
      throw new BadRequestException('Invalid channel visibility');
    }
    const ttlSeconds = body.ttlSeconds;
    if (ttlSeconds != null && !ALLOWED_TTL_SECONDS.includes(ttlSeconds)) {
      throw new BadRequestException('Invalid temporary channel duration');
    }
    if (
      visibility === 'private' &&
      !(await this.workspaceAccess.hasWorkspaceAccess(userId, organizationId))
    ) {
      throw new ForbiddenException('Select a community to create a private channel');
    }

    let created: ChannelRow;
    try {
      created = await this.db.transaction(async (tx) => {
        const [row] = await tx
          .insert(channels)
          .values({
            name: cleanName,
            topic: body.topic?.trim() || '',
            kind: 'channel',
            visibility,
            ttlSeconds,
            expiresAt: ttlSeconds ? new Date(Date.now() + ttlSeconds * 1000) : null,
            organizationId,
            createdByUserId: userId,
          })
          .returning();
        if (visibility === 'private') {
          await tx.insert(channelMembers).values({ channelId: row.id, userId });
        }
        return row;
      });
    } catch (err) {
      const pgCode =
        (err as { code?: string; cause?: { code?: string } })?.code ||
        (err as { cause?: { code?: string } })?.cause?.code;
      if (pgCode === '23505') {
        const [existing] = await this.db
          .select({ archived: channels.archived })
          .from(channels)
          .where(
            and(
              eq(channels.name, cleanName),
              this.channelAccess.channelAccessCondition(userId),
              organizationId ? eq(channels.organizationId, organizationId) : isNull(channels.organizationId),
            ),
          );
        throw new ConflictException(
          existing?.archived
            ? `频道「${cleanName}」已存在（位于已归档频道中）`
            : `频道「${cleanName}」已存在`,
        );
      }
      throw err;
    }

    const dto = { ...this.channelMapper.toChannelMetadata(created), unreadCount: 0, lastMessageAt: null };
    await this.broadcast.broadcastChannel({ type: 'channel.created', payload: dto }, created);
    return { channel: dto };
  }

  async updateSettings(
    channelId: string,
    preloaded: ChannelRow | null,
    body: UpdateChannelSettingsDto,
  ) {
    const existing = preloaded ?? (await this.findChannel(channelId));
    if (!existing) throw new NotFoundException('Channel not found');
    if (
      body.replyMode !== undefined &&
      !(REPLY_MODES as readonly string[]).includes(body.replyMode)
    ) {
      throw new BadRequestException(`replyMode must be one of ${REPLY_MODES.join(', ')}`);
    }

    const updates: Partial<typeof channels.$inferInsert> = {};
    if (body.name !== undefined) {
      const cleanName = existing.soloAgentId
        ? body.name.trim()
        : body.name
            .trim()
            .toLowerCase()
            .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, '-');
      if (!cleanName) throw new BadRequestException('Channel name required');
      if (existing.soloAgentId) updates.soloTitle = cleanName;
      else updates.name = cleanName;
    }
    if (body.topic !== undefined) {
      updates.topic = body.topic.trim().slice(0, 280);
    }
    if (body.replyMode !== undefined) {
      updates.replyMode = body.replyMode;
    }

    let updated = existing;
    if (Object.keys(updates).length > 0) {
      try {
        const [row] = await this.db
          .update(channels)
          .set(updates)
          .where(eq(channels.id, channelId))
          .returning();
        if (row) updated = row;
      } catch {
        throw new ConflictException('Channel name already exists');
      }
    }

    const dto = this.channelMapper.toChannelInfo(updated);
    void this.events
      .emitAsync(EventNames.ChannelUpdated, new ChannelUpdatedEvent(updated, dto))
      .catch((err) => console.error('[Api] Broadcast channel settings failed:', err));
    return { channel: dto };
  }

  async archiveChannel(
    channelId: string,
    userId: string,
    preloaded: ChannelRow | null,
    body: ArchiveChannelDto,
  ) {
    const existing = preloaded ?? (await this.findChannel(channelId));
    if (!existing) throw new NotFoundException('Channel not found');
    if (existing.kind === 'dm') {
      throw new BadRequestException('Direct messages cannot be archived; use hide instead');
    }
    if (existing.createdByUserId && existing.createdByUserId !== userId) {
      throw new ForbiddenException(
        'Only the channel creator can archive or unarchive this channel',
      );
    }

    const archived = Boolean(body.archived);
    const [updated] = await this.db
      .update(channels)
      .set({
        archived,
        ...(!archived && existing.ttlSeconds
          ? { expiresAt: new Date(Date.now() + existing.ttlSeconds * 1000) }
          : {}),
      })
      .where(eq(channels.id, channelId))
      .returning();

    const dto = this.channelMapper.toChannelInfo(updated);
    void this.events
      .emitAsync(EventNames.ChannelUpdated, new ChannelUpdatedEvent(updated, dto))
      .catch((err) => console.error('[Api] Broadcast channel archive failed:', err));
    return { channel: dto };
  }

  async deleteChannel(channelId: string, userId: string, preloaded: ChannelRow | null) {
    const existing = preloaded ?? (await this.findChannel(channelId));
    if (!existing) throw new NotFoundException('Channel not found');
    if (existing.kind === 'dm') {
      throw new BadRequestException('Direct messages cannot be deleted; use hide instead');
    }
    if (existing.createdByUserId && existing.createdByUserId !== userId) {
      throw new ForbiddenException('Only the channel creator can delete this channel');
    }

    const recipients = await this.broadcast.channelRecipients(existing);
    await this.db.delete(channels).where(eq(channels.id, channelId));
    this.broadcast.sendChannelEvent({ type: 'channel.deleted', payload: { id: channelId } }, recipients);
    return { ok: true, id: channelId };
  }

  private async findChannel(channelId: string): Promise<ChannelRow | null> {
    const [row] = await this.db.select().from(channels).where(eq(channels.id, channelId));
    return row ?? null;
  }
}
