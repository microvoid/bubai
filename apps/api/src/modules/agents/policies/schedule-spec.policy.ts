import { Injectable } from '@nestjs/common';
import { CronSchedulePolicy } from './cron-schedule.policy.js';

export type ScheduleKind = 'interval' | 'cron' | 'once';

export interface ScheduleSpecInput {
  scheduleKind?: ScheduleKind;
  kind?: ScheduleKind;
  intervalSec?: number | null;
  cronExpr?: string | null;
  timezone?: string | null;
  timeZone?: string | null;
  runAt?: string | Date | null;
  delaySec?: number | null;
  maxRuns?: number | null;
}

export interface ResolvedScheduleSpec {
  scheduleKind: ScheduleKind;
  intervalSec: number;
  cronExpr: string | null;
  timezone: string;
  runAt: Date | null;
  nextRunAt: Date;
  maxRuns: number | null;
}

export interface StoredScheduleSpec {
  scheduleKind: string;
  intervalSec: number;
  cronExpr: string | null;
  timezone: string;
  runAt: Date | null;
}

const LOCAL_DATETIME_RE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/;
const EXPLICIT_OFFSET_RE = /(?:Z|[+-]\d{2}:?\d{2})$/i;

function getZonedDateParts(date: Date, timeZone: string) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const map: Record<string, number> = {};
  for (const part of fmt.formatToParts(date)) {
    if (part.type !== 'literal') {
      map[part.type] = Number(part.value);
    }
  }
  return {
    year: map.year!,
    month: map.month!,
    day: map.day!,
    hour: map.hour! % 24,
    minute: map.minute!,
    second: map.second!,
  };
}

@Injectable()
export class ScheduleSpecPolicy {
  static resolveMaxRuns(scheduleKind: string, maxRuns: number | null | undefined): number | null {
    if (maxRuns !== undefined && maxRuns !== null && (!Number.isInteger(maxRuns) || maxRuns < 1)) {
      throw new Error('maxRuns must be a positive integer');
    }
    if (scheduleKind === 'once') {
      if (maxRuns !== undefined && maxRuns !== null && maxRuns > 1) {
        throw new Error('One-shot schedules cannot have maxRuns > 1');
      }
      return 1;
    }
    return maxRuns ?? null;
  }

