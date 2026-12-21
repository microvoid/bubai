import {
  getCurrentAdapter,
  type AuthContext,
  type BetterAuthPlugin,
} from 'better-auth';
import { APIError, createAuthEndpoint, getSessionFromCtx } from 'better-auth/api';
import { z } from 'zod';
import { createBetterAuthAdapterStore } from './stores/better-auth-store.js';
import { proxyChatCompletion } from './streaming.js';
import {
  LlmGatewayHttpError,
  type LlmGatewayEndpointKind,
  type LlmGatewayModelListItem,
  type LlmGatewayModelsServerResponse,
  type LlmGatewayOptions,
  type LlmGatewayQuotaResponse,
  type LlmModelDefinition,
  type LlmPrincipal,
  type LlmProviderAdapter,
  type PolicyResolver,
  type QuotaStore,
  type ResolvedLlmQuotaPolicy,
} from './types.js';
import {
  DEFAULT_STALE_RESERVATION_TTL_MS,
  resolveReserveWindows,
} from './window.js';

export * from './types.js';
export {
  buildBucketId,
  buildQuotaViolation,
  DEFAULT_STALE_RESERVATION_TTL_MS,
  isReservationStale,
  quotaResourceForWindowKind,
  resolveReserveWindows,
  resolveWindowBounds,
  sortReserveWindows,
} from './window.js';

const DEFAULT_MAX_REQUEST_BYTES = 1024 * 1024; // 1 MiB
const MIN_ESTIMATED_TOKENS = 256;
const MAX_ESTIMATED_TOKENS = 32_768;

const DEFAULT_QUOTA_POLICY: ResolvedLlmQuotaPolicy = {
  mode: 'enforce',
  plan: 'free',
  windows: [
    { kind: 'hour', maxTokens: 100_000, align: 'utc_hour' },
    { kind: 'month', maxTokens: 2_000_000, align: 'utc_month' },
  ],
  maxOutputTokens: 4_096,
  maxConcurrentStreams: 2,
  maxRequestBytes: DEFAULT_MAX_REQUEST_BYTES,
};

const chatCompletionBodySchema = z.record(z.string(), z.unknown());
const serverQuotaQuerySchema = z.object({
  scopeId: z.string().min(1),
});

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function measureMessageChars(messages: unknown[]): number {
  let chars = 0;
  for (const msg of messages) {
    if (!isPlainRecord(msg)) continue;
    if (typeof msg.role === 'string') chars += msg.role.length + 4;
    if (typeof msg.name === 'string') chars += msg.name.length;
    const content = msg.content;
    if (typeof content === 'string') {
      chars += content.length;
    } else if (Array.isArray(content)) {
      for (const part of content) {
        if (typeof part === 'string') {
          chars += part.length;
        } else if (isPlainRecord(part)) {
          if (typeof part.text === 'string') chars += part.text.length;
          else if (typeof part.content === 'string') chars += part.content.length;
        }
      }
    }
    if (msg.tool_calls !== undefined) {
      try {
        chars += JSON.stringify(msg.tool_calls).length;
      } catch {
        // ignore unserializable fragments
      }
    }
  }
  return chars;
}

export function estimateRequestTokens(
  body: Record<string, unknown>,
  policyMaxOutputTokens?: number,
  modelMaxOutputTokens?: number,
): { promptEstimateTokens: number; estimatedTokens: number; effectiveMaxOutputTokens: number } {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  let inputChars = measureMessageChars(messages);
  if (body.tools !== undefined) {
    try {
      inputChars += JSON.stringify(body.tools).length;
    } catch {
      // ignore
    }
  }
  const promptEstimateTokens = Math.max(1, Math.ceil(inputChars / 3));
  const cap =
    policyMaxOutputTokens !== undefined && modelMaxOutputTokens !== undefined
      ? Math.min(policyMaxOutputTokens, modelMaxOutputTokens)
      : (policyMaxOutputTokens ?? modelMaxOutputTokens ?? 4_096);

  const rawRequested =
    typeof body.max_completion_tokens === 'number' && Number.isFinite(body.max_completion_tokens) && body.max_completion_tokens > 0
      ? Math.floor(body.max_completion_tokens)
      : typeof body.max_tokens === 'number' && Number.isFinite(body.max_tokens) && body.max_tokens > 0
        ? Math.floor(body.max_tokens)
        : cap;

  const effectiveMaxOutputTokens = Math.min(rawRequested, cap);
  const estimatedTokens = clamp(
    promptEstimateTokens + effectiveMaxOutputTokens,
    MIN_ESTIMATED_TOKENS,
    MAX_ESTIMATED_TOKENS,
  );
  return { promptEstimateTokens, estimatedTokens, effectiveMaxOutputTokens };
}

