import type {
  TurnUsagePluginConfig,
  TurnUsageSnapshot,
  TurnUsageSource,
  WorkspaceTurnUsageState,
} from './types.js';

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
  if (floored > max) return undefined;
  return floored;
}

function sanitizeFloat(value: unknown, max: number): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined;
  if (value > max) return undefined;
  return value;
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

function sanitizeSource(value: unknown): TurnUsageSource {
  if (typeof value === 'string' && ALLOWED_SOURCES.has(value as TurnUsageSource)) {
    return value as TurnUsageSource;
  }
  return 'remote_bot';
}

export function computeCacheHitRate(
  uncachedInputTokens?: number,
  cacheReadTokens?: number,
  cacheWriteTokens?: number,
): number | undefined {
  if (cacheReadTokens === undefined && cacheWriteTokens === undefined) return undefined;
  const uncached = uncachedInputTokens ?? 0;
  const read = cacheReadTokens ?? 0;
  const write = cacheWriteTokens ?? 0;
  const denom = uncached + read + write;
  if (denom <= 0) return undefined;
  return Math.min(1, Math.max(0, read / denom));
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

  const computedCacheHitRate = computeCacheHitRate(
    uncachedInputTokens,
    cacheReadTokens,
    cacheWriteTokens,
  );
  const cacheHitRate = computedCacheHitRate ?? sanitizeRate(obj.cacheHitRate);

  const explicitSpeed = sanitizeFloat(obj.outputTokensPerSec, 1_000_000);
  const derivedSpeed =
    outputTokens !== undefined && outputTokens > 0 && durationMs !== undefined && durationMs >= 50
      ? Math.round((outputTokens / (durationMs / 1000)) * 10) / 10
      : undefined;
  const outputTokensPerSec = explicitSpeed ?? derivedSpeed;

  const contextUsageRate = sanitizeRate(obj.contextUsageRate);
  const source = sanitizeSource(obj.source);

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

export function accumulateTurnUsage(
  entries: ReadonlyArray<Partial<TurnUsageSnapshot> | undefined | null>,
  overrides?: {
    provider?: string;
    model?: string;
    durationMs?: number;
    source?: TurnUsageSource;
  },
): TurnUsageSnapshot | undefined {
  const valid: TurnUsageSnapshot[] = [];
  for (const item of entries) {
    if (!item) continue;
    const clean = sanitizeTurnUsage({
      ...item,
      source: item.source ?? overrides?.source ?? 'cli_stream',
    });
    if (clean) valid.push(clean);
  }
  if (valid.length === 0) return undefined;

  let totalTokens = 0;
  let uncachedInputTokens: number | undefined;
  let cacheReadTokens: number | undefined;
  let cacheWriteTokens: number | undefined;
  let outputTokens: number | undefined;
  let reasoningTokens: number | undefined;
  let costUsd: number | undefined;
  let llmCalls = 0;
  let provider: string | undefined;
  let model: string | undefined;
  let contextWindowTokens: number | undefined;
  let contextUsageRate: number | undefined;
  let durationMs = 0;
  let source: TurnUsageSource = overrides?.source ?? valid[valid.length - 1]!.source;

  for (const item of valid) {
    totalTokens += item.totalTokens;
    if (item.uncachedInputTokens !== undefined) {
      uncachedInputTokens = (uncachedInputTokens ?? 0) + item.uncachedInputTokens;
    }
    if (item.cacheReadTokens !== undefined) {
      cacheReadTokens = (cacheReadTokens ?? 0) + item.cacheReadTokens;
    }
    if (item.cacheWriteTokens !== undefined) {
      cacheWriteTokens = (cacheWriteTokens ?? 0) + item.cacheWriteTokens;
    }
    if (item.outputTokens !== undefined) {
      outputTokens = (outputTokens ?? 0) + item.outputTokens;
    }
    if (item.reasoningTokens !== undefined) {
      reasoningTokens = (reasoningTokens ?? 0) + item.reasoningTokens;
    }
    if (item.costUsd !== undefined) {
      costUsd = (costUsd ?? 0) + item.costUsd;
    }
    llmCalls += item.llmCalls ?? 1;
    if (item.provider) provider = item.provider;
    if (item.model) model = item.model;
    if (item.contextWindowTokens !== undefined) {
      contextWindowTokens = item.contextWindowTokens;
    }
    if (item.contextUsageRate !== undefined) {
      contextUsageRate = item.contextUsageRate;
    }
    if (item.durationMs !== undefined) {
      durationMs += item.durationMs;
    }
    source = item.source;
  }

  const finalDuration =
    overrides?.durationMs !== undefined && overrides.durationMs > 0
      ? overrides.durationMs
      : durationMs > 0
        ? durationMs
        : undefined;

  return sanitizeTurnUsage({
    v: 1,
    provider: overrides?.provider ?? provider,
    model: overrides?.model ?? model,
    totalTokens,
    uncachedInputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    outputTokens,
    reasoningTokens,
    durationMs: finalDuration,
    contextWindowTokens,
    contextUsageRate,
    costUsd,
    llmCalls,
    source: overrides?.source ?? source,
  });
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
  const rawBotIds = Array.isArray(obj.botIds) ? obj.botIds : [];
  const botIds = Array.from(
    new Set(
      rawBotIds
        .filter((item): item is string => typeof item === 'string')
        .map((item) => item.trim())
        .filter(Boolean),
    ),
  );
  const triggerVisibility = obj.triggerVisibility === 'hover' ? 'hover' : 'always';
  const audience = obj.audience === 'admins' ? 'admins' : 'all';

  return {
    scope,
    botIds,
    triggerVisibility,
    audience,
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

export function formatTurnUsageProviderModel(
  usage: Pick<TurnUsageSnapshot, 'provider' | 'model'>,
): string | undefined {
  const provider = usage.provider?.trim();
  const model = usage.model?.trim();
  if (provider && model) {
    if (model.startsWith(`${provider}/`)) return model;
    return `${provider}/${model}`;
  }
  return model || provider || undefined;
}

export function formatCompactTokens(tokens: number): string {
  const safe = Math.max(0, Math.round(tokens));
  if (safe < 1_000) return String(safe);
  if (safe < 1_000_000) {
    const k = safe / 1_000;
    return `${k >= 100 ? k.toFixed(0) : k.toFixed(1).replace(/\.0$/, '')}K`;
  }
  const m = safe / 1_000_000;
  return `${m >= 100 ? m.toFixed(0) : m.toFixed(2).replace(/\.?0+$/, '')}M`;
}

export function formatExactTokens(tokens: number): string {
  return String(Math.max(0, Math.round(tokens))).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

export function formatCacheHitRate(rate: number): string {
  const clamped = Math.min(1, Math.max(0, rate));
  const pct = clamped * 100;
  if (pct === 0) return '0%';
  if (pct === 100) return '100%';
  return `${pct.toFixed(1)}%`;
}

export function formatUsdCost(costUsd: number): string {
  if (!Number.isFinite(costUsd) || costUsd <= 0) return '$0';
  if (costUsd < 0.0001) return '<$0.0001';
  if (costUsd < 0.01) return `$${costUsd.toFixed(4)}`;
  if (costUsd < 1) return `$${costUsd.toFixed(3)}`;
  return `$${costUsd.toFixed(2)}`;
}

export function formatTurnDuration(durationMs: number): string {
  if (!Number.isFinite(durationMs) || durationMs <= 0) return '0s';
  if (durationMs < 1_000) return `${Math.round(durationMs)}ms`;
  const totalSec = durationMs / 1_000;
  if (totalSec < 60) return `${totalSec.toFixed(1)}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = Math.round(totalSec % 60);
  return secs === 0 ? `${mins}m` : `${mins}m ${secs}s`;
}
