import { Injectable } from '@nestjs/common';
import { CronExpressionEngine, type ParsedCron } from '../../common/cron/cron-expression.util.js';

export type WorkspacePlanTier = 'free' | 'pro' | 'ultra';
export type WorkspaceQuotaMode = 'off' | 'shadow' | 'enforce';
export type WorkspacePlanStatus = 'active' | 'expired' | 'canceled';

export interface WorkspaceQuotaLimits {
  maxMembers: number;
  maxSchedules: number;
  minScheduleIntervalSec: number;
  maxStorageBytes: number;
  maxUploadBytes: number;
  maxFreeWorkspacesPerOwner: number;
  maxLlmTokensPerHour: number;
  maxLlmTokensPerMonth: number;
  maxLlmOutputTokens: number;
  maxLlmConcurrentStreams: number;
}

export type WorkspaceQuotaOverrides = Partial<WorkspaceQuotaLimits>;

export interface StoredWorkspacePlanRow {
  organizationId: string;
  plan: string;
  status: string;
  overrides: unknown;
  expiresAt: Date | null;
}

export interface EffectiveWorkspacePlan {
  plan: WorkspacePlanTier;
  configuredPlan: WorkspacePlanTier;
  status: WorkspacePlanStatus;
  expiresAt: Date | null;
  overrides: WorkspaceQuotaOverrides | null;
  limits: WorkspaceQuotaLimits;
}

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

export const WORKSPACE_PLAN_LIMITS: Readonly<Record<WorkspacePlanTier, Readonly<WorkspaceQuotaLimits>>> = {
  free: {
    maxMembers: 10,
    maxSchedules: 2,
    minScheduleIntervalSec: 1800,
    maxStorageBytes: 500 * MIB,
    maxUploadBytes: 10 * MIB,
    maxFreeWorkspacesPerOwner: 2,
    maxLlmTokensPerHour: 100_000,
    maxLlmTokensPerMonth: 2_000_000,
    maxLlmOutputTokens: 4_096,
    maxLlmConcurrentStreams: 2,
  },
  pro: {
    maxMembers: 50,
    maxSchedules: 20,
    minScheduleIntervalSec: 300,
    maxStorageBytes: 10 * GIB,
    maxUploadBytes: 50 * MIB,
    maxFreeWorkspacesPerOwner: 2,
    maxLlmTokensPerHour: 500_000,
    maxLlmTokensPerMonth: 15_000_000,
    maxLlmOutputTokens: 8_192,
    maxLlmConcurrentStreams: 5,
  },
  ultra: {
    maxMembers: 200,
    maxSchedules: 100,
    minScheduleIntervalSec: 60,
    maxStorageBytes: 100 * GIB,
    maxUploadBytes: 100 * MIB,
    maxFreeWorkspacesPerOwner: 2,
    maxLlmTokensPerHour: 2_000_000,
    maxLlmTokensPerMonth: 60_000_000,
    maxLlmOutputTokens: 8_192,
    maxLlmConcurrentStreams: 10,
  },
};

export const QUOTA_LIMIT_KEYS: ReadonlyArray<keyof WorkspaceQuotaLimits> = [
  'maxMembers',
  'maxSchedules',
  'minScheduleIntervalSec',
  'maxStorageBytes',
  'maxUploadBytes',
  'maxFreeWorkspacesPerOwner',
  'maxLlmTokensPerHour',
  'maxLlmTokensPerMonth',
  'maxLlmOutputTokens',
  'maxLlmConcurrentStreams',
];

@Injectable()
export class QuotaPlansPolicy {
  static normalizePlan(raw: unknown): WorkspacePlanTier {
    if (typeof raw !== 'string') return 'free';
    const normalized = raw.trim().toLowerCase();
    if (normalized === 'pro' || normalized === 'ultra' || normalized === 'free') {
      return normalized;
    }
    return 'free';
  }

  static normalizeStatus(raw: unknown): WorkspacePlanStatus {
    if (typeof raw !== 'string') return 'active';
    const normalized = raw.trim().toLowerCase();
    if (normalized === 'active' || normalized === 'expired' || normalized === 'canceled') {
      return normalized;
    }
    return 'active';
  }

