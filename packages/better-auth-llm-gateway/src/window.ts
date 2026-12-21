import type { QuotaViolation, QuotaWindowAlign, QuotaWindowRule, ReserveWindowInput } from './types.js';

export const DEFAULT_STALE_RESERVATION_TTL_MS = 15 * 60 * 1000;

export function resolveWindowBounds(
  align: QuotaWindowAlign,
  now: Date,
): { windowStart: Date; resetAt: Date } {
  if (align === 'utc_hour') {
    const windowStart = new Date(
      Date.UTC(
        now.getUTCFullYear(),
        now.getUTCMonth(),
        now.getUTCDate(),
        now.getUTCHours(),
        0,
        0,
        0,
      ),
    );
    const resetAt = new Date(windowStart.getTime() + 3_600_000);
    return { windowStart, resetAt };
  }

  if (align === 'utc_month') {
    const windowStart = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0, 0),
    );
    const resetAt = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1, 0, 0, 0, 0),
    );
    return { windowStart, resetAt };
  }

  const periodMs = Math.max(1, Math.floor(align.rollingSeconds)) * 1000;
  const startMs = Math.floor(now.getTime() / periodMs) * periodMs;
  return {
    windowStart: new Date(startMs),
    resetAt: new Date(startMs + periodMs),
  };
}

export function buildBucketId(scopeId: string, windowKind: string, windowStart: Date): string {
  return `${scopeId}:${windowKind}:${windowStart.toISOString()}`;
}

export function resolveReserveWindows(
  scopeId: string,
  rules: ReadonlyArray<QuotaWindowRule>,
  now: Date,
): ReserveWindowInput[] {
  return rules.map((rule) => {
    const { windowStart, resetAt } = resolveWindowBounds(rule.align, now);
    return {
      bucketId: buildBucketId(scopeId, rule.kind, windowStart),
      kind: rule.kind,
      windowStart,
      resetAt,
      maxTokens: Math.max(0, Math.floor(rule.maxTokens)),
    };
  });
}

/** Deterministic sort order across windows (e.g. 'hour' before 'month') to eliminate PG lock deadlocks. */
export function sortReserveWindows(windows: ReadonlyArray<ReserveWindowInput>): ReserveWindowInput[] {
  return [...windows].sort((a, b) => {
    if (a.kind !== b.kind) return a.kind < b.kind ? -1 : 1;
    if (a.bucketId !== b.bucketId) return a.bucketId < b.bucketId ? -1 : 1;
    return 0;
  });
}

export function quotaResourceForWindowKind(kind: string): string {
  if (kind === 'hour') return 'llm_tokens_hourly';
  if (kind === 'month') return 'llm_tokens_monthly';
  return `llm_tokens_${kind}`;
}

export function buildQuotaViolation(
  window: ReserveWindowInput,
  plan: string,
  used: number,
  now: Date,
): QuotaViolation {
  const resource = quotaResourceForWindowKind(window.kind);
  const retryAfterSec = Math.max(1, Math.ceil((window.resetAt.getTime() - now.getTime()) / 1000));
  const message =
    window.kind === 'hour'
      ? 'Hourly official AI token quota exceeded'
      : window.kind === 'month'
        ? 'Monthly official AI token quota exceeded'
        : `Official AI token quota exceeded (${window.kind})`;
  return {
    resource,
    windowKind: window.kind,
    plan,
    used: Math.max(0, Math.round(used)),
    limit: window.maxTokens,
    resetAt: window.resetAt.toISOString(),
    retryAfterSec,
    message,
  };
}

export function isReservationStale(
  reservedAt: Date | string | null | undefined,
  now: Date,
  staleTtlMs: number = DEFAULT_STALE_RESERVATION_TTL_MS,
): boolean {
  if (!reservedAt) return false;
  const ts = reservedAt instanceof Date ? reservedAt.getTime() : new Date(reservedAt).getTime();
  if (!Number.isFinite(ts)) return false;
  return now.getTime() - ts >= staleTtlMs;
}
