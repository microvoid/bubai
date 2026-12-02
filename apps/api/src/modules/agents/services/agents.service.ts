import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { authSchema } from '@bubai/auth';
import {
  agentProfiles,
  and,
  asc,
  botmuxBindings,
  channelMembers,
  channels,
  desc,
  eq,
  gt,
  inArray,
  isNull,
  messages,
  profileStatuses,
  sql,
  type ChatDb,
} from '@buzz-botmux/db';
import type { BotmuxPendingAsk, BotmuxSession } from '@bubx/bot-adapters/runtimes/botmux/client';
import { AuthService } from '../../../auth/auth.service.js';
import { WorkspaceAccessPolicy } from '../../../auth/workspace-access.policy.js';
import { DRIZZLE_DB } from '../../../common/constants/injection-tokens.js';
import { UUID_REGEX } from '../../../common/constants/patterns.js';
import { PresenceChangedEvent } from '../../../common/events/domain-events.js';
import { EventNames } from '../../../common/events/event-names.js';
import { BroadcastService } from '../../../realtime/broadcast.service.js';
import { ChannelAccessPolicy } from '../../channels/policies/channel-access.policy.js';
import { MessageMapper } from '../../messages/mappers/message.mapper.js';
import { AgentDispatcherService } from '../adapters/agent-dispatcher.service.js';
import type { UpdateAgentProfileDto } from '../dto/agent.dto.js';
import { AgentMapper } from '../mappers/agent.mapper.js';
import { AgentSeedService } from './agent-seed.service.js';

export interface AgentSessionVisibilityProvider {
  listSessionsForOrg(organizationId?: string | null, viewerId?: string | null): Promise<BotmuxSession[]>;
  listAsksForOrg(organizationId?: string | null, viewerId?: string | null): Promise<BotmuxPendingAsk[]>;
  sessionChannelAccess(
    sessionIds: string[],
    organizationId?: string | null,
    viewerId?: string | null,
  ): Promise<Map<string, boolean>>;
}

@Injectable()
export class AgentsService {
  private sessionProvider: AgentSessionVisibilityProvider | null = null;

  constructor(
    @Inject(DRIZZLE_DB) private readonly db: ChatDb,
    private readonly authService: AuthService,
    private readonly workspaceAccess: WorkspaceAccessPolicy,
    private readonly channelAccess: ChannelAccessPolicy,
    private readonly broadcast: BroadcastService,
    private readonly messageMapper: MessageMapper,
    private readonly dispatcher: AgentDispatcherService,
    private readonly agentMapper: AgentMapper,
    private readonly agentSeed: AgentSeedService,
    private readonly events: EventEmitter2,
  ) {}

  registerSessionProvider(provider: AgentSessionVisibilityProvider): void {
    this.sessionProvider = provider;
  }

  syncBotmuxAndSeedDefaults(): Promise<void> {
    return this.agentSeed.syncBotmuxAndSeedDefaults();
  }

  async listAgents(organizationId: string | null) {
    const visible = await this.dispatcher.listAgents(organizationId);
    return {
      agents: visible.map((agent) => this.agentMapper.toPublicAgent(agent)),
    };
  }

  async listParticipants(organizationId?: string | null) {
    const [filteredUsers, filteredAgents] = await Promise.all([
      organizationId
        ? this.db
            .select({ user: authSchema.user, customStatus: profileStatuses })
            .from(authSchema.user)
            .innerJoin(
              authSchema.member,
              and(
                eq(authSchema.member.userId, authSchema.user.id),
                eq(authSchema.member.organizationId, organizationId),
              ),
            )
            .leftJoin(
              profileStatuses,
              and(
                eq(profileStatuses.userId, authSchema.user.id),
                gt(profileStatuses.expiresAt, new Date()),
              ),
            )
            .where(eq(authSchema.user.kind, 'HUMAN'))
            .orderBy(asc(authSchema.user.createdAt))
        : this.db
            .select({ user: authSchema.user, customStatus: profileStatuses })
            .from(authSchema.user)
            .leftJoin(
              profileStatuses,
              and(
                eq(profileStatuses.userId, authSchema.user.id),
                gt(profileStatuses.expiresAt, new Date()),
              ),
            )
            .where(eq(authSchema.user.kind, 'HUMAN'))
            .orderBy(asc(authSchema.user.createdAt)),
      this.dispatcher.listAgents(organizationId),
    ]);

    const onlineUserIds = this.broadcast.getConnectedUserIds(organizationId);
    const humans = filteredUsers.map(({ user: u, customStatus }) => ({
      customStatus:
        organizationId && customStatus
          ? {
              text: customStatus.text,
              emoji: customStatus.emoji,
              expiresAt: customStatus.expiresAt.getTime(),
            }
          : undefined,
      id: u.id,
      name: this.authService.resolveDisplayName(u.name, u.email),
      role: 'human' as const,
      avatarUrl: u.image || undefined,
      status: onlineUserIds.has(u.id) ? ('online' as const) : ('offline' as const),
      createdAt: u.createdAt ? u.createdAt.getTime() : undefined,
    }));

    const agents = filteredAgents.map((a) => this.agentMapper.toParticipantAgent(a));
    return [...humans, ...agents];
  }

