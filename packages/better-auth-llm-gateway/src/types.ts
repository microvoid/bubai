import type { AuthContext } from 'better-auth';

export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
}

export interface LlmModelCapabilities {
  vision?: boolean;
  tools?: boolean;
  reasoning?: boolean;
}

export interface LlmModelDefinition {
  id: string;
  upstreamModel: string;
  displayName?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  capabilities?: LlmModelCapabilities;
}

export interface LlmUpstreamRequest {
  url: string;
  headers: Record<string, string>;
  body: string;
}

export interface LlmProviderAdapter {
  id: string;
  models: ReadonlyArray<LlmModelDefinition>;
  buildUpstreamRequest(ctx: {
    logicalModel: string;
    upstreamModel: string;
    body: Record<string, unknown>;
    maxOutputTokens?: number;
    signal: AbortSignal;
  }): LlmUpstreamRequest;
  extractStreamUsage?(sseDataJson: Record<string, unknown>): TokenUsage | null;
  extractJsonUsage?(responseJson: Record<string, unknown>): TokenUsage | null;
}

export interface LlmPrincipal {
  scopeId: string;
  scopeKind: 'organization' | 'user';
  actorId: string;
  ownerUserId?: string | null;
  planHint?: string;
  metadata?: Record<string, unknown>;
}

export type LlmGatewayEndpointKind = 'chat_completions' | 'models' | 'quota';

export interface PrincipalResolverContext {
  request: Request;
  headers: Headers;
  authContext: AuthContext;
  endpoint: LlmGatewayEndpointKind;
}

export type PrincipalResolver = (
  ctx: PrincipalResolverContext,
) => Promise<LlmPrincipal | null> | LlmPrincipal | null;

export type QuotaWindowAlign = 'utc_hour' | 'utc_month' | { rollingSeconds: number };

export interface QuotaWindowRule {
  kind: 'hour' | 'month' | (string & {});
  maxTokens: number;
  align: QuotaWindowAlign;
}

export type LlmQuotaMode = 'off' | 'shadow' | 'enforce';

export interface ResolvedLlmQuotaPolicy {
  mode: LlmQuotaMode;
  plan: string;
  windows: QuotaWindowRule[];
  maxConcurrentStreams?: number;
  maxOutputTokens?: number;
  maxRequestBytes?: number;
}

export interface PolicyResolverContext {
  principal?: LlmPrincipal;
  scopeId: string;
  authContext: AuthContext;
}

export type PolicyResolver = (
  ctx: PolicyResolverContext,
) => Promise<ResolvedLlmQuotaPolicy> | ResolvedLlmQuotaPolicy;

export interface QuotaViolation {
  resource: string;
  windowKind: string;
  plan: string;
  used: number;
  limit: number;
  resetAt: string;
  retryAfterSec: number;
  message: string;
}

export interface WindowUsageSnapshot {
  kind: string;
  windowStart: string;
  resetAt: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  reservedTokens: number;
  limitTokens: number;
  requestCount: number;
}

export interface ReserveWindowInput {
  bucketId: string;
  kind: string;
  windowStart: Date;
  resetAt: Date;
  maxTokens: number;
}

export interface ReserveInput {
  scopeId: string;
  plan: string;
  mode: LlmQuotaMode;
  estimatedTokens: number;
  windows: ReserveWindowInput[];
  now: Date;
  staleReservationTtlMs?: number;
}

export interface ReserveResult {
  allowed: boolean;
  reservationId: string;
  estimatedTokens: number;
  windows: ReserveWindowInput[];
  violation?: QuotaViolation;
  shadowViolation?: QuotaViolation;
}

export interface SettleInput {
  scopeId: string;
  reservationId: string;
  estimatedTokens: number;
  windows: ReserveWindowInput[];
  promptTokens: number;
  completionTokens: number;
  billedTokens: number;
  now: Date;
}

export interface RefundInput {
  scopeId: string;
  reservationId: string;
  estimatedTokens: number;
  windows: ReserveWindowInput[];
  now: Date;
}

export interface QuotaStore {
  reserve(input: ReserveInput): Promise<ReserveResult>;
  settle(input: SettleInput): Promise<void>;
  refund(input: RefundInput): Promise<void>;
  getUsage(scopeId: string, windows: QuotaWindowRule[], now?: Date): Promise<WindowUsageSnapshot[]>;
}

export type TokenWeightFn = (
  usage: TokenUsage,
  ctx: { providerId: string; model: string },
) => number;

export interface LlmGatewayHooks {
  beforeProxy?: (ctx: {
    principal: LlmPrincipal;
    providerId: string;
    model: string;
    estimatedTokens: number;
  }) => Promise<void> | void;
  onQuotaExceeded?: (ctx: {
    principal: LlmPrincipal;
    violation: QuotaViolation;
    shadow: boolean;
  }) => Promise<void> | void;
  afterSettle?: (ctx: {
    principal: LlmPrincipal;
    providerId: string;
    model: string;
    usage: TokenUsage;
    billedTokens: number;
    durationMs: number;
    aborted: boolean;
  }) => Promise<void> | void;
  onUpstreamError?: (ctx: {
    principal: LlmPrincipal;
    providerId: string;
    status?: number;
    error: string;
  }) => Promise<void> | void;
}

export interface LlmGatewayOptions {
  enabled?: boolean;
  providers: LlmProviderAdapter[];
  defaultModel?: string;
  resolvePrincipal?: PrincipalResolver;
  resolvePolicy?: PolicyResolver;
  store?: QuotaStore;
  tokenWeight?: TokenWeightFn;
  hooks?: LlmGatewayHooks;
  staleReservationTtlMs?: number;
  fetch?: typeof globalThis.fetch;
  defaultMaxRequestBytes?: number;
}

export interface LlmGatewayQuotaResponse {
  enabled: boolean;
  scopeId: string;
  scopeKind?: 'organization' | 'user';
  mode: LlmQuotaMode;
  plan: string;
  maxOutputTokens?: number;
  maxConcurrentStreams?: number;
  windows: WindowUsageSnapshot[];
}

export interface LlmGatewayModelListItem {
  id: string;
  providerId: string;
  upstreamModel: string;
  displayName?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  capabilities?: LlmModelCapabilities;
}

export interface LlmGatewayModelsServerResponse {
  enabled: boolean;
  defaultModel: string | null;
  models: LlmGatewayModelListItem[];
}

export class LlmGatewayHttpError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'LlmGatewayHttpError';
    this.status = status;
    this.code = code;
  }
}