  static sanitizeOverrides(raw: unknown): WorkspaceQuotaOverrides | null {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return null;
    }
    const record = raw as Record<string, unknown>;
    const cleaned: WorkspaceQuotaOverrides = {};
    let count = 0;
    for (const key of QUOTA_LIMIT_KEYS) {
      const val = record[key];
      if (typeof val === 'number' && Number.isSafeInteger(val) && val >= 1) {
        cleaned[key] = val;
        count += 1;
      }
    }
    return count > 0 ? cleaned : null;
  }

  static getBaseLimits(plan: WorkspacePlanTier): WorkspaceQuotaLimits {
    return { ...WORKSPACE_PLAN_LIMITS[plan] };
  }

  static mergeOverrides(
    base: WorkspaceQuotaLimits,
    overrides: WorkspaceQuotaOverrides | null | undefined,
  ): WorkspaceQuotaLimits {
    if (!overrides) return { ...base };
    const clean = QuotaPlansPolicy.sanitizeOverrides(overrides);
    if (!clean) return { ...base };
    return { ...base, ...clean };
  }

  static resolveEffectivePlan(
    row: StoredWorkspacePlanRow | null | undefined,
    now = new Date(),
  ): EffectiveWorkspacePlan {
    if (!row) {
      return {
        plan: 'free',
        configuredPlan: 'free',
        status: 'active',
        expiresAt: null,
        overrides: null,
        limits: QuotaPlansPolicy.getBaseLimits('free'),
      };
    }

    const configuredPlan = QuotaPlansPolicy.normalizePlan(row.plan);
    const rawStatus = QuotaPlansPolicy.normalizeStatus(row.status);
    const expiresAt = row.expiresAt ?? null;
    const isExpired = Boolean(expiresAt && expiresAt.getTime() <= now.getTime());

    if (isExpired || rawStatus !== 'active') {
      return {
        plan: 'free',
        configuredPlan,
        status: isExpired ? 'expired' : rawStatus,
        expiresAt,
        overrides: null,
        limits: QuotaPlansPolicy.getBaseLimits('free'),
      };
    }

    const overrides = QuotaPlansPolicy.sanitizeOverrides(row.overrides);
    return {
      plan: configuredPlan,
      configuredPlan,
      status: 'active',
      expiresAt,
      overrides,
      limits: QuotaPlansPolicy.mergeOverrides(
        QuotaPlansPolicy.getBaseLimits(configuredPlan),
        overrides,
      ),
    };
  }

  /**
   * Computes the minimum interval (in seconds) between any two consecutive firings
   * of a 5-field cron expression (`minute hour day-of-month month day-of-week`).
   * When an IANA timezone is supplied, also evaluates actual scheduler UTC spacing
   * around `now` and around every DST offset transition in 2024..2032.
   */
  static computeMinCronIntervalSec(
    expr: string,
    timezone?: string | null,
    now = new Date(),
  ): number {
    const parsed = CronExpressionEngine.parseCronExpression(expr);
    const minutes = [...parsed.minutes].sort((a, b) => a - b);
    const hours = [...parsed.hours].sort((a, b) => a - b);

    const daySlots: number[] = [];
    for (const h of hours) {
      for (const m of minutes) {
        daySlots.push(h * 60 + m);
      }
    }

    let minMinutes = Number.POSITIVE_INFINITY;
    for (let i = 1; i < daySlots.length; i += 1) {
      const diff = daySlots[i]! - daySlots[i - 1]!;
      if (diff < minMinutes) minMinutes = diff;
    }

    const minDayGap = QuotaPlansPolicy.computeMinMatchingDayGap(parsed);
    if (Number.isFinite(minDayGap)) {
      const crossDayMinutes =
        minDayGap * 1440 - daySlots[daySlots.length - 1]! + daySlots[0]!;
      if (crossDayMinutes < minMinutes) {
        minMinutes = crossDayMinutes;
      }
    }

    if (!Number.isFinite(minMinutes) || minMinutes <= 0) {
      throw new Error(`No recurring firing interval found for cron "${expr}"`);
    }

    let minSec = minMinutes * 60;
    const trimmedTz = typeof timezone === 'string' ? timezone.trim() : '';
    if (!trimmedTz || minSec <= 60) {
      return minSec;
    }

    const tz = CronExpressionEngine.assertValidTimeZone(trimmedTz);
    const fmt = CronExpressionEngine.getZonedFormatter(tz);

    minSec = QuotaPlansPolicy.sampleConsecutiveMinSec(
      parsed,
      fmt,
      expr,
      now,
      Number.POSITIVE_INFINITY,
      6,
      366,
      minSec,
    );
    if (minSec <= 60) return 60;

    const transitions = CronExpressionEngine.getDstTransitions(tz);
    const DAY_MS = 86_400_000;
    const HOUR_MS = 3_600_000;
    const MINUTE_MS = 60_000;
    for (const trMs of transitions) {
      const lookbackMs = Math.min(DAY_MS, minSec * 1000) + MINUTE_MS;
      const windowStart = new Date(trMs - lookbackMs);
      const windowEndMs = trMs + Math.min(DAY_MS, Math.max(HOUR_MS, minSec * 1000));
      minSec = QuotaPlansPolicy.sampleConsecutiveMinSec(
        parsed,
        fmt,
        expr,
        windowStart,
        windowEndMs,
        32,
        3,
        minSec,
      );
      if (minSec <= 60) return 60;
    }

    return minSec;
  }

  private static sampleConsecutiveMinSec(
    parsed: ParsedCron,
    fmt: Intl.DateTimeFormat,
    expr: string,
    after: Date,
    windowEndMs: number,
    maxPairs: number,
    maxDays: number,
    currentMinSec: number,
  ): number {
    let minSec = currentMinSec;
    let prev: Date;
    try {
      prev = CronExpressionEngine.nextCronDateFromParsed(parsed, fmt, after, maxDays, expr);
    } catch {
      return minSec;
    }

    for (let i = 0; i < maxPairs && prev.getTime() <= windowEndMs; i += 1) {
      let next: Date;
      try {
        next = CronExpressionEngine.nextCronDateFromParsed(parsed, fmt, prev, maxDays, expr);
      } catch {
        break;
      }
      const diffSec = Math.round((next.getTime() - prev.getTime()) / 1000);
      if (diffSec > 0 && diffSec < minSec) {
        minSec = diffSec;
        if (minSec <= 60) return 60;
      }
      if (next.getTime() > windowEndMs) break;
      prev = next;
    }

    return minSec;
  }

  private static computeMinMatchingDayGap(params: {
    daysOfMonth: Set<number>;
    months: Set<number>;
    daysOfWeek: Set<number>;
    domWildcard: boolean;
    dowWildcard: boolean;
  }): number {
    const { daysOfMonth, months, daysOfWeek, domWildcard, dowWildcard } = params;
    if (months.size === 12 && domWildcard && dowWildcard) {
      return 1;
    }

    // Scan 9 calendar years (2024..2032, includes leap years 2024/2028/2032 & all 7 weekday alignments)
    const startUtc = Date.UTC(2024, 0, 1);
    const endUtc = Date.UTC(2033, 0, 1);
    const DAY_MS = 86_400_000;
    let prevMatchDayIdx = -1;
    let minGap = Number.POSITIVE_INFINITY;

    for (let ms = startUtc, idx = 0; ms < endUtc; ms += DAY_MS, idx += 1) {
      const d = new Date(ms);
      const month = d.getUTCMonth() + 1;
      if (!months.has(month)) continue;
      const dom = d.getUTCDate();
      const dow = d.getUTCDay();
      const domMatch = daysOfMonth.has(dom);
      const dowMatch = daysOfWeek.has(dow);
      const dayMatches =
        domWildcard && dowWildcard
          ? true
          : domWildcard
            ? dowMatch
            : dowWildcard
              ? domMatch
              : domMatch || dowMatch;
      if (!dayMatches) continue;
      if (prevMatchDayIdx >= 0) {
        const gap = idx - prevMatchDayIdx;
        if (gap < minGap) {
          minGap = gap;
          if (minGap === 1) return 1;
        }
      }
      prevMatchDayIdx = idx;
    }
    return minGap;
  }

  resolveEffectivePlan(row: StoredWorkspacePlanRow | null | undefined, now?: Date): EffectiveWorkspacePlan {
    return QuotaPlansPolicy.resolveEffectivePlan(row, now);
  }

  computeMinCronIntervalSec(expr: string, timezone?: string | null, now?: Date): number {
    return QuotaPlansPolicy.computeMinCronIntervalSec(expr, timezone, now);
  }
}
