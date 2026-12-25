import {
  BadRequestException, ForbiddenException, Inject, Injectable, NotFoundException, Optional,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Prisma, type ChatPrismaClient } from '@bubai/db';
import type { BotmuxPendingAsk, BotmuxSession } from '@bubx/bot-adapters/runtimes/botmux/client';
import { AuthService } from '../../../auth/auth.service.js';
import { WorkspaceAccessPolicy } from '../../../auth/workspace-access.policy.js';
import { PRISMA_CLIENT } from '../../../common/constants/injection-tokens.js';
import { UUID_REGEX } from '../../../common/constants/patterns.js';
import {
  PresenceChangedEvent, type ChannelRow, type MessageRow,
} from '../../../common/events/domain-events.js';
import { EventNames } from '../../../common/events/event-names.js';
import { AppConfigService } from '../../../config/app-config.service.js';
import { BroadcastService } from '../../../realtime/broadcast.service.js';
import { ChannelAccessPolicy } from '../../channels/policies/channel-access.policy.js';
import { MessageMapper } from '../../messages/mappers/message.mapper.js';
import { AgentDispatcherService } from '../adapters/agent-dispatcher.service.js';
import type { UpdateAgentProfileDto } from '../dto/agent.dto.js';
import { AgentMapper } from '../mappers/agent.mapper.js';
import { AgentRuntimePolicy } from '../policies/agent-runtime.policy.js';
import { WorkspaceQuotaService } from '../../quotas/workspace-quota.service.js';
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
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    private readonly authService: AuthService,
    private readonly workspaceAccess: WorkspaceAccessPolicy,
    private readonly channelAccess: ChannelAccessPolicy,
    private readonly broadcast: BroadcastService,
    private readonly messageMapper: MessageMapper,
    private readonly dispatcher: AgentDispatcherService,
    private readonly agentMapper: AgentMapper,
    private readonly agentSeed: AgentSeedService,
    private readonly events: EventEmitter2,
    private readonly runtimePolicy: AgentRuntimePolicy,
    @Optional() private readonly config?: AppConfigService,
    @Optional() private readonly workspaceQuota?: WorkspaceQuotaService,
  ) {}

  registerSessionProvider(provider: AgentSessionVisibilityProvider): void { this.sessionProvider = provider; }
  syncBotmuxAndSeedDefaults(): Promise<void> { return this.agentSeed.syncBotmuxAndSeedDefaults(); }

  async listAgents(organizationId: string | null) {
    const visible = await this.dispatcher.listAgents(organizationId, { light: true });
    return { agents: visible.map((agent) => this.agentMapper.toPublicAgent(agent)) };
  }

  async listParticipants(organizationId?: string | null) {
    const now = new Date();
    const [filteredUsers, filteredAgents] = await Promise.all([
      this.prisma.$queryRaw<
        Array<{
          id: string;
          name: string;
          email: string;
          image: string | null;
          createdAt: Date | string | null;
          statusText: string | null;
          statusEmoji: string | null;
          statusExpiresAt: Date | string | null;
        }>
      >(Prisma.sql`
        SELECT u.id, u.name, u.email, u.image, u.created_at AS "createdAt",
          ps.text AS "statusText", ps.emoji AS "statusEmoji", ps.expires_at AS "statusExpiresAt"
        FROM "user" u
        ${
          organizationId
            ? Prisma.sql`INNER JOIN "member" m ON m.user_id = u.id AND m.organization_id = ${organizationId}`
            : Prisma.empty
        }
        LEFT JOIN profile_statuses ps ON ps.user_id = u.id AND ps.expires_at > ${now}
        WHERE u.kind = 'HUMAN'
        ORDER BY u.created_at ASC
      `),
      this.dispatcher.listAgents(organizationId, { light: true }),
    ]);

    const onlineUserIds = this.broadcast.getConnectedUserIds(organizationId);
    const humans = filteredUsers.map((u) => ({
      customStatus:
        organizationId && u.statusExpiresAt && u.statusText !== null && u.statusEmoji !== null
          ? {
              text: u.statusText,
              emoji: u.statusEmoji,
              expiresAt: new Date(u.statusExpiresAt).getTime(),
            }
          : undefined,
      id: u.id,
      name: this.authService.resolveDisplayName(u.name, u.email),
      role: 'human' as const,
      avatarUrl: u.image || undefined,
      status: onlineUserIds.has(u.id) ? ('online' as const) : ('offline' as const),
      createdAt: u.createdAt ? new Date(u.createdAt).getTime() : undefined,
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
    const rows = await this.prisma.$queryRaw<MessageRow[]>(Prisma.sql`
      SELECT
        m.id, m.channel_id AS "channelId", m.thread_id AS "threadId", m.reply_to_id AS "replyToId",
        m.agent_request_id AS "agentRequestId", m.sender_user_id AS "senderUserId",
        m.sender_agent_id AS "senderAgentId", m.content, m.card, m.attachments,
        m.botmux_session_id AS "botmuxSessionId", m.adapter_meta AS "adapterMeta",
        m.created_at AS "createdAt", m.updated_at AS "updatedAt", m.deleted_at AS "deletedAt"
      FROM messages m
      INNER JOIN channels c ON m.channel_id = c.id
      WHERE m.sender_agent_id = ${agentId}
        AND m.deleted_at IS NULL
        AND ${this.channelAccess.channelAccessSql(userId, 'c')}
        ${orgId ? Prisma.sql`AND c.organization_id = ${orgId}` : Prisma.empty}
        ${channelId ? Prisma.sql`AND c.id = ${channelId}::uuid` : Prisma.empty}
      ORDER BY m.created_at DESC, m.id DESC
      LIMIT 100
    `);
    return {
      messages: rows.reverse().map((message) =>
        this.messageMapper.formatMessageRow({
          ...message,
          createdAt: new Date(message.createdAt),
          updatedAt: message.updatedAt ? new Date(message.updatedAt) : null,
          deletedAt: message.deletedAt ? new Date(message.deletedAt) : null,
        }),
      ),
    };
  }

  async getAgentDetail(
    agentId: string,
    viewerUserId: string,
    organizationId: string | null,
    actorUserId?: string | null,
  ) {
    if (!(await this.workspaceAccess.hasWorkspaceAccess(viewerUserId, organizationId))) {
      throw new ForbiddenException('Forbidden');
    }
    const detail = await this.buildAgentDetail(agentId, viewerUserId, organizationId, actorUserId);
    if (!detail) throw new NotFoundException('Agent not found');
    return { agent: detail };
  }

  private async checkCanManage(
    agent: { ownerUserId: string | null; organizationId: string | null },
    actor: string | null | undefined,
    viewerUserId?: string,
    organizationId?: string | null,
  ): Promise<boolean> {
    return typeof this.runtimePolicy.canManageAgent === 'function'
      ? this.runtimePolicy.canManageAgent(agent, actor, viewerUserId, organizationId)
      : this.runtimePolicy.canManageRuntime(agent, actor, viewerUserId, organizationId);
  }

  async updateAgent(
    agentId: string,
    actor: string | null,
    viewerUserId: string,
    organizationId: string | null,
    body: UpdateAgentProfileDto,
  ) {
    if (!(await this.workspaceAccess.hasWorkspaceAccess(viewerUserId, organizationId))) {
      throw new ForbiddenException('Forbidden');
    }
    if (organizationId && !(await this.workspaceAccess.isOrgMember(agentId, organizationId))) {
      throw new NotFoundException('Agent not found');
    }
    const current = await this.prisma.agentProfile.findUnique({ where: { agentId } });
    const canManage = await this.checkCanManage(
      { ownerUserId: current?.ownerUserId ?? null, organizationId: current?.organizationId ?? organizationId ?? null },
      actor, viewerUserId, organizationId,
    );
    if (!canManage) {
      throw new ForbiddenException({
        code: 'AGENT_MANAGE_FORBIDDEN',
        message: 'Only the agent owner or workspace admin can manage this agent',
      });
    }

    const nextDisplayName = body.displayName !== undefined ? body.displayName?.trim() || null : (current?.displayName ?? null);
    const nextDescription = body.description !== undefined ? body.description?.trim().slice(0, 280) || null : (current?.description ?? null);
    const nextSystemPrompt = body.systemPrompt !== undefined ? body.systemPrompt ?? null : (current?.systemPrompt ?? null);
    const nextAvatarUrl = body.avatarUrl !== undefined ? body.avatarUrl?.trim() || null : (current?.avatarUrl ?? null);
    const nextArchived = body.archived !== undefined ? Boolean(body.archived) : (current?.archived ?? false);
    const quotaOrgId = current?.organizationId ?? organizationId ?? null;
    if (quotaOrgId && ((!current && !nextArchived) || (current?.archived === true && !nextArchived))) {
      await this.workspaceQuota?.assertCanAddMember(quotaOrgId, { includePendingInvitations: true });
    }
    let nextWebhookUrl = current?.webhookUrl ?? null;
    if (body.webhookUrl !== undefined) {
      if (!body.webhookUrl?.trim()) nextWebhookUrl = null;
      else {
        const check = this.dispatcher.webhook.validateWebhookUrl(body.webhookUrl);
        if (!check.ok) throw new BadRequestException(check.error);
        nextWebhookUrl = check.url;
      }
    }
    const now = new Date();
    const updateGuardSql = !actor && !this.config?.authRequired
      ? Prisma.sql`WHERE agent_profiles.owner_user_id IS NULL OR agent_profiles.owner_user_id = ${viewerUserId}`
      : Prisma.sql`WHERE agent_profiles.owner_user_id = ${actor}
          OR EXISTS (SELECT 1 FROM "user" u WHERE u.id = ${actor} AND u.role = 'admin')
          OR EXISTS (
            SELECT 1 FROM "member" m
            WHERE m.organization_id = COALESCE(agent_profiles.organization_id, ${organizationId})
              AND m.user_id = ${actor} AND m.role IN ('owner', 'admin')
          )`;
    const updatedAgents = await this.prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      INSERT INTO agent_profiles (agent_id, display_name, description, system_prompt, avatar_url, webhook_url, archived, updated_at)
      VALUES (${agentId}, ${nextDisplayName}, ${nextDescription}, ${nextSystemPrompt}, ${nextAvatarUrl}, ${nextWebhookUrl}, ${nextArchived}, ${now})
      ON CONFLICT (agent_id) DO UPDATE SET
        display_name = EXCLUDED.display_name, description = EXCLUDED.description,
        system_prompt = EXCLUDED.system_prompt, avatar_url = EXCLUDED.avatar_url,
        webhook_url = EXCLUDED.webhook_url, archived = EXCLUDED.archived, updated_at = EXCLUDED.updated_at
      ${updateGuardSql}
      RETURNING agent_id AS id
    `);
    if (!updatedAgents.length) {
      throw new ForbiddenException({
        code: 'AGENT_MANAGE_FORBIDDEN',
        message: 'Only the agent owner or workspace admin can manage this agent',
      });
    }
    if (nextArchived || !nextWebhookUrl) {
      this.dispatcher.webhook.unregisterWebhookAgent(agentId);
    } else {
      const caps = Array.isArray(current?.capabilities) ? (current.capabilities as string[]) : undefined;
      this.dispatcher.webhook.registerWebhookAgent(agentId, nextWebhookUrl, caps);
    }

    if (body.displayName !== undefined || body.avatarUrl !== undefined) {
      await this.prisma.user.updateMany({
        where: { id: agentId, kind: 'BOT' },
        data: {
          ...(nextDisplayName ? { name: nextDisplayName } : {}),
          ...(body.avatarUrl !== undefined ? { image: nextAvatarUrl } : {}),
          updatedAt: new Date(),
        },
      });
    }

    this.events.emit(EventNames.PresenceChanged, new PresenceChangedEvent(organizationId));
    const detail = await this.buildAgentDetail(agentId, viewerUserId, organizationId, actor);
    return { agent: detail };
  }

  async buildAgentDetail(
    agentId: string,
    viewerUserId?: string,
    organizationId?: string | null,
    actorUserId?: string | null,
  ) {
    if (organizationId && !(await this.workspaceAccess.isOrgMember(agentId, organizationId))) {
      return null;
    }
    const [resolvedAgent, memberRows, bindingRows, allChannels, allSessions, allAsks] =
      await Promise.all([
        this.dispatcher.getAgent(agentId),
        this.prisma.channelMember.findMany({ where: { agentId } }),
        this.prisma.botmuxBinding.findMany({ where: { botId: agentId } }),
        this.prisma.$queryRaw<ChannelRow[]>(Prisma.sql`
          SELECT
            c.id, c.name, c.topic,
            c.ttl_seconds AS "ttlSeconds",
            c.expires_at AS "expiresAt",
            c.visibility, c.kind,
            c.reply_mode AS "replyMode",
            c.max_agent_mention_hops AS "maxAgentMentionHops",
            c.archived,
            c.auto_title_status AS "autoTitleStatus",
            c.dm_key AS "dmKey",
            c.organization_id AS "organizationId",
            c.created_by_user_id AS "createdByUserId",
            c.created_at AS "createdAt"
          FROM channels c
          WHERE ${this.channelAccess.channelAccessSql(viewerUserId, 'c')}
          ORDER BY c.created_at ASC
        `),
        this.sessionProvider
          ? this.sessionProvider.listSessionsForOrg(organizationId, viewerUserId)
          : Promise.resolve([]),
        this.sessionProvider
          ? this.sessionProvider.listAsksForOrg(organizationId, viewerUserId)
          : Promise.resolve([]),
      ]);

    if (!resolvedAgent) return null;

    const canManage = await this.checkCanManage(resolvedAgent, actorUserId, viewerUserId, organizationId);

    const visibleChannels = allChannels.filter((ch) =>
      this.channelAccess.channelBelongsToOrg(ch, organizationId),
    );
    const visibleChannelMap = new Map(visibleChannels.map((c) => [c.id, c]));
    const visibleChannelIds = visibleChannels.map((c) => c.id);

    const recentMsgRows =
      visibleChannelIds.length > 0
        ? await this.prisma.message.findMany({
            where: {
              senderAgentId: agentId,
              channelId: { in: visibleChannelIds },
              deletedAt: null,
            },
            orderBy: { createdAt: 'desc' },
            take: 8,
          })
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
          name: ch.name,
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
          channelName: ch?.name,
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
          title: ch ? `#${ch.name}` : b.sessionId,
          channelId: ch?.id,
          channelName: ch?.name,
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
        channelName: ch?.name || m.channelId,
        channelKind: ch?.kind || 'channel',
        content: m.content,
        botmuxSessionId: m.botmuxSessionId || undefined,
        createdAt: m.createdAt.getTime(),
      };
    });

    return {
      id: agentId, name: resolvedAgent.name, botName: resolvedAgent.defaultName,
      cliId: resolvedAgent.cliId || 'agent', adapterType: resolvedAgent.adapterType,
      capabilities: resolvedAgent.capabilities, webhookUrl: resolvedAgent.webhookUrl,
      status: resolvedAgent.online ? ('online' as const) : ('offline' as const),
      workingDir: resolvedAgent.workingDir, description: resolvedAgent.description ?? '',
      systemPrompt: resolvedAgent.systemPrompt ?? '', avatarUrl: resolvedAgent.avatarUrl ?? '',
      archived: resolvedAgent.archived, updatedAt: resolvedAgent.updatedAt,
      canManage, canManageRuntime: canManage,
      runtime: resolvedAgent.runtime ?? {}, runtimeSchema: resolvedAgent.runtimeSchema,
      channels: joinedChannels, sessions: agentSessions, pendingAsks, recentMessages,
    };
  }
}