function jsonResponse(
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...(extraHeaders ?? {}),
    },
  });
}

function errorResponse(
  status: number,
  code: string,
  message: string,
  extra?: Record<string, unknown>,
  extraHeaders?: Record<string, string>,
): Response {
  return jsonResponse(
    status,
    {
      error: {
        code,
        message,
        ...(extra ?? {}),
      },
    },
    extraHeaders,
  );
}

function mapCaughtAuthError(err: unknown): Response {
  if (err instanceof LlmGatewayHttpError) {
    return errorResponse(err.status, err.code, err.message);
  }
  if (err instanceof APIError) {
    const status = typeof err.statusCode === 'number' ? err.statusCode : 403;
    const code =
      typeof err.body?.code === 'string' && err.body.code
        ? err.body.code
        : status === 401
          ? 'UNAUTHORIZED'
          : 'FORBIDDEN';
    const message =
      typeof err.body?.message === 'string' && err.body.message
        ? err.body.message
        : err.message || 'Forbidden';
    return errorResponse(status, code, message);
  }
  return errorResponse(500, 'INTERNAL_ERROR', 'Internal LLM gateway error');
}

class ConcurrencyTracker {
  private readonly activeByScope = new Map<string, number>();

  acquire(
    scopeId: string,
    limit: number | undefined,
    mode: 'off' | 'shadow' | 'enforce',
  ): { allowed: true; release: () => void } | { allowed: false; active: number; limit: number } {
    const current = this.activeByScope.get(scopeId) ?? 0;
    if (
      mode === 'enforce' &&
      limit !== undefined &&
      Number.isFinite(limit) &&
      limit > 0 &&
      current >= Math.floor(limit)
    ) {
      return { allowed: false, active: current, limit: Math.floor(limit) };
    }
    this.activeByScope.set(scopeId, current + 1);
    let released = false;
    return {
      allowed: true,
      release: () => {
        if (released) return;
        released = true;
        const next = (this.activeByScope.get(scopeId) ?? 1) - 1;
        if (next <= 0) {
          this.activeByScope.delete(scopeId);
        } else {
          this.activeByScope.set(scopeId, next);
        }
      },
    };
  }
}

