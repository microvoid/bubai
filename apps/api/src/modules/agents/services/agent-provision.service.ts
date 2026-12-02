import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { authSchema, botCredentials } from '@bubai/auth';
import {
  agentProfiles,
  and,
  channelMembers,
  channels,
  eq,
  sql,
  type ChatDb,
} from '@buzz-botmux/db';
import { AuthService } from '../../../auth/auth.service.js';
import { WorkspaceAccessPolicy } from '../../../auth/workspace-access.policy.js';
import { DRIZZLE_DB } from '../../../common/constants/injection-tokens.js';
import { PresenceChangedEvent, type ChannelRow } from '../../../common/events/domain-events.js';
import { EventNames } from '../../../common/events/event-names.js';
import { ChannelAccessPolicy } from '../../channels/policies/channel-access.policy.js';
import { ChannelMembersService } from '../../channels/services/channel-members.service.js';
import { AgentDispatcherService } from '../adapters/agent-dispatcher.service.js';
import { WebhookAgentAdapter } from '../adapters/webhook-agent.adapter.js';
import type { ProvisionAgentDto } from '../dto/agent-provision.dto.js';
import { AgentMapper } from '../mappers/agent.mapper.js';

@Injectable()
export class AgentProvisionService {
  constructor(
    @Inject(DRIZZLE_DB) private readonly db: ChatDb,
    private readonly authService: AuthService,
    private readonly workspaceAccess: WorkspaceAccessPolicy,
    private readonly channelAccess: ChannelAccessPolicy,
    private readonly channelMembersService: ChannelMembersService,
    private readonly dispatcher: AgentDispatcherService,
    private readonly webhookAdapter: WebhookAgentAdapter,
    private readonly agentMapper: AgentMapper,
    private readonly events: EventEmitter2,
  ) {}

