import type { TelemetryStream } from '@bubai/telemetry';

export interface WorkerRateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  retryAfterSec: number;
}

export interface WorkerByteBudgetResult {
  accepted: boolean;
  circuitOpen: boolean;
  dailyBytesUsed: number;
  dailyByteBudget: number;
}

export interface WorkerBudgetMetrics {
  utcDay: string;
  dailyBytesUsed: number;
  dailyByteBudget: number;
  circuitOpen: boolean;
  droppedEventsCount: number;
}

const WINDOW_MS = 60_000;
const MAX_RATE_KEYS = 5_000;

function formatUtcDay(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

export class WorkerBudgetGuard {
  private readonly windows = new Map<string, number[]>();
  private utcDay: string;
  private dailyBytesUsed = 0;
  private droppedEventsCount = 0;

  constructor(nowMs = Date.now()) {
    this.utcDay = formatUtcDay(nowMs);
  }

  checkRateLimit(
    ip: string,
    scope: string | number,
    rateLimitPerMin: number,
    nowMs = Date.now(),
  ): WorkerRateLimitResult {
    const key = `${ip || 'unknown'}:${scope}`;
    const cutoff = nowMs - WINDOW_MS;

    if (this.windows.size > MAX_RATE_KEYS) {
      this.pruneStaleWindows(cutoff);
    }

    const existing = this.windows.get(key) ?? [];
    const active = existing.filter((ts) => ts > cutoff);

    if (active.length >= rateLimitPerMin) {
      this.windows.set(key, active);
      const oldest = active[0] ?? nowMs;
      const retryAfterMs = Math.max(1_000, oldest + WINDOW_MS - nowMs);
      return {
        allowed: false,
        limit: rateLimitPerMin,
        remaining: 0,
        retryAfterSec: Math.ceil(retryAfterMs / 1_000),
      };
    }

    active.push(nowMs);
    this.windows.set(key, active);
    return {
      allowed: true,
      limit: rateLimitPerMin,
      remaining: Math.max(0, rateLimitPerMin - active.length),
      retryAfterSec: 0,
    };
  }

  private rollUtcDayIfNeeded(nowMs: number): void {
    const today = formatUtcDay(nowMs);
    if (today !== this.utcDay) {
      this.utcDay = today;
      this.dailyBytesUsed = 0;
      this.droppedEventsCount = 0;
    }
  }

  checkAndRecordBytes(
    stream: TelemetryStream,
    byteLength: number,
    dailyByteBudget: number,
    nowMs = Date.now(),
    bypassCircuitBreaker?: boolean,
  ): WorkerByteBudgetResult {
    this.rollUtcDayIfNeeded(nowMs);
    const safeBytes = Math.max(0, Math.floor(byteLength));

    // Soft circuit breaker: once daily budget is reached, drop posthog_event
    // and non-critical server logs (unless bypassCircuitBreaker is true),
    // while ALWAYS allowing client_error and diagnostic_index through.
    const shouldBypass =
      bypassCircuitBreaker ?? (stream === 'client_error' || stream === 'diagnostic_index');
    if (!shouldBypass && this.dailyBytesUsed >= dailyByteBudget) {
      this.droppedEventsCount += 1;
      return {
        accepted: false,
        circuitOpen: true,
        dailyBytesUsed: this.dailyBytesUsed,
        dailyByteBudget,
      };
    }

    this.dailyBytesUsed += safeBytes;
    const circuitOpen = this.dailyBytesUsed >= dailyByteBudget;

    return {
      accepted: true,
      circuitOpen,
      dailyBytesUsed: this.dailyBytesUsed,
      dailyByteBudget,
    };
  }

  getMetrics(dailyByteBudget: number, nowMs = Date.now()): WorkerBudgetMetrics {
    this.rollUtcDayIfNeeded(nowMs);
    return {
      utcDay: this.utcDay,
      dailyBytesUsed: this.dailyBytesUsed,
      dailyByteBudget,
      circuitOpen: this.dailyBytesUsed >= dailyByteBudget,
      droppedEventsCount: this.droppedEventsCount,
    };
  }

  reset(nowMs = Date.now()): void {
    this.windows.clear();
    this.utcDay = formatUtcDay(nowMs);
    this.dailyBytesUsed = 0;
    this.droppedEventsCount = 0;
  }

  private pruneStaleWindows(cutoff: number): void {
    for (const [k, timestamps] of this.windows.entries()) {
      const active = timestamps.filter((ts) => ts > cutoff);
      if (active.length === 0) {
        this.windows.delete(k);
      } else {
        this.windows.set(k, active);
      }
    }
  }
}
