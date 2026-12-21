import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import {
  createPostgresQuotaStore,
  deepseekProvider,
  LlmGatewayHttpError,
  type LlmGatewayHooks,
  type LlmGatewayOptions,
  type LlmPrincipal,
  type PrincipalResolverContext,
  type ResolvedLlmQuotaPolicy,
} from '@bubai/auth';
import type { ChatPrismaClient } from '@bubai/db';
import { PRISMA_CLIENT } from '../common/constants/injection-tokens.js';
import { UUID_REGEX } from '../common/constants/patterns.js';
import { AppConfigService } from '../config/app-config.service.js';
import { ServerLoggerService } from '../logging/server-logger.service.js';
import { WorkspaceQuotaService } from '../modules/quotas/workspace-quota.service.js';
import type { BotApiKeyVerifyOutcome } from './bot-api-key-cache.util.js';
import { WorkspaceAccessPolicy } from './workspace-access.policy.js';

export interface OfficialLlmAuthBridgeDeps {
  verifyBotKey: (rawToken: string) => Promise<BotApiKeyVerifyOutcome>;
  resolveHumanSession: (
    headers: Headers,
  ) => Promise<{ userId: string; organizationId: string | null } | null>;
  fetch?: typeof globalThis.fetch;
}

@Injectable()
export class OfficialLlmAuthBridgeService {
  private readonly logger = new Logger(OfficialLlmAuthBridgeService.name);

  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    private readonly config: AppConfigService,
    private readonly workspaceQuota: WorkspaceQuotaService,
    private readonly workspaceAccess: WorkspaceAccessPolicy,
    @Optional() private readonly serverLogger?: ServerLoggerService,
  ) {}

  buildPluginOptions(deps: OfficialLlmAuthBridgeDeps): LlmGatewayOptions {
    const llmCfg = this.config.officialLlm;
    const providers =
      llmCfg.enabled && llmCfg.apiKey
        ? [
            deepseekProvider({
              apiKey: llmCfg.apiKey,
              baseUrl: llmCfg.baseUrl,
              logicalModel: llmCfg.defaultModel,
              upstreamModel: llmCfg.upstreamModel,
              displayName: llmCfg.displayName,
            }),
          ]
        : [];

    return {
      enabled: llmCfg.enabled,
      providers,
      defaultModel: llmCfg.defaultModel,
      store: createPostgresQuotaStore(this.prisma),
      resolvePrincipal: (ctx) => this.resolvePrincipal(ctx, deps),
      resolvePolicy: ({ scopeId }) => this.resolvePolicy(scopeId),
      hooks: this.createHooks(),
      ...(deps.fetch ? { fetch: deps.fetch } : {}),
    };
  }

  private async hasActiveRunningTurn(
    turnId: string,
    botAgentId: string,
    organizationId: string,
  ): Promise<boolean> {
    const asyncTurn = await this.prisma.asyncAgentTurn.findUnique({
      where: { id: turnId },
      select: {
        id: true,
        settledSilently: true,
        context: true,
        channel: { select: { organizationId: true } },
      },
    });
    if (asyncTurn) {
      const turnCtx =
        asyncTurn.context && typeof asyncTurn.context === 'object'
          ? (asyncTurn.context as Record<string, unknown>)
          : null;
      const turnBotId = typeof turnCtx?.botId === 'string' ? turnCtx.botId.trim() : '';
      const turnOrgId = asyncTurn.channel?.organizationId?.trim() || '';
      return !asyncTurn.settledSilently && turnBotId === botAgentId && turnOrgId === organizationId;
    }

    const placeholderMsg = await this.prisma.message.findUnique({
      where: { id: turnId },
      select: {
        id: true,
        senderAgentId: true,
        deletedAt: true,
        card: true,
        channel: { select: { organizationId: true } },
      },
    });
    if (!placeholderMsg || placeholderMsg.deletedAt) return false;
    const card =
      placeholderMsg.card && typeof placeholderMsg.card === 'object'
        ? (placeholderMsg.card as Record<string, unknown>)
        : null;
    const cardStatus = typeof card?.status === 'string' ? card.status.trim() : '';
    const msgOrgId = placeholderMsg.channel?.organizationId?.trim() || '';
    return (
      placeholderMsg.senderAgentId === botAgentId &&
      msgOrgId === organizationId &&
      cardStatus === 'running'
    );
  }

  private extractBearer(headers: Headers): string {
    const raw = headers.get('authorization')?.trim() || '';
    return raw.toLowerCase().startsWith('bearer ') ? raw.slice(7).trim() : '';
  }

  private async resolveActiveBotProfile(
    rawBotToken: string,
    verifyBotKey: OfficialLlmAuthBridgeDeps['verifyBotKey'],
  ): Promise<{ agentId: string; organizationId: string; ownerUserId: string | null }> {
    const verified = await verifyBotKey(rawBotToken);
    if (!verified.ok || verified.method !== 'bot-key' || !verified.botUserId) {
      throw new LlmGatewayHttpError(403, 'BOT_KEY_INVALID', 'Invalid or disabled bot API key');
    }

    const profile = await this.prisma.agentProfile.findUnique({
      where: { agentId: verified.botUserId },
      select: {
        agentId: true,
        organizationId: true,
        ownerUserId: true,
        archived: true,
      },
    });
    const orgId = profile?.organizationId?.trim() || '';
    if (!profile || profile.archived || !orgId) {
      throw new LlmGatewayHttpError(
        403,
        'BOT_ARCHIVED_OR_UNBOUND',
        'Bot agent is archived or not bound to a workspace',
      );
    }

    return {
      agentId: profile.agentId,
      organizationId: orgId,
      ownerUserId: profile.ownerUserId ?? null,
    };
  }

  private async resolvePrincipal(
    ctx: PrincipalResolverContext,
    deps: OfficialLlmAuthBridgeDeps,
  ): Promise<LlmPrincipal | null> {
    const { headers, request, endpoint } = ctx;
    const bearer = this.extractBearer(headers);

    if (endpoint === 'chat_completions') {
      if (!bearer.startsWith('bot_')) {
        if (!bearer && !headers.get('cookie')) {
          return null;
        }
        throw new LlmGatewayHttpError(
          403,
          'BOT_AUTH_REQUIRED',
          'Official LLM chat completions require an active bot API key and active turn',
        );
      }

      const bot = await this.resolveActiveBotProfile(bearer, deps.verifyBotKey);

      const claimedOrg =
        headers.get('x-bubai-organization-id')?.trim() ||
        headers.get('x-organization-id')?.trim() ||
        '';
      if (claimedOrg && claimedOrg !== bot.organizationId) {
        throw new LlmGatewayHttpError(
          403,
          'WORKSPACE_MISMATCH',
          'Requested workspace does not match bot workspace',
        );
      }

      const turnId = headers.get('x-bubai-turn-id')?.trim() || '';
      if (!turnId || !UUID_REGEX.test(turnId)) {
        throw new LlmGatewayHttpError(
          403,
          'ACTIVE_TURN_REQUIRED',
          'Missing or invalid X-Bubai-Turn-Id header',
        );
      }

      const isActiveTurn = await this.hasActiveRunningTurn(turnId, bot.agentId, bot.organizationId);
      if (!isActiveTurn) {
        throw new LlmGatewayHttpError(
          403,
          'ACTIVE_TURN_REQUIRED',
          'No active running turn matches this bot and workspace',
        );
      }

      return {
        scopeId: bot.organizationId,
        scopeKind: 'organization',
        actorId: bot.agentId,
        ownerUserId: bot.ownerUserId,
        metadata: { turnId },
      };
    }

    // Read-only endpoints: GET /llm/v1/models and GET /llm/quota
    if (bearer.startsWith('bot_')) {
      const bot = await this.resolveActiveBotProfile(bearer, deps.verifyBotKey);
      const requestedOrg = this.readRequestedOrgId(request);
      if (requestedOrg && requestedOrg !== bot.organizationId) {
        throw new LlmGatewayHttpError(
          403,
          'WORKSPACE_MISMATCH',
          'Requested workspace does not match bot workspace',
        );
      }
      return {
        scopeId: bot.organizationId,
        scopeKind: 'organization',
        actorId: bot.agentId,
        ownerUserId: bot.ownerUserId,
      };
    }

    const session = await deps.resolveHumanSession(headers);
    if (!session) return null;

    const requestedOrg = this.readRequestedOrgId(request);
    const targetOrgId = requestedOrg || session.organizationId || null;
    if (targetOrgId) {
      const isMember = await this.workspaceAccess.isOrgMember(session.userId, targetOrgId);
      if (!isMember) {
        throw new LlmGatewayHttpError(
          403,
          'WORKSPACE_ACCESS_DENIED',
          'Forbidden: caller is not a member of this workspace',
        );
      }
      return {
        scopeId: targetOrgId,
        scopeKind: 'organization',
        actorId: session.userId,
        ownerUserId: session.userId,
      };
    }

    if (endpoint === 'models') {
      return {
        scopeId: session.userId,
        scopeKind: 'user',
        actorId: session.userId,
        ownerUserId: session.userId,
      };
    }

    throw new LlmGatewayHttpError(
      403,
      'WORKSPACE_REQUIRED',
      'An active workspace is required to query LLM quota',
    );
  }

  private readRequestedOrgId(request: Request): string | null {
    try {
      const parsed = new URL(request.url);
      const raw = parsed.searchParams.get('organizationId')?.trim();
      return raw || null;
    } catch {
      return null;
    }
  }

  private async resolvePolicy(scopeId: string): Promise<ResolvedLlmQuotaPolicy> {
    const effective = await this.workspaceQuota.resolvePlan(scopeId);
    return {
      mode: this.config.officialLlm.quotaMode,
      plan: effective.plan,
      windows: [
        {
          kind: 'hour',
          maxTokens: effective.limits.maxLlmTokensPerHour,
          align: 'utc_hour',
        },
        {
          kind: 'month',
          maxTokens: effective.limits.maxLlmTokensPerMonth,
          align: 'utc_month',
        },
      ],
      maxOutputTokens: effective.limits.maxLlmOutputTokens,
      maxConcurrentStreams: effective.limits.maxLlmConcurrentStreams,
      maxRequestBytes: 1024 * 1024,
    };
  }

  private createHooks(): LlmGatewayHooks {
    return {
      onQuotaExceeded: ({ principal, violation, shadow }) => {
        const fields: Record<string, unknown> = {
          event: 'official_llm_quota_exceeded',
          organization_id: principal.scopeId,
          actor_id: principal.actorId,
          resource: violation.resource,
          plan: violation.plan,
          used: violation.used,
          limit: violation.limit,
          reset_at: violation.resetAt,
          shadow,
        };
        if (this.serverLogger) {
          this.serverLogger.warn('Official LLM token quota exceeded', fields);
        } else {
          this.logger.warn(JSON.stringify(fields));
        }
      },
      afterSettle: ({ principal, providerId, model, usage, billedTokens, durationMs, aborted }) => {
        const fields: Record<string, unknown> = {
          event: 'official_llm_settled',
          organization_id: principal.scopeId,
          actor_id: principal.actorId,
          provider_id: providerId,
          model,
          prompt_tokens: usage.promptTokens,
          completion_tokens: usage.completionTokens,
          total_tokens: usage.totalTokens,
          billed_tokens: billedTokens,
          duration_ms: durationMs,
          aborted,
        };
        if (this.serverLogger) {
          this.serverLogger.info('Official LLM request settled', fields);
        } else {
          this.logger.log(JSON.stringify(fields));
        }
      },
      onUpstreamError: ({ principal, providerId, status, error }) => {
        const fields: Record<string, unknown> = {
          event: 'official_llm_upstream_error',
          organization_id: principal.scopeId,
          actor_id: principal.actorId,
          provider_id: providerId,
          ...(status !== undefined ? { upstream_status: status } : {}),
          error,
        };
        if (this.serverLogger) {
          this.serverLogger.warn('Official LLM upstream error', fields);
        } else {
          this.logger.warn(JSON.stringify(fields));
        }
      },
    };
  }
}