  async provisionAgent(params: {
    userId: string;
    authUserId: string | null;
    sessionOrgId: string | null;
    body: ProvisionAgentDto;
  }) {
    const { userId, authUserId, sessionOrgId, body } = params;
    const name = body?.name?.trim();
    if (!name) {
      throw new BadRequestException('name is required');
    }

    let isAdmin = false;
    if (authUserId) {
      const [caller] = await this.db
        .select({ role: authSchema.user.role })
        .from(authSchema.user)
        .where(eq(authSchema.user.id, authUserId))
        .limit(1);
      isAdmin = caller?.role === 'admin';
    }
    if (body?.issueKey && body?.keyScope === 'bot-server' && !isAdmin) {
      throw new ForbiddenException('Forbidden: only admins can issue bot-server keys');
    }

    let validatedWebhookUrl: string | undefined;
    if (body?.webhookUrl !== undefined && body.webhookUrl.trim()) {
      const check = this.webhookAdapter.validateWebhookUrl(body.webhookUrl);
      if (!check.ok) {
        throw new BadRequestException(check.error);
      }
      validatedWebhookUrl = check.url;
    }

    const rawChannelId = body?.channelId?.trim();
    const rawChannelName = body?.channelName?.trim().replace(/^#/, '');
    const requestedCommunity = body?.organizationId?.trim() || body?.community?.trim();

    let authOrgId = sessionOrgId;
    if (authUserId && (requestedCommunity || !authOrgId)) {
      const userOrgs = await this.db
        .select({
          id: authSchema.organization.id,
          name: authSchema.organization.name,
          slug: authSchema.organization.slug,
        })
        .from(authSchema.member)
        .innerJoin(
          authSchema.organization,
          eq(authSchema.member.organizationId, authSchema.organization.id),
        )
        .where(eq(authSchema.member.userId, authUserId));

      if (requestedCommunity) {
        const lower = requestedCommunity.toLowerCase();
        const matched =
          userOrgs.find(
            (o) =>
              o.id === requestedCommunity ||
              o.slug === requestedCommunity ||
              o.name === requestedCommunity,
          ) ??
          userOrgs.find(
            (o) => o.slug.toLowerCase() === lower || o.name.toLowerCase() === lower,
          );
        if (!matched) {
          throw new NotFoundException(
            `Community "${requestedCommunity}" not found or you are not a member`,
          );
        }
        authOrgId = matched.id;
      } else if (userOrgs.length === 1) {
        authOrgId = userOrgs[0]!.id;
      } else if (userOrgs.length > 1) {
        let inferredFromChannel: string | null = null;
        if (rawChannelId) {
          const [ch] = await this.db.select().from(channels).where(eq(channels.id, rawChannelId));
          if (ch?.organizationId && userOrgs.some((o) => o.id === ch.organizationId)) {
            inferredFromChannel = ch.organizationId;
          }
        }
        if (inferredFromChannel) {
          authOrgId = inferredFromChannel;
        } else {
          const names = userOrgs.map((o) => `${o.name} (${o.slug})`).join(', ');
          throw new BadRequestException(
            `No active community selected. You belong to multiple communities: ${names}. Run "bub community use <name|slug|id>" or pass --community <name|slug|id>.`,
          );
        }
      }
    }

    if (authOrgId && (!authUserId || !(await this.workspaceAccess.isOrgMember(authUserId, authOrgId)))) {
      throw new ForbiddenException('Community membership required');
    }

    let targetChannel: ChannelRow | undefined;
    if (rawChannelId || rawChannelName) {
      const [ch] = rawChannelId
        ? await this.db.select().from(channels).where(eq(channels.id, rawChannelId))
        : await this.db
            .select()
            .from(channels)
            .where(
              authOrgId
                ? and(eq(channels.name, rawChannelName!), eq(channels.organizationId, authOrgId))
                : eq(channels.name, rawChannelName!),
            );
      if (
        !ch ||
        !this.channelAccess.channelBelongsToOrg(ch, authOrgId) ||
        !(await this.channelAccess.canReadChannel(ch, userId))
      ) {
        throw new NotFoundException('Channel not found');
      }
      if (ch.soloAgentId) {
        throw new ForbiddenException('Solo chats have a fixed assistant and owner');
      }
      targetChannel = ch;
    }

    const adapterType = body?.adapterType ?? (validatedWebhookUrl ? 'webhook' : 'gateway');
    const externalId = body?.externalId?.trim() || body?.agentId?.trim() || undefined;
    const requestedAgentId = body?.agentId?.trim();

    const findExistingAgent = async () => {
      if (!requestedAgentId && !externalId) return undefined;
      const matchConditions = [
        ...(requestedAgentId ? [sql`${agentProfiles.agentId} = ${requestedAgentId}`] : []),
        ...(externalId
          ? [
              sql`(COALESCE(${agentProfiles.organizationId}, '') = ${authOrgId ?? ''} AND ${agentProfiles.adapterType} = ${adapterType} AND ${agentProfiles.externalId} = ${externalId})`,
            ]
          : []),
      ];
      const rows = await this.db
        .select()
        .from(agentProfiles)
        .where(sql.join(matchConditions, sql` OR `))
        .limit(2);
      return rows.find((row) => requestedAgentId && row.agentId === requestedAgentId) ?? rows[0];
    };

    let existing = await findExistingAgent();
    const mayManage = (row: typeof agentProfiles.$inferSelect) =>
      !row.ownerUserId || row.ownerUserId === authUserId || isAdmin;
    if (existing && !mayManage(existing)) {
      throw new ForbiddenException('Only the agent owner can manage this agent');
    }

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
          },
        ],
        isAdmin
          ? undefined
          : sql`(${agentProfiles.ownerUserId} IS NULL OR ${agentProfiles.ownerUserId} = ${authUserId})`,
      );
    } catch (err) {
      const raced = await findExistingAgent();
      if (!raced) throw err;
      if (!mayManage(raced)) {
        throw new ForbiddenException('Only the agent owner can manage this agent');
      }
      const code =
        (err as { code?: string; cause?: { code?: string } }).cause?.code ??
        (err as { code?: string }).code;
      if (code !== '23505') throw err;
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
        const existingOrgMember = await this.db
          .select({ id: authSchema.member.id })
          .from(authSchema.member)
          .where(
            and(
              eq(authSchema.member.organizationId, authOrgId),
              eq(authSchema.member.userId, agentId),
            ),
          )
          .limit(1);
        if (existingOrgMember.length === 0) {
          try {
            await this.db.insert(authSchema.member).values({
              id: randomUUID(),
              organizationId: authOrgId,
              userId: agentId,
              role: 'member',
              createdAt: new Date(),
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
        apiKey = issued.key;
      }
    }

    let joinedChannelId: string | undefined;
    if (targetChannel) {
      joinedChannelId = targetChannel.id;
      const existingMember = await this.db
        .select()
        .from(channelMembers)
        .where(
          and(
            eq(channelMembers.channelId, targetChannel.id),
            eq(channelMembers.agentId, agentId),
          ),
        );
      if (existingMember.length > 0) {
        if (body?.autoReply !== undefined) {
          await this.db
            .update(channelMembers)
            .set({ autoReply: Boolean(body.autoReply) })
            .where(eq(channelMembers.id, existingMember[0]!.id));
        }
      } else {
        await this.db.insert(channelMembers).values({
          channelId: targetChannel.id,
          agentId,
          autoReply: Boolean(body?.autoReply),
        });
      }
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
