export type TurnUsageSource =
  | 'official_gateway'
  | 'pi_sdk'
  | 'cli_stream'
  | 'remote_bot';

export interface TurnUsageSnapshot {
  v: 1;
  provider?: string;
  model?: string;
  totalTokens: number;
  uncachedInputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
  cacheHitRate?: number;
  durationMs?: number;
  outputTokensPerSec?: number;
  contextWindowTokens?: number;
  contextUsageRate?: number;
  costUsd?: number;
  llmCalls?: number;
  source: TurnUsageSource;
}

export interface TurnUsagePluginConfig {
  scope: 'workspace' | 'selected_bots';
  botIds: string[];
  triggerVisibility: 'always' | 'hover';
  audience: 'all' | 'admins';
  showCacheBreakdown: boolean;
  showCost: boolean;
  showLatency: boolean;
}

export interface WorkspaceTurnUsageState {
  enabled: boolean;
  installationId?: string;
  config: TurnUsagePluginConfig;
  viewerCanSee: boolean;
}

export interface WorkshopTurnUsageBotStat {
  botId: string;
  botName: string;
  cliId?: string | null;
  turns: number;
  totalTokens: number;
  uncachedInputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  avgCacheHitRate?: number;
  totalCostUsd?: number;
  lastSeenAt?: number;
}

export interface WorkshopTurnUsageOverview {
  windowDays: number;
  totalTurns: number;
  totalTokens: number;
  totalUncachedInputTokens: number;
  totalCacheReadTokens: number;
  totalCacheWriteTokens: number;
  totalOutputTokens: number;
  avgCacheHitRate?: number;
  totalCostUsd?: number;
  byBot: WorkshopTurnUsageBotStat[];
}

const MAX_TOKEN_COUNT = 1_000_000_000;
const MAX_DURATION_MS = 24 * 60 * 60 * 1_000;
const MAX_COST_USD = 100_000;
const MAX_LLM_CALLS = 10_000;
const MAX_LABEL_LEN = 128;

const ALLOWED_SOURCES = new Set<TurnUsageSource>([
  'official_gateway',
  'pi_sdk',
  'cli_stream',
  'remote_bot',
]);

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function sanitizeInt(value: unknown, max: number): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined;
  const floored = Math.floor(value);
  return floored > max ? undefined : floored;
}

function sanitizeFloat(value: unknown, max: number): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined;
  return value > max ? undefined : value;
}

function sanitizeRate(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined;
  return Math.min(1, Math.max(0, value));
}

function sanitizeLabel(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.length > MAX_LABEL_LEN ? trimmed.slice(0, MAX_LABEL_LEN) : trimmed;
}

export function computeCacheHitRate(
  uncachedInputTokens?: number,
  cacheReadTokens?: number,
  cacheWriteTokens?: number,
): number | undefined {
  if (cacheReadTokens === undefined && cacheWriteTokens === undefined) return undefined;
  const denom = (uncachedInputTokens ?? 0) + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0);
  if (denom <= 0) return undefined;
  return Math.min(1, Math.max(0, (cacheReadTokens ?? 0) / denom));
}

const STRICT_NON_NEG_NUMERIC_FIELDS = [
  'totalTokens',
  'uncachedInputTokens',
  'cacheReadTokens',
  'cacheWriteTokens',
  'outputTokens',
  'reasoningTokens',
  'durationMs',
  'outputTokensPerSec',
  'contextWindowTokens',
  'costUsd',
  'llmCalls',
  'cacheHitRate',
  'contextUsageRate',
] as const;