export function llmGateway(options: LlmGatewayOptions) {
  const enabled = options.enabled !== false && options.providers.length > 0;
  const fetchFn = options.fetch ?? globalThis.fetch.bind(globalThis);
  const staleReservationTtlMs = options.staleReservationTtlMs ?? DEFAULT_STALE_RESERVATION_TTL_MS;
  const defaultMaxRequestBytes = options.defaultMaxRequestBytes ?? DEFAULT_MAX_REQUEST_BYTES;
  const concurrency = new ConcurrencyTracker();

  const modelRegistry = new Map<
    string,
    { provider: LlmProviderAdapter; model: LlmModelDefinition }
  >();
  const modelItems: LlmGatewayModelListItem[] = [];

  for (const provider of options.providers) {
    for (const model of provider.models) {
      if (!modelRegistry.has(model.id)) {
        modelRegistry.set(model.id, { provider, model });
        modelItems.push({
          id: model.id,
          providerId: provider.id,
          upstreamModel: model.upstreamModel,
          ...(model.displayName !== undefined ? { displayName: model.displayName } : {}),
          ...(model.contextWindow !== undefined ? { contextWindow: model.contextWindow } : {}),
          ...(model.maxOutputTokens !== undefined ? { maxOutputTokens: model.maxOutputTokens } : {}),
          ...(model.capabilities !== undefined ? { capabilities: model.capabilities } : {}),
        });
      }
    }
  }

  const defaultModel = options.defaultModel ?? modelItems[0]?.id ?? null;

  const adapterStores = new WeakMap<AuthContext, QuotaStore>();
  const resolveStore = (authContext: AuthContext): QuotaStore => {
    if (options.store) return options.store;
    let store = adapterStores.get(authContext);
    if (!store) {
      store = createBetterAuthAdapterStore(() => getCurrentAdapter(authContext.adapter), {
        staleReservationTtlMs,
      });
      adapterStores.set(authContext, store);
    }
    return store;
  };

  const resolvePolicy: PolicyResolver =
    options.resolvePolicy ?? (() => DEFAULT_QUOTA_POLICY);

  async function resolveDefaultPrincipal(ctx: {
    context: AuthContext;
    headers?: Headers | undefined;
    request?: Request | undefined;
  }): Promise<LlmPrincipal | null> {
    const session = await getSessionFromCtx(ctx as Parameters<typeof getSessionFromCtx>[0]);
    if (!session?.user?.id || !session.session) return null;
    const activeOrgId =
      'activeOrganizationId' in session.session &&
      typeof session.session.activeOrganizationId === 'string' &&
      session.session.activeOrganizationId.trim()
        ? session.session.activeOrganizationId.trim()
        : null;
    if (activeOrgId) {
      return {
        scopeId: activeOrgId,
        scopeKind: 'organization',
        actorId: session.user.id,
        ownerUserId: session.user.id,
      };
    }
    return {
      scopeId: session.user.id,
      scopeKind: 'user',
      actorId: session.user.id,
      ownerUserId: session.user.id,
    };
  }

  async function resolveCallerPrincipal(
    ctx: {
      context: AuthContext;
      headers?: Headers | undefined;
      request?: Request | undefined;
    },
    endpoint: LlmGatewayEndpointKind,
  ): Promise<LlmPrincipal | null> {
    const headers = ctx.headers ?? ctx.request?.headers ?? new Headers();
    const request =
      ctx.request ?? new Request('http://localhost/api/auth/llm', { headers });
    if (options.resolvePrincipal) {
      return await options.resolvePrincipal({
        request,
        headers,
        authContext: ctx.context,
        endpoint,
      });
    }
    return await resolveDefaultPrincipal(ctx);
  }

  async function readQuotaForScope(
    authContext: AuthContext,
    scopeId: string,
    principal?: LlmPrincipal,
  ): Promise<LlmGatewayQuotaResponse> {
    const policy = await resolvePolicy({
      ...(principal ? { principal } : {}),
      scopeId,
      authContext,
    });
    const store = resolveStore(authContext);
    const windows = await store.getUsage(scopeId, policy.windows, new Date());
    return {
      enabled,
      scopeId,
      ...(principal ? { scopeKind: principal.scopeKind } : {}),
      mode: policy.mode,
      plan: policy.plan,
      ...(policy.maxOutputTokens !== undefined
        ? { maxOutputTokens: policy.maxOutputTokens }
        : {}),
      ...(policy.maxConcurrentStreams !== undefined
        ? { maxConcurrentStreams: policy.maxConcurrentStreams }
        : {}),
      windows,
    };
  }

  return {
    id: 'llm-gateway',
    schema: {
      llmUsageBucket: {
        fields: {
          scopeId: { type: 'string', required: true },
          windowKind: { type: 'string', required: true },
          windowStart: { type: 'date', required: true },
          promptTokens: { type: 'number', bigint: true, required: true, defaultValue: 0 },
          completionTokens: { type: 'number', bigint: true, required: true, defaultValue: 0 },
          totalTokens: { type: 'number', bigint: true, required: true, defaultValue: 0 },
          reservedTokens: { type: 'number', bigint: true, required: true, defaultValue: 0 },
          requestCount: { type: 'number', required: true, defaultValue: 0 },
          reservedAt: { type: 'date', required: false },
          updatedAt: { type: 'date', required: true },
        },
        indexes: [
          { fields: ['scopeId', 'windowKind', 'windowStart'], unique: true },
          { fields: ['updatedAt'] },
        ],
      },
    },
    endpoints: {
      llmChatCompletions: createAuthEndpoint(
        '/llm/v1/chat/completions',
        {
          method: 'POST',
          body: chatCompletionBodySchema,
        },
        async (ctx) => {
          if (!enabled) {
            return errorResponse(
              404,
              'LLM_GATEWAY_DISABLED',
              'Official LLM gateway is not enabled',
            );
          }

          let principal: LlmPrincipal | null;
          try {
            principal = await resolveCallerPrincipal(ctx, 'chat_completions');
          } catch (err) {
            return mapCaughtAuthError(err);
          }
          if (!principal) {
            return errorResponse(401, 'UNAUTHORIZED', 'Authentication required');
          }

          const body = ctx.body;
          if (!Array.isArray(body.messages) || body.messages.length === 0) {
            return errorResponse(
              400,
              'INVALID_REQUEST',
              'Request body must contain a non-empty messages array',
            );
          }

          const requestedModel =
            typeof body.model === 'string' && body.model.trim()
              ? body.model.trim()
              : defaultModel;
          const entry = requestedModel ? modelRegistry.get(requestedModel) : undefined;
          if (!entry) {
            return errorResponse(
              400,
              'MODEL_NOT_FOUND',
              `Model not found: ${requestedModel ?? '(none)'}`,
            );
          }

          const policy = await resolvePolicy({
            principal,
            scopeId: principal.scopeId,
            authContext: ctx.context,
          });

          const maxBytes = policy.maxRequestBytes ?? defaultMaxRequestBytes;
          if (maxBytes > 0) {
            const payloadBytes = Buffer.byteLength(JSON.stringify(body), 'utf8');
            if (payloadBytes > maxBytes) {
              return errorResponse(
                413,
                'PAYLOAD_TOO_LARGE',
                `Request payload (${payloadBytes} bytes) exceeds limit (${maxBytes} bytes)`,
              );
            }
          }

          const acquired = concurrency.acquire(
            principal.scopeId,
            policy.maxConcurrentStreams,
            policy.mode,
          );
          if (!acquired.allowed) {
            return errorResponse(
              429,
              'LLM_CONCURRENCY_LIMIT',
              'Too many concurrent official AI streams',
              {
                resource: 'llm_concurrent_streams',
                plan: policy.plan,
                used: acquired.active,
                limit: acquired.limit,
              },
              { 'Retry-After': '5' },
            );
          }

          const { promptEstimateTokens, estimatedTokens } = estimateRequestTokens(
            body,
            policy.maxOutputTokens,
            entry.model.maxOutputTokens,
          );
          const now = new Date();
          const store = resolveStore(ctx.context);
          const windows = resolveReserveWindows(principal.scopeId, policy.windows, now);

          let reservation;
          try {
            reservation = await store.reserve({
              scopeId: principal.scopeId,
              plan: policy.plan,
              mode: policy.mode,
              estimatedTokens,
              windows,
              now,
              staleReservationTtlMs,
            });
          } catch (err) {
            acquired.release();
            throw err;
          }

          if (!reservation.allowed && reservation.violation) {
            acquired.release();
            const v = reservation.violation;
            if (options.hooks?.onQuotaExceeded) {
              try {
                await options.hooks.onQuotaExceeded({
                  principal,
                  violation: v,
                  shadow: false,
                });
              } catch {
                // Ignore hook errors.
              }
            }
            return errorResponse(
              429,
              'WORKSPACE_QUOTA_EXCEEDED',
              v.message,
              {
                resource: v.resource,
                plan: v.plan,
                used: v.used,
                limit: v.limit,
                resetAt: v.resetAt,
              },
              { 'Retry-After': String(v.retryAfterSec) },
            );
          }

          if (reservation.shadowViolation && options.hooks?.onQuotaExceeded) {
            try {
              await options.hooks.onQuotaExceeded({
                principal,
                violation: reservation.shadowViolation,
                shadow: true,
              });
            } catch {
              // Ignore hook errors.
            }
          }

          if (options.hooks?.beforeProxy) {
            try {
              await options.hooks.beforeProxy({
                principal,
                providerId: entry.provider.id,
                model: entry.model.id,
                estimatedTokens,
              });
            } catch (err) {
              await store.refund({
                scopeId: principal.scopeId,
                reservationId: reservation.reservationId,
                estimatedTokens: reservation.estimatedTokens,
                windows: reservation.windows,
                now: new Date(),
              });
              acquired.release();
              return mapCaughtAuthError(err);
            }
          }

          return await proxyChatCompletion({
            provider: entry.provider,
            logicalModel: entry.model.id,
            upstreamModel: entry.model.upstreamModel,
            body,
            ...(policy.maxOutputTokens !== undefined
              ? { maxOutputTokens: policy.maxOutputTokens }
              : {}),
            principal,
            reservation,
            promptEstimateTokens,
            store,
            ...(options.tokenWeight ? { tokenWeight: options.tokenWeight } : {}),
            ...(options.hooks ? { hooks: options.hooks } : {}),
            fetchFn,
            ...(ctx.request?.signal ? { clientSignal: ctx.request.signal } : {}),
            releaseConcurrency: acquired.release,
          });
        },
      ),

      llmModelsHttp: createAuthEndpoint(
        '/llm/v1/models',
        { method: 'GET' },
        async (ctx) => {
          if (!enabled) {
            return errorResponse(
              404,
              'LLM_GATEWAY_DISABLED',
              'Official LLM gateway is not enabled',
            );
          }
          let principal: LlmPrincipal | null;
          try {
            principal = await resolveCallerPrincipal(ctx, 'models');
          } catch (err) {
            return mapCaughtAuthError(err);
          }
          if (!principal) {
            return errorResponse(401, 'UNAUTHORIZED', 'Authentication required');
          }
          return jsonResponse(200, {
            object: 'list',
            data: modelItems.map((m) => ({
              id: m.id,
              object: 'model',
              owned_by: m.providerId,
              ...(m.displayName !== undefined ? { display_name: m.displayName } : {}),
              ...(m.contextWindow !== undefined ? { context_window: m.contextWindow } : {}),
              ...(m.maxOutputTokens !== undefined
                ? { max_output_tokens: m.maxOutputTokens }
                : {}),
              ...(m.capabilities !== undefined ? { capabilities: m.capabilities } : {}),
            })),
          });
        },
      ),

      llmQuotaHttp: createAuthEndpoint(
        '/llm/quota',
        { method: 'GET' },
        async (ctx) => {
          let principal: LlmPrincipal | null;
          try {
            principal = await resolveCallerPrincipal(ctx, 'quota');
          } catch (err) {
            return mapCaughtAuthError(err);
          }
          if (!principal) {
            return errorResponse(401, 'UNAUTHORIZED', 'Authentication required');
          }
          const quota = await readQuotaForScope(ctx.context, principal.scopeId, principal);
          return jsonResponse(200, quota);
        },
      ),

      getLlmQuota: createAuthEndpoint.serverOnly(
        { method: 'GET', query: serverQuotaQuerySchema },
        async (ctx) => {
          const quota = await readQuotaForScope(ctx.context, ctx.query.scopeId);
          return ctx.json(quota);
        },
      ),

      listLlmModels: createAuthEndpoint.serverOnly(
        { method: 'GET' },
        async (ctx) => {
          const response: LlmGatewayModelsServerResponse = {
            enabled,
            defaultModel: enabled ? defaultModel : null,
            models: enabled ? modelItems : [],
          };
          return ctx.json(response);
        },
      ),
    },
  } satisfies BetterAuthPlugin;
}
