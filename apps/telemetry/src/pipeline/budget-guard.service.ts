import { HttpException, HttpStatus, Injectable } from '@nestjs/common';
import type { TelemetryStream } from '@bubai/telemetry';
import { TelemetryConfigService } from '../config/telemetry-config.service.js';

export interface RateLimitCheckResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  retryAfterSec: number;
}

export interface ByteBudgetResult {
  accepted: boolean;
  circuitOpen: boolean;
  dailyBytesUsed: number;
  dailyByteBudget: number;
}

export interface BudgetMetricsSnapshot {
  utcDay: string;
  dailyBytesUsed: number;
  dailyByteBudget: number;
  circuitOpen: boolean;
  droppedEventsCount: number;
}

const WINDOW_MS = 60_000;
const MAX_RATE_KEYS = 20_000;

function formatUtcDay(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

@Injectable()
export class BudgetGuardService {
  // Map of `${ip}:${scope}` -> array of request timestamps within current 60s window
  private readonly windows = new Map<string, number[]>();
  private utcDay: string;
  private dailyBytesUsed = 0;
  private droppedEventsCount = 0;

  constructor(private readonly config: TelemetryConfigService) {
    this.utcDay = formatUtcDay(Date.now());
  }

  checkRateLimit(ip: string, scope: string | number, nowMs = Date.now()): RateLimitCheckResult {
    const limit = this.config.rateLimitPerMin;
    const key = `${ip || 'unknown'}:${scope}`;
    const cutoff = nowMs - WINDOW_MS;

    if (this.windows.size > MAX_RATE_KEYS) {
      this.pruneStaleWindows(cutoff);
    }

    const existing = this.windows.get(key) ?? [];
    const active = existing.filter((ts) => ts > cutoff);

    if (active.length >= limit) {
      this.windows.set(key, active);
      const oldest = active[0] ?? nowMs;
      const retryAfterMs = Math.max(1_000, oldest + WINDOW_MS - nowMs);
      return {
        allowed: false,
        limit,
        remaining: 0,
        retryAfterSec: Math.ceil(retryAfterMs / 1_000),
      };
    }

    active.push(nowMs);
    this.windows.set(key, active);
    return {
      allowed: true,
      limit,
      remaining: Math.max(0, limit - active.length),
      retryAfterSec: 0,
    };
  }

  assertRateLimit(ip: string, scope: string | number, nowMs = Date.now()): void {
    const result = this.checkRateLimit(ip, scope, nowMs);
    if (!result.allowed) {
      throw new HttpException(
        {
          error: 'Too Many Requests',
          retryAfterSec: result.retryAfterSec,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }

  private rollUtcDayIfNeeded(nowMs: number): void {
    const today = formatUtcDay(nowMs);
    if (today !== this.utcDay) {
      this.utcDay = today;
      this.dailyBytesUsed = 0;
      this.droppedEventsCount = 0;
    }
  }

  isCircuitOpen(nowMs = Date.now()): boolean {
    this.rollUtcDayIfNeeded(nowMs);
    return this.dailyBytesUsed >= this.config.dailyByteBudget;
  }

  checkAndRecordBytes(
    stream: TelemetryStream,
    byteLength: number,
    nowMs = Date.now(),
  ): ByteBudgetResult {
    this.rollUtcDayIfNeeded(nowMs);
    const budget = this.config.dailyByteBudget;
    const safeBytes = Math.max(0, Math.floor(byteLength));

    // Soft circuit breaker: once daily budget is reached, drop posthog_event
    // while ALWAYS allowing client_error, diagnostic_index, and server streams through.
    if (stream === 'posthog_event' && this.dailyBytesUsed >= budget) {
      this.droppedEventsCount += 1;
      return {
        accepted: false,
        circuitOpen: true,
        dailyBytesUsed: this.dailyBytesUsed,
        dailyByteBudget: budget,
      };
    }

    this.dailyBytesUsed += safeBytes;
    const circuitOpen = this.dailyBytesUsed >= budget;

    return {
      accepted: true,
      circuitOpen,
      dailyBytesUsed: this.dailyBytesUsed,
      dailyByteBudget: budget,
    };
  }

  getMetrics(nowMs = Date.now()): BudgetMetricsSnapshot {
    this.rollUtcDayIfNeeded(nowMs);
    return {
      utcDay: this.utcDay,
      dailyBytesUsed: this.dailyBytesUsed,
      dailyByteBudget: this.config.dailyByteBudget,
      circuitOpen: this.dailyBytesUsed >= this.config.dailyByteBudget,
      droppedEventsCount: this.droppedEventsCount,
    };
  }

  resetForTests(nowMs = Date.now()): void {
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