  async getAgentActivity(
    agentId: string,
    userId: string,
    orgId: string | null,
    channelId?: string,
  ) {
    if (channelId && !UUID_REGEX.test(channelId)) {
      throw new BadRequestException('Invalid channel ID');
    }
    if (!(await this.workspaceAccess.hasWorkspaceAccess(userId, orgId))) {
      throw new ForbiddenException('Forbidden');
    }
    const rows = await this.db
      .select({ message: messages })
      .from(messages)
      .innerJoin(channels, eq(messages.channelId, channels.id))
      .where(
        and(
          eq(messages.senderAgentId, agentId),
          isNull(messages.deletedAt),
          this.channelAccess.channelAccessCondition(userId),
          orgId ? eq(channels.organizationId, orgId) : undefined,
          channelId ? eq(channels.id, channelId) : undefined,
        ),
      )
      .orderBy(desc(messages.createdAt), desc(messages.id))
      .limit(100);
    return {
      messages: rows.reverse().map(({ message }) => this.messageMapper.formatMessageRow(message)),
    };
  }

  async getAgentDetail(agentId: string, viewerUserId: string, organizationId: string | null) {
    if (!(await this.workspaceAccess.hasWorkspaceAccess(viewerUserId, organizationId))) {
      throw new ForbiddenException('Forbidden');
    }
    const detail = await this.buildAgentDetail(agentId, viewerUserId, organizationId);
    if (!detail) {
      throw new NotFoundException('Agent not found');
    }
    return { agent: detail };
  }

  async updateAgent(
    agentId: string,
    actor: string | null,
    viewerUserId: string,
    organizationId: string | null,
    body: UpdateAgentProfileDto,
  ) {
    if (organizationId && !(await this.workspaceAccess.isOrgMember(agentId, organizationId))) {
      throw new NotFoundException('Agent not found');
    }
    const existing = await this.db
      .select()
      .from(agentProfiles)
      .where(eq(agentProfiles.agentId, agentId));
    const current = existing[0];
    const ownerAccess = sql`(${agentProfiles.ownerUserId} IS NULL OR ${agentProfiles.ownerUserId} = ${actor} OR
      EXISTS (SELECT 1 FROM ${authSchema.user} WHERE ${authSchema.user.id} = ${actor} AND ${authSchema.user.role} = 'admin'))`;

    const nextDisplayName =
      body.displayName !== undefined ? body.displayName?.trim() || null : (current?.displayName ?? null);
    const nextDescription =
      body.description !== undefined
        ? body.description?.trim().slice(0, 280) || null
        : (current?.description ?? null);
    const nextSystemPrompt =
      body.systemPrompt !== undefined ? body.systemPrompt ?? null : (current?.systemPrompt ?? null);
    const nextAvatarUrl =
      body.avatarUrl !== undefined ? body.avatarUrl?.trim() || null : (current?.avatarUrl ?? null);
    const nextArchived = body.archived !== undefined ? Boolean(body.archived) : (current?.archived ?? false);

    const updatedAgents = await this.db
      .insert(agentProfiles)
      .values({
        agentId,
        displayName: nextDisplayName,
        description: nextDescription,
        systemPrompt: nextSystemPrompt,
        avatarUrl: nextAvatarUrl,
        archived: nextArchived,
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: agentProfiles.agentId,
        setWhere: ownerAccess,
        set: {
          displayName: nextDisplayName,
          description: nextDescription,
          systemPrompt: nextSystemPrompt,
          avatarUrl: nextAvatarUrl,
          archived: nextArchived,
          updatedAt: new Date(),
        },
      })
      .returning({ id: agentProfiles.agentId });
    if (!updatedAgents.length) {
      throw new ForbiddenException('Only the agent owner can manage this agent');
    }

    if (body.displayName !== undefined || body.avatarUrl !== undefined) {
      await this.db
        .update(authSchema.user)
        .set({
          ...(nextDisplayName ? { name: nextDisplayName } : {}),
          ...(body.avatarUrl !== undefined ? { image: nextAvatarUrl } : {}),
          updatedAt: new Date(),
        })
        .where(and(eq(authSchema.user.id, agentId), eq(authSchema.user.kind, 'BOT')));
    }

    this.events.emit(EventNames.PresenceChanged, new PresenceChangedEvent(organizationId));
    const detail = await this.buildAgentDetail(agentId, viewerUserId, organizationId);
    return { agent: detail };
  }

