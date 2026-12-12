import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { botCredentials } from '@bubai/auth';
import type { ChatPrismaClient } from '@bubai/db';
import { AuthService } from '../../../auth/auth.service.js';
import { WorkspaceAccessPolicy } from '../../../auth/workspace-access.policy.js';
import { PRISMA_CLIENT } from '../../../common/constants/injection-tokens.js';
import type { WorkspaceAccessVerification } from '../../../common/decorators/current-user.decorator.js';
import { PresenceChangedEvent, type ChannelRow } from '../../../common/events/domain-events.js';
import { EventNames } from '../../../common/events/event-names.js';
import { AppConfigService } from '../../../config/app-config.service.js';
import { ChannelAccessPolicy } from '../../channels/policies/channel-access.policy.js';
import { ChannelMembersService } from '../../channels/services/channel-members.service.js';
import { AgentDispatcherService } from '../adapters/agent-dispatcher.service.js';
import { WebhookAgentAdapter } from '../adapters/webhook-agent.adapter.js';
import type { ProvisionAgentDto } from '../dto/agent-provision.dto.js';
import { AgentMapper } from '../mappers/agent.mapper.js';
import { AgentRuntimePolicy } from '../policies/agent-runtime.policy.js';
import { WorkspaceQuotaService } from '../../quotas/workspace-quota.service.js';

