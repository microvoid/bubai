import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import type { ChatPrismaClient } from '@bubai/db';
import { AuthService } from '../../../auth/auth.service.js';
import { WorkspaceAccessPolicy } from '../../../auth/workspace-access.policy.js';
import {
  CHANNEL_READ_REPOSITORY,
  PRISMA_CLIENT,
} from '../../../common/constants/injection-tokens.js';
import type { ChannelReadRepository } from '../repositories/channel-read.repository.interface.js';
import { MAX_CHANNEL_AGENT_MENTION_HOPS, REPLY_MODES } from '../../../common/constants/patterns.js';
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
import { ChannelNamePolicy } from '../policies/channel-name.policy.js';
import { VisibleReadsService } from './visible-reads.service.js';

const ALLOWED_TTL_SECONDS = [1800, 3600, 21600, 43200, 86400, 259200, 604800, 1209600, 2592000];

@Injectable()
export class ChannelsService {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    @Inject(CHANNEL_READ_REPOSITORY) private readonly channelReadRepo: ChannelReadRepository,
    private readonly authService: AuthService,
    private readonly workspaceAccess: WorkspaceAccessPolicy,
    private readonly channelAccess: ChannelAccessPolicy,
    private readonly channelMapper: ChannelMapper,
    private readonly visibleReads: VisibleReadsService,
    private readonly broadcast: BroadcastService,
    private readonly events: EventEmitter2,
  ) {}

  async ensureOrgDefaultChannel(organizationId: string, createdByUserId: string): Promise<void> {
    const existing = await this.prisma.channel.findFirst({
      where: { organizationId, kind: { not: 'bridge' } },
      select: { id: true },
    });
    if (existing) return;
    await this.prisma.channel.createMany({
      data: [
        {
          name: 'general',
          topic: '团队与 Agent 实时协作频道',
          kind: 'channel',
          organizationId,
          createdByUserId,
        },
      ],
      skipDuplicates: true,
    });
  }

  async listChannelsWithUnread(userId: string, organizationId?: string | null) {
    const snapshot = await this.listChannelsWithUnreadSnapshot(userId, organizationId);
    return snapshot.channels;
  }

  async listChannelsWithUnreadSnapshot(userId: string, organizationId?: string | null) {
    const {
      channels: channelRows,
      reads: readRows,
      user,
    } = await this.channelReadRepo.loadUserChannelsSnapshot(userId, organizationId, {
      strictOrg: this.channelAccess.isAuthRequired,
    });
    const userLocale = user?.locale ?? null;

    const currentUserName = user
      ? this.authService.resolveDisplayName(user.name, user.email)
      : undefined;
    const readMap = new Map(readRows.map((r) => [r.channelId, r]));

    const visibleChannels = channelRows.filter((ch) => {
      if (ch.kind === 'bridge') return false;
      if (!this.channelAccess.channelBelongsToOrg(ch, organizationId)) return false;
      if (readMap.get(ch.id)?.hidden) return false;
      return true;
    });

    if (visibleChannels.length === 0) return { channels: [], userLocale };

    const visibleIds = visibleChannels.map((ch) => ch.id);
    const [{ members: memberRows, activities: activityRows }, unreadByChannel] = await Promise.all([
      this.channelReadRepo.loadMembersAndLastActivity(visibleIds),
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

    const channels = visibleChannels.map((ch) => {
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
    return { channels, userLocale };
  }

  async createChannel(userId: string, organizationId: string | null, body: CreateChannelDto) {
    const rawName = typeof body.name === 'string' ? body.name.trim() : '';
    const isUntitled = rawName.length === 0;
    const manualCleanName = isUntitled ? '' : ChannelNamePolicy.normalizeChannelName(rawName);
    if (!isUntitled && !manualCleanName) {
      throw new BadRequestException({
        code: 'CHANNEL_NAME_REQUIRED',
        message: 'Channel name is required.',
      });
    }

    const visibility = body.visibility ?? 'public';
    if (!['public', 'private'].includes(visibility)) {
      throw new BadRequestException('Invalid channel visibility');
    }
    const ttlSeconds = body.ttlSeconds;
    if (ttlSeconds != null && !ALLOWED_TTL_SECONDS.includes(ttlSeconds)) {
      throw new BadRequestException('Invalid temporary channel duration');
    }
    if (!(await this.workspaceAccess.hasWorkspaceAccess(userId, organizationId))) {
      throw new ForbiddenException({
        code: 'WORKSPACE_FORBIDDEN',
        message:
          visibility === 'private'
            ? 'Select a community to create a private channel'
            : 'Select a community to create a channel',
      });
    }

    const maxAttempts = isUntitled ? 4 : 1;
    let created: ChannelRow | null = null;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const candidateName = isUntitled
        ? ChannelNamePolicy.generateUntitledChannelSlug()
        : manualCleanName;
      try {
        created = await this.prisma.$transaction(async (tx) => {
          const row = (await tx.channel.create({
            data: {
              name: candidateName,
              topic: body.topic?.trim() || '',
              kind: 'channel',
              visibility,
              ttlSeconds,
              expiresAt: ttlSeconds ? new Date(Date.now() + ttlSeconds * 1000) : null,
              autoTitleStatus: isUntitled ? 'untitled' : 'manual',
              organizationId,
              createdByUserId: userId,
            },
          })) as ChannelRow;
          if (visibility === 'private') {
            await tx.channelMember.create({ data: { channelId: row.id, userId } });
          }
          return row;
        });
        break;
      } catch (err) {
        if (ChannelNamePolicy.isUniqueConstraintError(err)) {
          if (isUntitled && attempt + 1 < maxAttempts) {
            continue;
          }
          if (isUntitled) {
            throw new ConflictException({
              code: 'CHANNEL_UNTITLED_ALLOCATION_FAILED',
              message: 'Failed to allocate an untitled channel name; please retry',
            });
          }
          const existing = await this.prisma.channel.findFirst({
            where: {
              name: candidateName,
              organizationId: organizationId ?? null,
              kind: { not: 'bridge' },
              OR: [
                { kind: { not: 'dm' }, visibility: { not: 'private' } },
                { createdByUserId: userId },
                { members: { some: { userId } } },
              ],
            },
            select: { archived: true },
          });
          throw new ConflictException({
            code: existing?.archived
              ? 'CHANNEL_ALREADY_EXISTS_ARCHIVED'
              : 'CHANNEL_ALREADY_EXISTS',
            params: { name: candidateName },
            message: existing?.archived
              ? `Channel "${candidateName}" already exists (in archived channels).`
              : `Channel "${candidateName}" already exists.`,
          });
        }
        throw err;
      }
    }

    if (!created) {
      throw new ConflictException({
        code: 'CHANNEL_CREATE_FAILED',
        message: 'Failed to create channel',
      });
    }

    this.broadcast.invalidateChannel?.(created.id);
    this.channelAccess.invalidateChannel?.(created.id);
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
    if (body.maxAgentMentionHops !== undefined && body.maxAgentMentionHops !== null) {
      if (
        typeof body.maxAgentMentionHops !== 'number' ||
        !Number.isInteger(body.maxAgentMentionHops) ||
        body.maxAgentMentionHops < 0 ||
        body.maxAgentMentionHops > MAX_CHANNEL_AGENT_MENTION_HOPS
      ) {
        throw new BadRequestException(
          `maxAgentMentionHops must be an integer between 0 and ${MAX_CHANNEL_AGENT_MENTION_HOPS}, or null`,
        );
      }
    }

    const updates: {
      name?: string;
      topic?: string;
      replyMode?: string;
      maxAgentMentionHops?: number | null;
      autoTitleStatus?: string;
    } = {};
    if (body.name !== undefined) {
      const cleanName = ChannelNamePolicy.normalizeChannelName(body.name);
      if (!cleanName) {
        throw new BadRequestException({
          code: 'CHANNEL_NAME_REQUIRED',
          message: 'Channel name is required.',
        });
      }
      updates.name = cleanName;
      updates.autoTitleStatus = 'manual';
    }
    if (body.topic !== undefined) {
      updates.topic = body.topic.trim().slice(0, 280);
    }
    if (body.replyMode !== undefined) {
      updates.replyMode = body.replyMode;
    }
    if (body.maxAgentMentionHops !== undefined) {
      updates.maxAgentMentionHops = body.maxAgentMentionHops;
    }

    let updated = existing;
    if (Object.keys(updates).length > 0) {
      try {
        updated = (await this.prisma.channel.update({
          where: { id: channelId },
          data: updates,
        })) as ChannelRow;
      } catch {
        throw new ConflictException('Channel name already exists');
      }
    }

    this.broadcast.invalidateChannel?.(channelId);
    this.channelAccess.invalidateChannel?.(channelId);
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
    const updated = (await this.prisma.channel.update({
      where: { id: channelId },
      data: {
        archived,
        ...(!archived && existing.ttlSeconds
          ? { expiresAt: new Date(Date.now() + existing.ttlSeconds * 1000) }
          : {}),
      },
    })) as ChannelRow;

    this.broadcast.invalidateChannel?.(channelId);
    this.channelAccess.invalidateChannel?.(channelId);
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
    await this.prisma.channel.deleteMany({ where: { id: channelId } });
    this.broadcast.invalidateChannel?.(channelId);
    this.channelAccess.invalidateChannel?.(channelId);
    this.broadcast.sendChannelEvent({ type: 'channel.deleted', payload: { id: channelId } }, recipients);
    return { ok: true, id: channelId };
  }

  private async findChannel(channelId: string): Promise<ChannelRow | null> {
    const row = await this.prisma.channel.findUnique({ where: { id: channelId } });
    return (row as ChannelRow | null) ?? null;
  }
}