  async buildAgentDetail(
    agentId: string,
    viewerUserId?: string,
    organizationId?: string | null,
  ) {
    if (organizationId && !(await this.workspaceAccess.isOrgMember(agentId, organizationId))) {
      return null;
    }
    const [resolvedAgent, memberRows, bindingRows, allChannels, allSessions, allAsks] =
      await Promise.all([
        this.dispatcher.getAgent(agentId),
        this.db.select().from(channelMembers).where(eq(channelMembers.agentId, agentId)),
        this.db.select().from(botmuxBindings).where(eq(botmuxBindings.botId, agentId)),
        this.db
          .select()
          .from(channels)
          .where(this.channelAccess.channelAccessCondition(viewerUserId))
          .orderBy(asc(channels.createdAt)),
        this.sessionProvider
          ? this.sessionProvider.listSessionsForOrg(organizationId, viewerUserId)
          : Promise.resolve([]),
        this.sessionProvider
          ? this.sessionProvider.listAsksForOrg(organizationId, viewerUserId)
          : Promise.resolve([]),
      ]);

    if (!resolvedAgent) return null;

    const visibleChannels = allChannels.filter((ch) =>
      this.channelAccess.channelBelongsToOrg(ch, organizationId),
    );
    const visibleChannelMap = new Map(visibleChannels.map((c) => [c.id, c]));
    const visibleChannelIds = visibleChannels.map((c) => c.id);

    const recentMsgRows =
      visibleChannelIds.length > 0
        ? await this.db
            .select()
            .from(messages)
            .where(
              and(
                eq(messages.senderAgentId, agentId),
                inArray(messages.channelId, visibleChannelIds),
                isNull(messages.deletedAt),
              ),
            )
            .orderBy(desc(messages.createdAt))
            .limit(8)
        : [];

    const visibleBindings = bindingRows.filter((b) => visibleChannelMap.has(b.channelId));
    const bindingByChannel = new Map(visibleBindings.map((b) => [b.channelId, b]));
    const bindingBySession = new Map(visibleBindings.map((b) => [b.sessionId, b]));

    const joinedChannels = memberRows
      .map((m) => {
        const ch = visibleChannelMap.get(m.channelId);
        if (!ch || ch.kind === 'dm') return null;
        const binding = bindingByChannel.get(ch.id);
        return {
          channelId: ch.id,
          name: ch.soloTitle || ch.name,
          topic: ch.topic,
          kind: ch.kind as 'channel' | 'dm',
          autoReply: m.autoReply,
          sessionId: binding?.sessionId,
        };
      })
      .filter((x): x is NonNullable<typeof x> => Boolean(x));

    const boundSessionIds = new Set(visibleBindings.map((b) => b.sessionId));
    const bindingAccess = this.sessionProvider
      ? await this.sessionProvider.sessionChannelAccess(
          [...boundSessionIds],
          organizationId,
          viewerUserId,
        )
      : new Map<string, boolean>();
    const agentSessions: Array<Record<string, unknown>> = allSessions
      .filter((s) => s.larkAppId === agentId || boundSessionIds.has(s.sessionId))
      .map((s) => {
        const binding = bindingBySession.get(s.sessionId);
        const ch = binding ? visibleChannelMap.get(binding.channelId) : undefined;
        return {
          ...s,
          state: s.state || s.status,
          channelId: ch?.id,
          channelName: ch?.soloTitle || ch?.name,
          channelKind: ch?.kind,
        };
      });

    const seenSessionIds = new Set(agentSessions.map((s) => String(s.sessionId)));
    for (const b of visibleBindings) {
      if (!seenSessionIds.has(b.sessionId) && bindingAccess.get(b.sessionId)) {
        const ch = visibleChannelMap.get(b.channelId);
        agentSessions.push({
          sessionId: b.sessionId,
          larkAppId: agentId,
          botName: resolvedAgent.defaultName,
          cliId: resolvedAgent.cliId || undefined,
          state: 'offline',
          title: ch ? `#${ch.soloTitle || ch.name}` : b.sessionId,
          channelId: ch?.id,
          channelName: ch?.soloTitle || ch?.name,
          channelKind: ch?.kind,
        });
      }
    }

    const pendingAsks = allAsks.filter((a) => a.larkAppId === agentId);
    const recentMessages = recentMsgRows.map((m) => {
      const ch = visibleChannelMap.get(m.channelId);
      return {
        id: m.id,
        channelId: m.channelId,
        channelName: ch?.soloTitle || ch?.name || m.channelId,
        channelKind: ch?.kind || 'channel',
        content: m.content,
        botmuxSessionId: m.botmuxSessionId || undefined,
        createdAt: m.createdAt.getTime(),
      };
    });

    return {
      id: agentId,
      name: resolvedAgent.name,
      botName: resolvedAgent.defaultName,
      cliId: resolvedAgent.cliId || 'agent',
      adapterType: resolvedAgent.adapterType,
      capabilities: resolvedAgent.capabilities,
      webhookUrl: resolvedAgent.webhookUrl,
      status: resolvedAgent.online ? ('online' as const) : ('offline' as const),
      workingDir: resolvedAgent.workingDir,
      description: resolvedAgent.description ?? '',
      systemPrompt: resolvedAgent.systemPrompt ?? '',
      avatarUrl: resolvedAgent.avatarUrl ?? '',
      archived: resolvedAgent.archived,
      updatedAt: resolvedAgent.updatedAt,
      channels: joinedChannels,
      sessions: agentSessions,
      pendingAsks,
      recentMessages,
    };
  }
}