@Injectable()
export class AgentProvisionService {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    private readonly authService: AuthService,
    private readonly workspaceAccess: WorkspaceAccessPolicy,
    private readonly channelAccess: ChannelAccessPolicy,
    private readonly channelMembersService: ChannelMembersService,
    private readonly dispatcher: AgentDispatcherService,
    private readonly webhookAdapter: WebhookAgentAdapter,
    private readonly agentMapper: AgentMapper,
    private readonly events: EventEmitter2,
    private readonly runtimePolicy: AgentRuntimePolicy,
    @Optional() private readonly config?: AppConfigService,
    @Optional() private readonly workspaceQuota?: WorkspaceQuotaService,
  ) {}

  async provisionAgent(params: {
    userId: string;
    authUserId: string | null;
    sessionOrgId: string | null;
    body: ProvisionAgentDto;
    verifiedWorkspace?: WorkspaceAccessVerification;
  }) {
    const { userId, authUserId, sessionOrgId, body, verifiedWorkspace } = params;
    const name = body?.name?.trim();
    if (!name) {
      throw new BadRequestException('name is required');
    }

    if (body?.issueKey && body?.keyScope === 'bot-server') {
      let isAdmin = false;
      if (authUserId) {
        const caller = await this.prisma.user.findUnique({
          where: { id: authUserId },
          select: { role: true },
        });
        isAdmin = caller?.role === 'admin';
      }
      if (!isAdmin) {
        throw new ForbiddenException('Forbidden: only admins can issue bot-server keys');
      }
    }

    let validatedWebhookUrl: string | null | undefined;
    if (body?.webhookUrl !== undefined) {
      if (body.webhookUrl === null || !body.webhookUrl.trim()) {
        validatedWebhookUrl = null;
      } else {
        const check = this.webhookAdapter.validateWebhookUrl(body.webhookUrl);
        if (!check.ok) {
          throw new BadRequestException(check.error);
        }
        validatedWebhookUrl = check.url;
      }
    }

    const rawChannelId = body?.channelId?.trim();
    const rawChannelName = body?.channelName?.trim().replace(/^#/, '');
    const requestedCommunity = body?.organizationId?.trim() || body?.community?.trim();

    let authOrgId = sessionOrgId;
    let verifiedOrgRole: string | null | undefined =
      !requestedCommunity &&
      authOrgId &&
      authUserId &&
      verifiedWorkspace?.userId === authUserId &&
      verifiedWorkspace?.orgId === authOrgId
        ? verifiedWorkspace.role
        : undefined;

    if (authUserId && (requestedCommunity || !authOrgId)) {
      const memberships = await this.prisma.member.findMany({
        where: { userId: authUserId },
        include: {
          organization: {
            select: { id: true, name: true, slug: true },
          },
        },
      });
      const userOrgs = memberships.map((m) => m.organization);

      if (requestedCommunity) {
        const lower = requestedCommunity.toLowerCase();
        const matchedMembership =
          memberships.find(
            (m) =>
              m.organization.id === requestedCommunity ||
              m.organization.slug === requestedCommunity ||
              m.organization.name === requestedCommunity,
          ) ??
          memberships.find(
            (m) =>
              m.organization.slug.toLowerCase() === lower ||
              m.organization.name.toLowerCase() === lower,
          );
        if (!matchedMembership) {
          throw new NotFoundException(
            `Community "${requestedCommunity}" not found or you are not a member`,
          );
        }
        authOrgId = matchedMembership.organization.id;
        verifiedOrgRole = matchedMembership.role ?? null;
      } else if (memberships.length === 1) {
        authOrgId = memberships[0]!.organization.id;
        verifiedOrgRole = memberships[0]!.role ?? null;
      } else if (memberships.length > 1) {
        let inferredMembership: (typeof memberships)[number] | undefined;
        if (rawChannelId) {
          const ch = await this.prisma.channel.findUnique({ where: { id: rawChannelId } });
          if (ch?.organizationId) {
            inferredMembership = memberships.find((m) => m.organization.id === ch.organizationId);
          }
        }
        if (inferredMembership) {
          authOrgId = inferredMembership.organization.id;
          verifiedOrgRole = inferredMembership.role ?? null;
        } else {
          const names = userOrgs.map((o) => `${o.name} (${o.slug})`).join(', ');
          throw new BadRequestException(
            `No active community selected. You belong to multiple communities: ${names}. Run "bub community use <name|slug|id>" or pass --community <name|slug|id>.`,
          );
        }
      }
    }

    if (authOrgId && verifiedOrgRole === undefined) {
      if (!authUserId) {
        throw new ForbiddenException('Community membership required');
      }
      if (typeof this.workspaceAccess.getWorkspaceAccess === 'function') {
        const access = await this.workspaceAccess.getWorkspaceAccess(authUserId, authOrgId);
        if (!access.allowed) {
          throw new ForbiddenException('Community membership required');
        }
        verifiedOrgRole = access.role;
      } else if (!(await this.workspaceAccess.isOrgMember(authUserId, authOrgId))) {
        throw new ForbiddenException('Community membership required');
      }
    }

    let targetChannel: ChannelRow | undefined;
    if (rawChannelId || rawChannelName) {
      const ch = rawChannelId
        ? await this.prisma.channel.findUnique({ where: { id: rawChannelId } })
        : await this.prisma.channel.findFirst({
            where: {
              name: rawChannelName!,
              ...(authOrgId ? { organizationId: authOrgId } : {}),
            },
          });
      if (
        !ch ||
        !this.channelAccess.channelBelongsToOrg(ch, authOrgId) ||
        !(await this.channelAccess.canReadChannel(
          ch,
          userId,
          verifiedOrgRole !== undefined && authOrgId ? { verifiedOrgId: authOrgId } : undefined,
        ))
      ) {
        throw new NotFoundException('Channel not found');
      }
      targetChannel = ch;
    }

    const adapterType = body?.adapterType ?? (validatedWebhookUrl ? 'webhook' : 'gateway');
    const externalId = body?.externalId?.trim() || body?.agentId?.trim() || undefined;
    const requestedAgentId = body?.agentId?.trim();

    const findExistingAgent = async () => {
      if (!requestedAgentId && !externalId) return undefined;
      const orConditions: Array<Record<string, unknown>> = [];
      if (requestedAgentId) {
        orConditions.push({ agentId: requestedAgentId });
      }
      if (externalId) {
        orConditions.push(
          authOrgId
            ? { organizationId: authOrgId, adapterType, externalId }
            : {
                OR: [{ organizationId: null }, { organizationId: '' }],
                adapterType,
                externalId,
              },
        );
      }
      const rows = await this.prisma.agentProfile.findMany({
        where: { OR: orConditions },
        take: 2,
      });
      const matched =
        rows.find((row) => requestedAgentId && row.agentId === requestedAgentId) ?? rows[0];
      if (!matched) return undefined;
      const crossOrg =
        (authOrgId && matched.organizationId && matched.organizationId !== authOrgId) ||
        (Boolean(this.config?.authRequired) &&
          (matched.organizationId ?? null) !== (authOrgId ?? null));
      if (crossOrg) {
        throw new ForbiddenException({
          code: 'AGENT_WORKSPACE_MISMATCH',
          message: 'Agent belongs to a different workspace',
        });
      }
      return matched;
    };

    let existing = await findExistingAgent();
    const manageOpts =
      verifiedOrgRole !== undefined && authOrgId
        ? { verifiedOrgId: authOrgId, verifiedOrgRole }
        : undefined;
    const mayManage = (row: { ownerUserId: string | null; organizationId: string | null }) =>
      this.runtimePolicy.canManageAgent(row, authUserId, userId, authOrgId, manageOpts);
    if (existing && !(await mayManage(existing))) {
      throw new ForbiddenException({
        code: 'AGENT_MANAGE_FORBIDDEN',
        message: 'Only the agent owner or workspace admin can manage this agent',
      });
    }
    if (!existing && authOrgId) {
      await this.workspaceQuota?.assertCanAddMember(authOrgId, { includePendingInvitations: true });
    }

    const canManageUnowned = await this.runtimePolicy.canManageAgent(
      { ownerUserId: null, organizationId: authOrgId ?? null },
      authUserId,
      userId,
      authOrgId,
      manageOpts,
    );

    let agentId =
      existing?.agentId ||
      body?.agentId?.trim() ||
      `agent_${name.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'bot'}_${randomUUID().slice(0, 6)}`;

    try {
      await this.dispatcher.upsertAgents(
        [
          {
            agentId,
            organizationId: authOrgId ?? existing?.organizationId ?? null,
            ownerUserId: existing?.ownerUserId ?? authUserId ?? null,
            adapterType,
            externalId: externalId ?? agentId,
            defaultName: name,
            description: body?.description,
            systemPrompt: body?.systemPrompt,
            avatarUrl: body?.avatarUrl,
            cliId: body?.cliId,
            workingDir: body?.workingDir,
            capabilities: body?.capabilities,
            webhookUrl: validatedWebhookUrl,
            webhookSecret: body?.webhookSecret,
            touchLastSeen: Boolean(validatedWebhookUrl),
          },
        ],
        canManageUnowned ? undefined : { ownerId: authUserId, allowUnowned: false },
      );
    } catch (err) {
      const raced = await findExistingAgent();
      if (!raced) throw err;
      if (!(await mayManage(raced))) {
        throw new ForbiddenException({
          code: 'AGENT_MANAGE_FORBIDDEN',
          message: 'Only the agent owner or workspace admin can manage this agent',
        });
      }
      const code =
        (err as { code?: string; cause?: { code?: string } }).cause?.code ??
        (err as { code?: string }).code;
      if (code !== '23505' && code !== 'P2002') throw err;
      existing = raced;
      agentId = raced.agentId;
    }

    let apiKey: string | undefined;
    if (authUserId) {
      const auth = this.authService.auth;
      const botEmail = `${agentId.replace(/[^a-zA-Z0-9._-]+/g, '_').toLowerCase()}@bot.bubai.local`;
      try {
        await auth.api.createBotUser({
          body: { id: agentId, name, email: botEmail, createdByUserId: authUserId },
        });
      } catch {
        // Already exists
      }

      if (authOrgId) {
        const existingOrgMember = await this.prisma.member.findFirst({
          where: { organizationId: authOrgId, userId: agentId },
          select: { id: true },
        });
        if (!existingOrgMember) {
          try {
            await this.prisma.member.create({
              data: {
                id: randomUUID(),
                organizationId: authOrgId,
                userId: agentId,
                role: 'member',
                createdAt: new Date(),
              },
            });
          } catch {
            // Ignore duplicate race
          }
        }
      }

      if (body?.issueKey) {
        const scope = body.keyScope === 'bot-server' ? 'bot-server' : 'bot';
        const issued = await botCredentials(auth.api, scope).issueBotKey(agentId, {
          name: `cli-${adapterType}`,
        });
        this.authService.invalidateBotKeyCacheForUser?.(agentId);
        apiKey = issued.key;
      }
    }

    let joinedChannelId: string | undefined;
    if (targetChannel) {
      joinedChannelId = targetChannel.id;
      const existingMember = await this.prisma.channelMember.findFirst({
        where: { channelId: targetChannel.id, agentId },
      });
      if (existingMember) {
        if (body?.autoReply !== undefined) {
          await this.prisma.channelMember.update({
            where: { id: existingMember.id },
            data: { autoReply: Boolean(body.autoReply) },
          });
        }
      } else {
        await this.prisma.channelMember.create({
          data: {
            channelId: targetChannel.id,
            agentId,
            autoReply: Boolean(body?.autoReply),
          },
        });
      }
      this.channelAccess.invalidateBotChannelMember?.(targetChannel.id, agentId);
      await this.channelMembersService.broadcastChannelMembers(targetChannel.id, targetChannel);
    }

    const resolvedAgent = await this.dispatcher.getAgent(agentId);
    this.events.emit(EventNames.PresenceChanged, new PresenceChangedEvent(authOrgId));

    return {
      status: existing ? 200 : 201,
      body: {
        ok: true,
        created: !existing,
        agent: resolvedAgent
          ? this.agentMapper.toPublicAgent(resolvedAgent)
          : {
              id: agentId,
              name,
              role: 'agent' as const,
              status: 'offline' as const,
              adapterType,
              capabilities: body?.capabilities ?? [],
            },
        ...(authOrgId ? { organizationId: authOrgId } : {}),
        ...(joinedChannelId ? { channelId: joinedChannelId } : {}),
        ...(apiKey ? { apiKey } : {}),
        provisionedBy: userId,
      },
    };
  }
}
