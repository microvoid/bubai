import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import type { ChatPrismaClient } from '@bubai/db';
import { AuthService } from '../../../auth/auth.service.js';
import { WorkspaceAccessPolicy } from '../../../auth/workspace-access.policy.js';
import {
  CHANNEL_READ_REPOSITORY,
  PRISMA_CLIENT,
} from '../../../common/constants/injection-tokens.js';
import type { ChannelReadRepository } from '../repositories/channel-read.repository.interface.js';
import type { ChannelRow } from '../../../common/events/domain-events.js';
import { BroadcastService } from '../../../realtime/broadcast.service.js';
import type {
  AddChannelMemberDto,
  AddDmMembersDto,
  OpenDmDto,
  RemoveChannelMemberDto,
} from '../dto/channel-members.dto.js';
import { ChannelMapper } from '../mappers/channel.mapper.js';
import { ChannelAccessPolicy } from '../policies/channel-access.policy.js';
import {
  GroupDmsService,
  type DirectoryPerson,
  type OpenDmOutcome,
} from './group-dms.service.js';

@Injectable()
export class ChannelMembersService {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    @Inject(CHANNEL_READ_REPOSITORY) private readonly channelReadRepo: ChannelReadRepository,
    private readonly authService: AuthService,
    private readonly workspaceAccess: WorkspaceAccessPolicy,
    private readonly channelMapper: ChannelMapper,
    private readonly groupDms: GroupDmsService,
    private readonly broadcast: BroadcastService,
    @Optional() private readonly channelAccess?: ChannelAccessPolicy,
  ) {}

  private invalidateChannelCaches(channelId: string, botId?: string): void {
    this.broadcast.invalidateChannelMembers?.(channelId);
    if (botId) {
      this.channelAccess?.invalidateBotChannelMember?.(channelId, botId);
    } else {
      this.channelAccess?.invalidateChannel?.(channelId);
    }
  }

  async listMembers(channelId: string, preloaded?: ChannelRow | null) {
    const loaded = await this.channelReadRepo.listChannelMembers(channelId);
    const channel = preloaded ?? loaded.channel;
    const rows = [...loaded.members];
    if (!channel) throw new NotFoundException('Channel not found');

    const ownerId = channel.createdByUserId;
    if (ownerId && !rows.some((row) => row.userId === ownerId)) {
      rows.unshift({
        id: `owner:${channelId}`,
        channelId,
        userId: ownerId,
        agentId: null,
        autoReply: false,
        triggerMode: null,
        smartGuide: null,
        acceptUsers: null,
        createdAt: channel.createdAt,
      });
    }
    return { members: rows, ownerId };
  }

  async addMember(
    channelId: string,
    actor: string,
    orgId: string | null,
    preloaded: ChannelRow | null,
    body: AddChannelMemberDto,
    workspaceAccessVerified = false,
  ) {
    const channel = preloaded ?? (await this.findChannel(channelId));
    this.assertMutableRoster(channel);
    if (!body.userId && !body.agentId) {
      throw new BadRequestException('userId or agentId required');
    }
    if (!channel) throw new NotFoundException('Channel not found');
    if (!workspaceAccessVerified && !(await this.workspaceAccess.hasWorkspaceAccess(actor, orgId))) {
      throw new ForbiddenException('Forbidden');
    }
    if (channel.archived && !body.agentId && body.userId === actor) {
      throw new ConflictException('Archived channels are read-only');
    }
    if (
      channel.visibility === 'private' &&
      channel.organizationId &&
      !(await this.workspaceAccess.isOrgMember((body.agentId || body.userId)!, channel.organizationId))
    ) {
      throw new BadRequestException('Member must belong to this community');
    }

    if (body.agentId) {
      const row = await this.channelReadRepo.upsertAgentMember(
        channelId,
        body.agentId,
        Boolean(body.autoReply),
      );
      this.invalidateChannelCaches(channelId, body.agentId);
      void this.broadcastMembers(channelId, channel);
      return { member: row };
    }

    const userId = body.userId!;
    const row = await this.channelReadRepo.upsertUserMemberAndUnhide(channelId, userId);
    this.invalidateChannelCaches(channelId);

    if (channel.visibility === 'private') {
      void this.broadcast
        .channelRecipients(channel)
        .then((recipients) => {
          this.broadcast.sendChannelEvent(
            {
              type: 'channel.created',
              payload: { ...this.channelMapper.toChannelInfo(channel), unreadCount: 0 },
            },
            recipients.filter((ws) => ws.data.userId === userId),
          );
        })
        .catch((err) => console.error('[Api] Broadcast private channel join failed:', err));
    }
    void this.broadcastMembers(channelId, channel);
    return { member: row };
  }

  async removeMember(
    channelId: string,
    preloaded: ChannelRow | null,
    body: RemoveChannelMemberDto,
  ) {
    const channel = preloaded ?? (await this.findChannel(channelId));
    this.assertMutableRoster(channel);

    if (body.agentId) {
      await this.prisma.channelMember.deleteMany({
        where: { channelId, agentId: body.agentId },
      });
      this.invalidateChannelCaches(channelId, body.agentId);
    } else if (body.userId) {
      const userId = body.userId;
      if (!channel) throw new NotFoundException('Channel not found');
      if (channel.visibility === 'private' && userId === channel.createdByUserId) {
        throw new BadRequestException('The private channel owner must remain a member');
      }
      const recipients =
        channel.visibility === 'private'
          ? (await this.broadcast.channelRecipients(channel)).filter(
              (ws) => ws.data.userId === userId,
            )
          : [];
      await this.prisma.$transaction(async (tx) => {
        await tx.channelMember.deleteMany({
          where: { channelId, userId },
        });
        await tx.channelRead.upsert({
          where: { channelId_userId: { channelId, userId } },
          create: { channelId, userId, hidden: true },
          update: { hidden: true },
        });
      });
      this.invalidateChannelCaches(channelId);
      this.broadcast.sendChannelEvent({ type: 'channel.deleted', payload: { id: channelId } }, recipients);
    }

    void this.broadcastMembers(channelId, channel);
    return { ok: true };
  }

  async openDm(actor: string, organizationId: string | null, body: OpenDmDto) {
    if (!(await this.workspaceAccess.hasWorkspaceAccess(actor, organizationId))) {
      throw new ForbiddenException('Select a community');
    }
    if (!body.targetId || (body.targetRole && !['human', 'agent'].includes(body.targetRole))) {
      throw new BadRequestException('Invalid recipient');
    }
    const directory = await this.loadDirectory(organizationId);
    const result = await this.groupDms.openDirectConversation(
      organizationId,
      actor,
      directory,
      [`${body.targetRole === 'human' ? 'u:' : 'a:'}${body.targetId}`],
    );
    const channel = await this.publishDirectConversation(result);
    const status = 'event' in result && result.event === 'channel.created' ? 201 : 200;
    return { status, body: { channel } };
  }

  async addDmMembers(
    channelId: string,
    actor: string,
    organizationId: string | null,
    body: AddDmMembersDto,
  ) {
    if (!(await this.workspaceAccess.hasWorkspaceAccess(actor, organizationId))) {
      throw new ForbiddenException('Select a community');
    }
    if (
      !Array.isArray(body.participantKeys) ||
      body.participantKeys.some((key) => typeof key !== 'string') ||
      (body.history !== undefined && !['ask', 'include', 'start-new'].includes(body.history))
    ) {
      throw new BadRequestException('Invalid participants or history selection');
    }
    const directory = await this.loadDirectory(organizationId);
    const result = await this.groupDms.openDirectConversation(
      organizationId,
      actor,
      directory,
      body.participantKeys,
      channelId,
      body.history,
    );
    if ('historyChoiceRequired' in result && result.historyChoiceRequired) {
      return { historyChoiceRequired: true };
    }
    return { channel: await this.publishDirectConversation(result) };
  }

  private assertMutableRoster(channel: ChannelRow | null): void {
    if (channel?.kind === 'dm') {
      throw new ForbiddenException('Direct message participants are fixed');
    }
  }

  private async publishDirectConversation(result: OpenDmOutcome) {
    if (!('channel' in result) || !result.channel) return undefined;
    this.invalidateChannelCaches(result.channel.id);
    const dto = { ...this.channelMapper.toChannelMetadata(result.channel), unreadCount: 0 };
    if (result.event) {
      if (result.event === 'channel.updated') {
        await this.broadcast.broadcastChannel({ type: 'channel.created', payload: dto }, result.channel);
      }
      await this.broadcast.broadcastChannel({ type: result.event, payload: dto }, result.channel);
      await this.broadcastMembers(result.channel.id, result.channel);
    }
    return dto;
  }

  private async broadcastMembers(channelId: string, preloaded?: ChannelRow | null): Promise<void> {
    try {
      const roster = await this.listMembers(channelId, preloaded);
      await this.broadcast.broadcastChannel(
        {
          type: 'channel.members.updated',
          payload: { channelId, members: roster.members, ownerId: roster.ownerId },
        },
        preloaded ?? channelId,
      );
    } catch (err) {
      console.error('[Api] Broadcast channel members failed:', err);
    }
  }

  private async loadDirectory(organizationId: string | null): Promise<DirectoryPerson[]> {
    const [userRows, profileRows] = await Promise.all([
      organizationId
        ? this.prisma.member
            .findMany({
              where: { organizationId },
              select: {
                user: { select: { id: true, name: true, email: true, kind: true } },
              },
            })
            .then((rows) => rows.map((r) => r.user))
        : this.prisma.user.findMany({
            select: { id: true, name: true, email: true, kind: true },
          }),
      this.prisma.agentProfile.findMany(),
    ]);

    const people: DirectoryPerson[] = [];
    const seenAgents = new Set<string>();
    const profileMap = new Map(profileRows.map((p) => [p.agentId, p]));

    for (const u of userRows) {
      if (u.kind === 'BOT') {
        const p = profileMap.get(u.id);
        if (p?.archived) continue;
        seenAgents.add(u.id);
        people.push({
          id: u.id,
          role: 'agent',
          name: p?.displayName || p?.defaultName || this.authService.resolveDisplayName(u.name, u.email),
        });
      } else {
        people.push({
          id: u.id,
          role: 'human',
          name: this.authService.resolveDisplayName(u.name, u.email),
        });
      }
    }

    for (const p of profileRows) {
      if (p.archived || seenAgents.has(p.agentId)) continue;
      if (organizationId && p.organizationId !== organizationId) continue;
      people.push({
        id: p.agentId,
        role: 'agent',
        name: p.displayName || p.defaultName || p.agentId,
      });
    }

    return people;
  }

  async broadcastChannelMembers(channelId: string, preloaded?: ChannelRow | null): Promise<void> {
    this.invalidateChannelCaches(channelId);
    if (!this.broadcast.hasClients()) return;
    const roster = await this.listMembers(channelId, preloaded);
    if (!roster) return;
    await this.broadcast.broadcastChannel(
      {
        type: 'channel.members.updated',
        payload: { channelId, members: roster.members, ownerId: roster.ownerId },
      },
      preloaded ?? channelId,
    );
  }

  private async findChannel(channelId: string): Promise<ChannelRow | null> {
    const row = await this.prisma.channel.findUnique({ where: { id: channelId } });
    return (row as ChannelRow | null) ?? null;
  }
}
