import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { authSchema } from '@bubai/auth';
import {
  agentProfiles,
  and,
  asc,
  channelMembers,
  channelReads,
  channels,
  eq,
  type ChatDb,
} from '@buzz-botmux/db';
import { AuthService } from '../../../auth/auth.service.js';
import { WorkspaceAccessPolicy } from '../../../auth/workspace-access.policy.js';
import { DRIZZLE_DB } from '../../../common/constants/injection-tokens.js';
import type { ChannelRow } from '../../../common/events/domain-events.js';
import { BroadcastService } from '../../../realtime/broadcast.service.js';
import type {
  AddChannelMemberDto,
  AddDmMembersDto,
  OpenDmDto,
  RemoveChannelMemberDto,
} from '../dto/channel-members.dto.js';
import { ChannelMapper } from '../mappers/channel.mapper.js';
import {
  GroupDmsService,
  type DirectoryPerson,
  type OpenDmOutcome,
} from './group-dms.service.js';

@Injectable()
export class ChannelMembersService {
  constructor(
    @Inject(DRIZZLE_DB) private readonly db: ChatDb,
    private readonly authService: AuthService,
    private readonly workspaceAccess: WorkspaceAccessPolicy,
    private readonly channelMapper: ChannelMapper,
    private readonly groupDms: GroupDmsService,
    private readonly broadcast: BroadcastService,
  ) {}

  async listMembers(channelId: string, preloaded?: ChannelRow | null) {
    const [channel, rows] = await Promise.all([
      preloaded
        ? Promise.resolve(preloaded)
        : this.db
            .select()
            .from(channels)
            .where(eq(channels.id, channelId))
            .then((r) => r[0]),
      this.db
        .select()
        .from(channelMembers)
        .where(eq(channelMembers.channelId, channelId))
        .orderBy(asc(channelMembers.createdAt)),
    ]);
    if (!channel) throw new NotFoundException('Channel not found');

    const ownerId = channel.createdByUserId;
    if (ownerId && !rows.some((row) => row.userId === ownerId)) {
      rows.unshift({
        id: `owner:${channelId}`,
        channelId,
        userId: ownerId,
        agentId: null,
        autoReply: false,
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
  ) {
    const channel = preloaded ?? (await this.findChannel(channelId));
    this.assertMutableRoster(channel);
    if (!body.userId && !body.agentId) {
      throw new BadRequestException('userId or agentId required');
    }
    if (!channel) throw new NotFoundException('Channel not found');
    if (!(await this.workspaceAccess.hasWorkspaceAccess(actor, orgId))) {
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
      const [row] = await this.db
        .insert(channelMembers)
        .values({ channelId, agentId: body.agentId, autoReply: Boolean(body.autoReply) })
        .onConflictDoUpdate({
          target: [channelMembers.channelId, channelMembers.agentId],
          set: { autoReply: Boolean(body.autoReply) },
        })
        .returning();
      void this.broadcastMembers(channelId, channel);
      return { member: row };
    }

    const userId = body.userId!;
    const row = await this.db.transaction(async (tx) => {
      const [member] = await tx
        .insert(channelMembers)
        .values({ channelId, userId })
        .onConflictDoUpdate({
          target: [channelMembers.channelId, channelMembers.userId],
          set: { userId },
        })
        .returning();
      await tx
        .insert(channelReads)
        .values({ channelId, userId, hidden: false })
        .onConflictDoUpdate({
          target: [channelReads.channelId, channelReads.userId],
          set: { hidden: false },
        });
      return member;
    });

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
      await this.db
        .delete(channelMembers)
        .where(and(eq(channelMembers.channelId, channelId), eq(channelMembers.agentId, body.agentId)));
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
      await this.db.transaction(async (tx) => {
        await tx
          .delete(channelMembers)
          .where(and(eq(channelMembers.channelId, channelId), eq(channelMembers.userId, userId)));
        await tx
          .insert(channelReads)
          .values({ channelId, userId, hidden: true })
          .onConflictDoUpdate({
            target: [channelReads.channelId, channelReads.userId],
            set: { hidden: true },
          });
      });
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
    if (channel?.soloAgentId) {
      throw new ForbiddenException('Solo chats have a fixed assistant and owner');
    }
    if (channel?.kind === 'dm') {
      throw new ForbiddenException('Direct message participants are fixed');
    }
  }

  private async publishDirectConversation(result: OpenDmOutcome) {
    if (!('channel' in result) || !result.channel) return undefined;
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
        ? this.db
            .select({
              id: authSchema.user.id,
              name: authSchema.user.name,
              email: authSchema.user.email,
              kind: authSchema.user.kind,
            })
            .from(authSchema.member)
            .innerJoin(authSchema.user, eq(authSchema.user.id, authSchema.member.userId))
            .where(eq(authSchema.member.organizationId, organizationId))
        : this.db
            .select({
              id: authSchema.user.id,
              name: authSchema.user.name,
              email: authSchema.user.email,
              kind: authSchema.user.kind,
            })
            .from(authSchema.user),
      this.db.select().from(agentProfiles),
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
    const [row] = await this.db.select().from(channels).where(eq(channels.id, channelId));
    return row ?? null;
  }
}