  static parseRunAtInput(raw: string | Date, timeZone: string): Date {
    if (raw instanceof Date) {
      if (!Number.isFinite(raw.getTime())) {
        throw new Error('runAt must be a valid datetime');
      }
      return raw;
    }

    const trimmed = String(raw ?? '').trim();
    if (!trimmed) {
      throw new Error('runAt is required');
    }

    if (EXPLICIT_OFFSET_RE.test(trimmed)) {
      const parsed = new Date(trimmed);
      if (!Number.isFinite(parsed.getTime())) {
        throw new Error(`Invalid runAt datetime: "${trimmed}"`);
      }
      const datePrefix = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})/);
      if (datePrefix) {
        const y = Number(datePrefix[1]);
        const m = Number(datePrefix[2]);
        const d = Number(datePrefix[3]);
        const check = new Date(Date.UTC(y, m - 1, d));
        if (check.getUTCFullYear() !== y || check.getUTCMonth() + 1 !== m || check.getUTCDate() !== d) {
          throw new Error(`Invalid calendar date in runAt: "${trimmed}"`);
        }
      }
      return parsed;
    }

    const match = LOCAL_DATETIME_RE.exec(trimmed);
    if (!match) {
      throw new Error(
        `Invalid runAt datetime "${trimmed}". Expected ISO format like "2026-12-04T18:00+08:00" or "2026-12-04T18:00"`,
      );
    }

    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const hour = Number(match[4]);
    const minute = Number(match[5]);
    const second = match[6] !== undefined ? Number(match[6]) : 0;

    const calendarCheck = new Date(Date.UTC(year, month - 1, day));
    if (
      calendarCheck.getUTCFullYear() !== year
      || calendarCheck.getUTCMonth() + 1 !== month
      || calendarCheck.getUTCDate() !== day
      || hour > 23
      || minute > 59
      || second > 59
    ) {
      throw new Error(`Invalid calendar date or time in runAt: "${trimmed}"`);
    }

    const tz = CronSchedulePolicy.assertValidTimeZone(timeZone);
    const targetUtcMs = Date.UTC(year, month - 1, day, hour, minute, second);

    let guessMs = targetUtcMs;
    for (let i = 0; i < 3; i++) {
      const actual = getZonedDateParts(new Date(guessMs), tz);
      const actualAsUtcMs = Date.UTC(
        actual.year,
        actual.month - 1,
        actual.day,
        actual.hour,
        actual.minute,
        actual.second,
      );
      const diff = targetUtcMs - actualAsUtcMs;
      if (diff === 0) break;
      guessMs += diff;
    }

    return new Date(guessMs);
  }

  static resolveScheduleSpec(
    input: ScheduleSpecInput,
    options: {
      minIntervalSec: number;
      defaultTimeZone: string;
      now?: Date;
    },
  ): ResolvedScheduleSpec {
    const now = options.now ?? new Date();
    const rawTz = input.timezone ?? input.timeZone;
    const timezone = CronSchedulePolicy.assertValidTimeZone(rawTz?.trim() || options.defaultTimeZone);

    const explicitKind = input.scheduleKind ?? input.kind;
    if (explicitKind !== undefined && explicitKind !== 'interval' && explicitKind !== 'cron' && explicitKind !== 'once') {
      throw new Error(`Invalid scheduleKind: "${String(explicitKind)}"`);
    }

    const hasCron = typeof input.cronExpr === 'string' && input.cronExpr.trim().length > 0;
    const hasRunAt = input.runAt !== undefined && input.runAt !== null && String(input.runAt).trim().length > 0;
    const hasDelay = input.delaySec !== undefined && input.delaySec !== null;
    const hasOnce = hasRunAt || hasDelay;
    // Stored cron/once rows persist intervalSec=0; allow clients echoing intervalSec=0 when explicitKind is cron/once.
    const ignoreZeroInterval =
      input.intervalSec === 0 && (explicitKind === 'cron' || explicitKind === 'once');
    const hasInterval =
      input.intervalSec !== undefined && input.intervalSec !== null && !ignoreZeroInterval;

    const modeCount = Number(hasInterval) + Number(hasCron) + Number(hasOnce);
    if (modeCount === 0) {
      throw new Error('Must specify one of intervalSec, cronExpr, runAt, or delaySec');
    }
    if (modeCount > 1) {
      throw new Error('Specify only one schedule mode: intervalSec, cronExpr, or runAt/delaySec');
    }
    if (hasRunAt && hasDelay) {
      throw new Error('Specify either runAt or delaySec, not both');
    }

    const inferredKind: ScheduleKind = hasCron ? 'cron' : hasOnce ? 'once' : 'interval';
    if (explicitKind !== undefined && explicitKind !== inferredKind) {
      throw new Error(`scheduleKind "${explicitKind}" does not match supplied schedule fields ("${inferredKind}")`);
    }

    const maxRuns = ScheduleSpecPolicy.resolveMaxRuns(inferredKind, input.maxRuns);

    if (inferredKind === 'interval') {
      const intervalSec = Math.floor(Number(input.intervalSec));
      if (!Number.isFinite(intervalSec) || intervalSec < options.minIntervalSec) {
        throw new Error(`intervalSec must be at least ${options.minIntervalSec}`);
      }
      return {
        scheduleKind: 'interval',
        intervalSec,
        cronExpr: null,
        timezone,
        runAt: null,
        nextRunAt: new Date(now.getTime() + intervalSec * 1000),
        maxRuns,
      };
    }

    if (inferredKind === 'cron') {
      const cronExpr = input.cronExpr!.trim();
      CronSchedulePolicy.parseCronExpression(cronExpr);
      const nextRunAt = CronSchedulePolicy.nextCronDate(cronExpr, timezone, now);
      return {
        scheduleKind: 'cron',
        intervalSec: 0,
        cronExpr,
        timezone,
        runAt: null,
        nextRunAt,
        maxRuns,
      };
    }

    let runAt: Date;
    if (hasDelay) {
      const delaySec = Math.floor(Number(input.delaySec));
      if (!Number.isFinite(delaySec) || delaySec < options.minIntervalSec) {
        throw new Error(`delaySec must be at least ${options.minIntervalSec}`);
      }
      runAt = new Date(now.getTime() + delaySec * 1000);
    } else {
      runAt = ScheduleSpecPolicy.parseRunAtInput(input.runAt!, timezone);
      if (runAt.getTime() <= now.getTime()) {
        throw new Error('runAt must be in the future');
      }
    }

    return {
      scheduleKind: 'once',
      intervalSec: 0,
      cronExpr: null,
      timezone,
      runAt,
      nextRunAt: runAt,
      maxRuns,
    };
  }

  static computeNextRunAt(spec: StoredScheduleSpec, fromDate: Date): Date | null {
    if (spec.scheduleKind === 'once') {
      return spec.runAt && spec.runAt.getTime() > fromDate.getTime() ? spec.runAt : null;
    }
    if (spec.scheduleKind === 'cron') {
      if (!spec.cronExpr) return null;
      return CronSchedulePolicy.nextCronDate(spec.cronExpr, spec.timezone || 'Asia/Shanghai', fromDate);
    }
    const intervalSec = Math.max(1, spec.intervalSec || 60);
    return new Date(fromDate.getTime() + intervalSec * 1000);
  }

  static formatSchedulePromptHeader(spec: StoredScheduleSpec, runCount: number, title?: string | null): string {
    const label = spec.scheduleKind === 'once'
      ? `一次性提醒${spec.runAt ? ` ${spec.runAt.toISOString()}` : ''} (${spec.timezone || 'Asia/Shanghai'})`
      : spec.scheduleKind === 'cron'
        ? `cron "${spec.cronExpr}" (${spec.timezone || 'Asia/Shanghai'})`
        : `每 ${spec.intervalSec}s`;
    return `[定时任务 #${runCount} · ${label}${title ? ` · ${title}` : ''}]`;
  }
}