export function sanitizeTurnUsage(raw: unknown): TurnUsageSnapshot | undefined {
  const obj = asRecord(raw);
  if (!obj) return undefined;

  for (const field of STRICT_NON_NEG_NUMERIC_FIELDS) {
    const val = obj[field];
    if (val !== undefined && val !== null) {
      if (typeof val !== 'number' || !Number.isFinite(val) || val < 0) {
        return undefined;
      }
    }
  }

  const uncachedInputTokens = sanitizeInt(obj.uncachedInputTokens, MAX_TOKEN_COUNT);
  const cacheReadTokens = sanitizeInt(obj.cacheReadTokens, MAX_TOKEN_COUNT);
  const cacheWriteTokens = sanitizeInt(obj.cacheWriteTokens, MAX_TOKEN_COUNT);
  const outputTokens = sanitizeInt(obj.outputTokens, MAX_TOKEN_COUNT);
  const reasoningTokens = sanitizeInt(obj.reasoningTokens, MAX_TOKEN_COUNT);
  const explicitTotal = sanitizeInt(obj.totalTokens, MAX_TOKEN_COUNT);

  const hasComponentTokens =
    uncachedInputTokens !== undefined ||
    cacheReadTokens !== undefined ||
    cacheWriteTokens !== undefined ||
    outputTokens !== undefined;
  const derivedTotal = hasComponentTokens
    ? (uncachedInputTokens ?? 0) +
      (cacheReadTokens ?? 0) +
      (cacheWriteTokens ?? 0) +
      (outputTokens ?? 0)
    : undefined;
  const totalTokens = explicitTotal ?? derivedTotal;
  if (totalTokens === undefined || totalTokens <= 0) return undefined;

  const provider = sanitizeLabel(obj.provider);
  const model = sanitizeLabel(obj.model);
  const durationMs = sanitizeInt(obj.durationMs, MAX_DURATION_MS);
  const contextWindowTokens = sanitizeInt(obj.contextWindowTokens, MAX_TOKEN_COUNT);
  const costUsd = sanitizeFloat(obj.costUsd, MAX_COST_USD);
  const llmCalls = sanitizeInt(obj.llmCalls, MAX_LLM_CALLS);
  const cacheHitRate =
    computeCacheHitRate(uncachedInputTokens, cacheReadTokens, cacheWriteTokens) ??
    sanitizeRate(obj.cacheHitRate);
  const explicitSpeed = sanitizeFloat(obj.outputTokensPerSec, 1_000_000);
  const derivedSpeed =
    outputTokens !== undefined && outputTokens > 0 && durationMs !== undefined && durationMs >= 50
      ? Math.round((outputTokens / (durationMs / 1000)) * 10) / 10
      : undefined;
  const outputTokensPerSec = explicitSpeed ?? derivedSpeed;
  const contextUsageRate = sanitizeRate(obj.contextUsageRate);
  const source: TurnUsageSource =
    typeof obj.source === 'string' && ALLOWED_SOURCES.has(obj.source as TurnUsageSource)
      ? (obj.source as TurnUsageSource)
      : 'remote_bot';

  return {
    v: 1,
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
    totalTokens,
    ...(uncachedInputTokens !== undefined ? { uncachedInputTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(reasoningTokens !== undefined && reasoningTokens > 0 ? { reasoningTokens } : {}),
    ...(cacheHitRate !== undefined ? { cacheHitRate } : {}),
    ...(durationMs !== undefined && durationMs > 0 ? { durationMs } : {}),
    ...(outputTokensPerSec !== undefined && outputTokensPerSec > 0 ? { outputTokensPerSec } : {}),
    ...(contextWindowTokens !== undefined && contextWindowTokens > 0
      ? { contextWindowTokens }
      : {}),
    ...(contextUsageRate !== undefined ? { contextUsageRate } : {}),
    ...(costUsd !== undefined && costUsd > 0 ? { costUsd } : {}),
    ...(llmCalls !== undefined && llmCalls > 0 ? { llmCalls } : {}),
    source,
  };
}

export const DEFAULT_TURN_USAGE_CONFIG: TurnUsagePluginConfig = {
  scope: 'workspace',
  botIds: [],
  triggerVisibility: 'always',
  audience: 'all',
  showCacheBreakdown: true,
  showCost: true,
  showLatency: true,
};

export function normalizeTurnUsageConfig(raw: unknown): TurnUsagePluginConfig {
  const obj = asRecord(raw);
  if (!obj) return { ...DEFAULT_TURN_USAGE_CONFIG, botIds: [] };
  const scope = obj.scope === 'selected_bots' ? 'selected_bots' : 'workspace';
  const botIds = Array.from(
    new Set(
      (Array.isArray(obj.botIds) ? obj.botIds : [])
        .filter((item): item is string => typeof item === 'string')
        .map((item) => item.trim())
        .filter(Boolean),
    ),
  );
  return {
    scope,
    botIds,
    triggerVisibility: obj.triggerVisibility === 'hover' ? 'hover' : 'always',
    audience: obj.audience === 'admins' ? 'admins' : 'all',
    showCacheBreakdown: obj.showCacheBreakdown !== false,
    showCost: obj.showCost !== false,
    showLatency: obj.showLatency !== false,
  };
}

export function isTurnUsageVisibleForBot(
  state: WorkspaceTurnUsageState | null | undefined,
  botId: string | null | undefined,
): boolean {
  if (!state || !state.enabled || !state.viewerCanSee) return false;
  if (state.config.scope === 'workspace') return true;
  if (!botId) return false;
  return state.config.botIds.includes(botId);
}
