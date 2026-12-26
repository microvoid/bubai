import { Inject, Injectable, Optional } from '@nestjs/common';
import {
  buildAgentRuntimeSchema, RUNTIME_CONFIG_CAPABILITY,
  sanitizeReportedRuntimeConfig, type AgentRuntimeConfig,
} from '@bubx/bot-adapters/runtimes/cli/schema';
import type {
  BotmuxHealthStatus, BotmuxPendingAsk, BotmuxSession, DashboardAskAnswerRequest,
} from '@bubx/bot-adapters/runtimes/botmux/client';
import { Prisma, type ChatPrismaClient } from '@bubai/db';
import { PRISMA_CLIENT } from '../../../common/constants/injection-tokens.js';
import { AppConfigService } from '../../../config/app-config.service.js';
import type {
  AgentAdapterType, AgentRegistrationInput, ResolvedAgent, TurnDispatchRequest, TurnDispatchResult,
} from './agent-adapter.interface.js';
import { BotGatewayAdapter } from './bot-gateway.adapter.js';
import { BotmuxAgentAdapter } from './botmux-agent.adapter.js';
import { WebhookAgentAdapter } from './webhook-agent.adapter.js';

@Injectable()
export class AgentDispatcherService {
  static readonly DEFAULT_HEARTBEAT_TTL_MS = 90_000;
  private readonly httpHeartbeats = new Map<string, { expiresAt: number; capabilities?: string[] }>();

  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    readonly botmux: BotmuxAgentAdapter,
    readonly gateway: BotGatewayAdapter,
    readonly webhook: WebhookAgentAdapter,
    @Optional() private readonly config?: AppConfigService,
  ) {}

  async upsertAgents(
    inputs: AgentRegistrationInput[],
    ownerGuard?: { ownerId: string | null; allowUnowned?: boolean },
  ): Promise<void> {
    if (inputs.length === 0) return;
    const now = new Date();
    for (const input of inputs) {
      const agentId = input.agentId?.trim();
      if (!agentId) continue;

      const existing = await this.prisma.agentProfile.findUnique({
        where: { agentId },
      });

      const adapterType = input.adapterType ?? (existing?.adapterType as AgentAdapterType | undefined) ?? 'botmux';
      const organizationId = input.organizationId !== undefined ? input.organizationId : (existing?.organizationId ?? null);
      const ownerUserId = input.ownerUserId !== undefined ? input.ownerUserId : (existing?.ownerUserId ?? null);
      const externalId = input.externalId !== undefined ? input.externalId : (existing?.externalId ?? agentId);
      const defaultName = input.defaultName?.trim() || existing?.defaultName || agentId;
      const displayName = input.displayName !== undefined ? input.displayName?.trim() || null : (existing?.displayName ?? null);
      const description = input.description !== undefined ? input.description?.trim().slice(0, 280) || null : (existing?.description ?? null);
      const systemPrompt = input.systemPrompt !== undefined ? input.systemPrompt : (existing?.systemPrompt ?? null);
      const avatarUrl = input.avatarUrl !== undefined ? input.avatarUrl?.trim() || null : (existing?.avatarUrl ?? null);
      const cliId = input.cliId !== undefined ? input.cliId : (existing?.cliId ?? null);
      const workingDir = input.workingDir !== undefined ? input.workingDir : (existing?.workingDir ?? null);
      const capabilities = input.capabilities !== undefined ? input.capabilities : (Array.isArray(existing?.capabilities) ? (existing.capabilities as string[]) : null);
      const runtimeConfig = input.runtimeConfig !== undefined ? input.runtimeConfig : (sanitizeReportedRuntimeConfig(existing?.runtimeConfig) ?? null);
      const webhookUrl = input.webhookUrl !== undefined ? input.webhookUrl?.trim() || null : (existing?.webhookUrl ?? null);
      const webhookSecret = input.webhookSecret !== undefined ? input.webhookSecret : (existing?.webhookSecret ?? null);
      const archived = existing?.archived ?? false;
      const lastSeenAt = input.touchLastSeen === false ? null : now;
      const capabilitiesJson = capabilities !== null ? JSON.stringify(capabilities) : null;
      const runtimeConfigJson = runtimeConfig !== null ? JSON.stringify(runtimeConfig) : null;

      const updateWhereSql = ownerGuard
        ? ownerGuard.allowUnowned
          ? Prisma.sql`WHERE agent_profiles.owner_user_id IS NULL OR agent_profiles.owner_user_id = ${ownerGuard.ownerId}`
          : Prisma.sql`WHERE agent_profiles.owner_user_id = ${ownerGuard.ownerId}`
        : Prisma.empty;

      const updated = await this.prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
        INSERT INTO agent_profiles (
          agent_id, organization_id, owner_user_id, adapter_type, external_id,
          default_name, display_name, description, system_prompt, avatar_url,
          cli_id, working_dir, capabilities, runtime_config, webhook_url, webhook_secret,
          archived, last_seen_at, updated_at
        ) VALUES (
          ${agentId}, ${organizationId}, ${ownerUserId}, ${adapterType}, ${externalId},
          ${defaultName}, ${displayName}, ${description}, ${systemPrompt}, ${avatarUrl},
          ${cliId}, ${workingDir}, ${capabilitiesJson}::jsonb, ${runtimeConfigJson}::jsonb, ${webhookUrl}, ${webhookSecret},
          ${archived}, ${lastSeenAt}, ${now}
        )
        ON CONFLICT (agent_id) DO UPDATE SET
          organization_id = EXCLUDED.organization_id,
          owner_user_id = EXCLUDED.owner_user_id,
          adapter_type = EXCLUDED.adapter_type,
          external_id = EXCLUDED.external_id,
          default_name = EXCLUDED.default_name,
          display_name = EXCLUDED.display_name,
          description = EXCLUDED.description,
          system_prompt = EXCLUDED.system_prompt,
          avatar_url = EXCLUDED.avatar_url,
          cli_id = EXCLUDED.cli_id,
          working_dir = EXCLUDED.working_dir,
          capabilities = EXCLUDED.capabilities,
          runtime_config = EXCLUDED.runtime_config,
          webhook_url = EXCLUDED.webhook_url,
          webhook_secret = EXCLUDED.webhook_secret,
          last_seen_at = COALESCE(EXCLUDED.last_seen_at, agent_profiles.last_seen_at),
          updated_at = EXCLUDED.updated_at
        ${updateWhereSql}
        RETURNING agent_id AS id
      `);
      if (!updated.length) throw new Error('Agent registration is owned by another user');

      if (webhookUrl && !archived) {
        this.webhook.registerWebhookAgent(agentId, webhookUrl, capabilities ?? undefined);
      } else {
        this.webhook.unregisterWebhookAgent(agentId);
      }
    }
  }

  async recordHeartbeat(
    agentId: string,
    opts?: { status?: 'online' | 'offline'; capabilities?: string[]; ttlMs?: number },
  ): Promise<void> {
    if (opts?.status === 'offline') {
      this.httpHeartbeats.set(agentId, { expiresAt: 0 });
      await this.prisma.agentProfile?.updateMany?.({
        where: { agentId },
        data: { lastSeenAt: null, updatedAt: new Date() },
      });
      return;
    }
    const ttlMs = Math.min(Math.max(opts?.ttlMs ?? AgentDispatcherService.DEFAULT_HEARTBEAT_TTL_MS, 10_000), 600_000);
    this.httpHeartbeats.set(agentId, { expiresAt: Date.now() + ttlMs, capabilities: opts?.capabilities });
    const now = new Date();
    await this.prisma.agentProfile.updateMany({
      where: { agentId },
      data: {
        lastSeenAt: now,
        ...(opts?.capabilities ? { capabilities: opts.capabilities as unknown as Prisma.InputJsonValue } : {}),
        updatedAt: now,
      },
    });
  }

  markAgentsDisconnected(agentIds: string[]): void {
    for (const id of agentIds) {
      if (!this.httpHeartbeats.get(id)?.expiresAt) {
        this.httpHeartbeats.set(id, { expiresAt: 0 });
      }
    }
  }

  clearAgentsDisconnected(agentIds: string[]): void {
    for (const id of agentIds) {
      if (this.httpHeartbeats.get(id)?.expiresAt === 0) {
        this.httpHeartbeats.delete(id);
      }
    }
  }

  async syncBotmuxAgents() {
    const { owner, registrations } = await this.botmux.syncBots();
    if (registrations.length > 0) {
      await this.upsertAgents(registrations);
    }
    return { owner, count: registrations.length };
  }

  private static readonly LIGHT_PROFILE_SELECT = {
    agentId: true, organizationId: true, ownerUserId: true, adapterType: true, externalId: true,
    defaultName: true, displayName: true, description: true, avatarUrl: true, cliId: true,
    workingDir: true, capabilities: true, webhookUrl: true, archived: true,
    lastSeenAt: true, createdAt: true, updatedAt: true,
  } as const;

  async listAgents(
    organizationId?: string | null,
    options?: { light?: boolean },
  ): Promise<ResolvedAgent[]> {
    if (this.config?.authRequired && !organizationId) return [];
    const light = options?.light === true;
    type FullProfileRow = Awaited<ReturnType<ChatPrismaClient['agentProfile']['findMany']>>[number];
    type AgentProfileQueryRow = Omit<
      FullProfileRow,
      'systemPrompt' | 'runtimeConfig' | 'webhookSecret' | 'defaultTriggerMode' | 'defaultSmartGuide' | 'defaultAcceptUsers'
    > & { systemPrompt?: string | null; runtimeConfig?: unknown; webhookSecret?: string | null };

    const extraCols = light
      ? Prisma.empty
      : Prisma.sql`, ap.system_prompt AS "systemPrompt", ap.runtime_config AS "runtimeConfig", ap.webhook_secret AS "webhookSecret"`;
    const rows: AgentProfileQueryRow[] = organizationId
      ? await this.prisma.$queryRaw<AgentProfileQueryRow[]>(Prisma.sql`
          SELECT
            ap.agent_id AS "agentId", ap.organization_id AS "organizationId", ap.owner_user_id AS "ownerUserId",
            ap.adapter_type AS "adapterType", ap.external_id AS "externalId", ap.default_name AS "defaultName",
            ap.display_name AS "displayName", ap.description, ap.avatar_url AS "avatarUrl", ap.cli_id AS "cliId",
            ap.working_dir AS "workingDir", ap.capabilities, ap.webhook_url AS "webhookUrl", ap.archived,
            ap.last_seen_at AS "lastSeenAt", ap.created_at AS "createdAt", ap.updated_at AS "updatedAt"
            ${extraCols}
          FROM agent_profiles ap
          INNER JOIN "member" m ON m.user_id = ap.agent_id AND m.organization_id = ${organizationId}
          ORDER BY ap.created_at ASC
        `)
      : light
        ? await this.prisma.agentProfile.findMany({
            orderBy: { createdAt: 'asc' },
            select: AgentDispatcherService.LIGHT_PROFILE_SELECT,
          })
        : await this.prisma.agentProfile.findMany({ orderBy: { createdAt: 'asc' } });

    return this.resolveProfileRows(rows, { light });
  }

  private resolveProfileRows(
    rows: Array<{
      agentId: string; organizationId: string | null; ownerUserId: string | null; adapterType: string;
      externalId: string | null; defaultName: string | null; displayName: string | null; description: string | null;
      systemPrompt?: string | null; avatarUrl: string | null; cliId: string | null; workingDir: string | null;
      capabilities: unknown; runtimeConfig?: unknown; webhookUrl: string | null; webhookSecret?: string | null;
      archived: boolean; lastSeenAt: Date | null; createdAt: Date; updatedAt: Date;
    }>,
    options?: { light?: boolean },
  ): ResolvedAgent[] {
    const light = options?.light === true;

    const now = Date.now();
    const resolved: ResolvedAgent[] = [];

    for (const row of rows) {
      const rowCaps = Array.isArray(row.capabilities) ? (row.capabilities as string[]) : null;
      if (row.webhookUrl && !row.archived) {
        if (!this.webhook.isAgentOnline(row.agentId)) {
          this.webhook.registerWebhookAgent(row.agentId, row.webhookUrl, rowCaps ?? undefined);
        }
      } else if (this.webhook.isAgentOnline(row.agentId)) {
        this.webhook.unregisterWebhookAgent(row.agentId);
      }

      const gatewayPresence = this.gateway.getAgentPresence(row.agentId);
      const botmuxPresence = this.botmux.getAgentPresence(row.agentId);
      const webhookPresence = row.webhookUrl && !row.archived ? this.webhook.getAgentPresence(row.agentId) : null;
      const heartbeat = this.httpHeartbeats.get(row.agentId);
      const lastSeenMs = row.lastSeenAt ? new Date(row.lastSeenAt).getTime() : null;
      const inMemoryHeartbeat = Boolean(heartbeat && heartbeat.expiresAt > now);
      if (heartbeat && !inMemoryHeartbeat && heartbeat.expiresAt > 0) this.httpHeartbeats.delete(row.agentId);
      const dbHeartbeat = Boolean(
        !heartbeat &&
          !row.archived &&
          gatewayPresence?.online !== false &&
          botmuxPresence?.online !== false &&
          lastSeenMs !== null &&
          now - lastSeenMs < AgentDispatcherService.DEFAULT_HEARTBEAT_TTL_MS,
      );
      const heartbeatOnline = !row.archived && (inMemoryHeartbeat || dbHeartbeat);

      const activePresence =
        (gatewayPresence?.online ? gatewayPresence : null) ??
        (webhookPresence?.online ? webhookPresence : null) ??
        (botmuxPresence?.online ? botmuxPresence : null) ??
        gatewayPresence ??
        botmuxPresence ??
        webhookPresence;

      const online =
        !row.archived &&
        Boolean(gatewayPresence?.online || webhookPresence?.online || botmuxPresence?.online || heartbeatOnline);

      const defaultName =
        activePresence?.defaultName?.trim() || row.defaultName?.trim() || row.agentId;
      const name = row.displayName?.trim() || defaultName;
      const adapterType = (
        activePresence?.adapterType ||
        row.adapterType ||
        'botmux'
      ) as AgentAdapterType;

      const capabilities =
        gatewayPresence?.capabilities ??
        heartbeat?.capabilities ??
        (rowCaps && rowCaps.length > 0 ? rowCaps : (activePresence?.capabilities ?? []));

      const effectiveCliId = activePresence?.cliId ?? row.cliId ?? '';
      const runtime: AgentRuntimeConfig = light
        ? {}
        : (gatewayPresence?.runtime ?? sanitizeReportedRuntimeConfig(row.runtimeConfig) ?? {});
      const baseRuntimeSchema = light
        ? { cliId: effectiveCliId || 'agent', mutable: false, fields: [] }
        : (gatewayPresence?.runtimeSchema ??
          (adapterType === 'gateway' || Object.keys(runtime).length > 0
            ? buildAgentRuntimeSchema(effectiveCliId || 'agent')
            : { cliId: effectiveCliId || 'agent', mutable: false, fields: [] }));
      const runtimeSchema = {
        ...baseRuntimeSchema,
        mutable: !light && Boolean(gatewayPresence?.online && capabilities.includes(RUNTIME_CONFIG_CAPABILITY) && baseRuntimeSchema.fields.length > 0),
      };

      resolved.push({
        id: row.agentId, organizationId: row.organizationId ?? null, ownerUserId: row.ownerUserId ?? null,
        name, defaultName, adapterType, externalId: row.externalId ?? row.agentId,
        cliId: effectiveCliId, workingDir: activePresence?.workingDir ?? row.workingDir ?? null,
        description: row.description ?? null, systemPrompt: light ? null : (row.systemPrompt ?? null),
        avatarUrl: row.avatarUrl ?? null, capabilities, runtime, runtimeSchema,
        webhookUrl: row.webhookUrl ?? null, webhookSecret: light ? null : (row.webhookSecret ?? null),
        archived: row.archived, online,
        ...(gatewayPresence?.reconnecting ? { reconnecting: true } : {}),
        lastSeenAt: row.lastSeenAt ? new Date(row.lastSeenAt).getTime() : null,
        createdAt: row.createdAt ? new Date(row.createdAt).getTime() : null,
        updatedAt: row.updatedAt ? new Date(row.updatedAt).getTime() : null,
      });
    }

    return resolved;
  }

  async getAgent(agentId: string): Promise<ResolvedAgent | null> {
    const row = await this.prisma.agentProfile.findUnique({ where: { agentId } });
    if (!row) return null;
    return this.resolveProfileRows([row])[0] ?? null;
  }

  findMentionedAgents(content: string, agents: ResolvedAgent[]): ResolvedAgent[] {
    if (!content || !content.includes('@')) return [];
    const lower = content.toLowerCase();
    const EMAIL_LOCAL_CHAR = /[a-z0-9._+-]/;
    const ASCII_WORD_CHAR = /[a-z0-9_]/;

    const atPositions: number[] = [];
    let idx = lower.indexOf('@');
    while (idx !== -1) {
      if (idx === 0 || !EMAIL_LOCAL_CHAR.test(lower[idx - 1]!)) {
        atPositions.push(idx);
      }
      idx = lower.indexOf('@', idx + 1);
    }
    if (atPositions.length === 0) return [];

    const candidatesByAgent = agents
      .filter((agent) => !agent.archived)
      .map((agent) => {
        const tokens = [
          ...new Set(
            [agent.name, agent.defaultName, agent.id]
              .map((c) => c?.trim().toLowerCase())
              .filter((c): c is string => Boolean(c)),
          ),
        ];
        return { agent, tokens };
      });

    const matchedIds = new Set<string>();
    for (const atPos of atPositions) {
      const start = atPos + 1;
      let bestLen = 0;
      const bestAgents: ResolvedAgent[] = [];

      for (const { agent, tokens } of candidatesByAgent) {
        let agentBestLen = 0;
        for (const token of tokens) {
          if (token.length < bestLen || token.length <= agentBestLen) continue;
          if (!lower.startsWith(token, start)) continue;
          const end = start + token.length;
          const lastChar = token[token.length - 1]!;
          if (
            end < lower.length &&
            ASCII_WORD_CHAR.test(lastChar) &&
            ASCII_WORD_CHAR.test(lower[end]!)
          ) {
            continue;
          }
          agentBestLen = token.length;
        }
        if (agentBestLen > bestLen) {
          bestLen = agentBestLen;
          bestAgents.length = 0;
          bestAgents.push(agent);
        } else if (agentBestLen > 0 && agentBestLen === bestLen) {
          bestAgents.push(agent);
        }
      }

      const connectedBest =
        bestAgents.length > 1 ? bestAgents.filter((a) => a.online && !a.reconnecting) : bestAgents;
      const onlineBest = connectedBest.length > 0 ? connectedBest : bestAgents.filter((a) => a.online);
      for (const agent of onlineBest.length > 0 ? onlineBest : bestAgents) matchedIds.add(agent.id);
    }

    return agents.filter((agent) => matchedIds.has(agent.id));
  }

  async dispatchTurn(req: TurnDispatchRequest): Promise<TurnDispatchResult> {
    if (
      this.gateway.isAgentOnline(req.agent.id) ||
      ((await this.gateway.waitForReconnectInGrace?.(req.agent.id)) && this.gateway.isAgentOnline(req.agent.id))
    ) {
      return this.gateway.dispatchTurn(req);
    }
    if (req.agent.webhookUrl) return this.webhook.dispatchTurn(req);
    if (this.botmux.isAgentOnline(req.agent.id)) return this.botmux.dispatchTurn(req);
    if (this.botmux.isEnabled() && req.agent.adapterType === 'botmux') {
      const bots = await this.botmux.refreshBots();
      if (bots.length > 0) await this.upsertAgents(bots);
      if (this.botmux.isAgentOnline(req.agent.id)) return this.botmux.dispatchTurn(req);
    }
    return {
      ok: false,
      adapterType: req.agent.adapterType,
      error: `Agent "${req.agent.name}" 当前离线，请先启动对应适配器或重连网关`,
    };
  }

  async getSessions(): Promise<BotmuxSession[]> { return this.botmux.getSessions(); }

  async getPendingAsks(): Promise<BotmuxPendingAsk[]> {
    const [gatewayAsks, botmuxAsks] = await Promise.all([
      this.gateway.getPendingAsks(),
      this.botmux.getPendingAsks(),
    ]);
    return [...gatewayAsks, ...botmuxAsks];
  }

  async answerAsk(req: DashboardAskAnswerRequest, permissionOwnerId?: string) {
    if (this.gateway.hasNativeAsk(req.askId)) return this.gateway.answerAsk(req, permissionOwnerId);
    if (permissionOwnerId) return { ok: false, status: 404, body: { error: 'Permission request expired' } };
    return this.botmux.answerAsk(req);
  }

  async checkBotmuxHealth(): Promise<BotmuxHealthStatus> { return this.botmux.checkHealth(); }
}
