import { DEFAULT_LOCALE, resolveLocale, translateServer } from '@bubai/i18n';
import type { AgentSchedule } from './types.js';

export type ScheduleStatusKind = 'running' | 'failing' | 'expired' | 'done' | 'paused' | 'active';

export interface ScheduleStatusInfo {
  kind: ScheduleStatusKind;
  label: string;
}

export interface ScheduleWeekdayItem {
  value: '1' | '2' | '3' | '4' | '5' | '6' | '0';
  short: string;
  label: string;
}

const WEEKDAY_DEFS = [
  { value: '1', key: 'mon' },
  { value: '2', key: 'tue' },
  { value: '3', key: 'wed' },
  { value: '4', key: 'thu' },
  { value: '5', key: 'fri' },
  { value: '6', key: 'sat' },
  { value: '0', key: 'sun' },
] as const;

export function getScheduleWeekdays(locale?: string): ScheduleWeekdayItem[] {
  return WEEKDAY_DEFS.map(({ value, key }) => ({
    value,
    short: translateServer(locale, `agents:schedule.weekdays.short.${key}`),
    label: translateServer(locale, `agents:schedule.weekdays.full.${key}`),
  }));
}

export const SCHEDULE_WEEKDAYS: readonly ScheduleWeekdayItem[] = getScheduleWeekdays(DEFAULT_LOCALE);

export function isScheduleExpired(
  schedule: Pick<AgentSchedule, 'enabled' | 'expiresAt' | 'lastRunStatus'>,
  nowMs = Date.now(),
): boolean {
  if (schedule.lastRunStatus === 'expired') return true;
  if (!schedule.enabled && schedule.expiresAt) {
    const expMs = new Date(schedule.expiresAt).getTime();
    if (Number.isFinite(expMs) && expMs <= nowMs) return true;
  }
  return false;
}

export function getScheduleStatus(
  schedule: Pick<
    AgentSchedule,
    'enabled' | 'consecutiveFailures' | 'maxRuns' | 'runCount' | 'expiresAt' | 'lastRunStatus' | 'scheduleKind'
  >,
  nowMs = Date.now(),
  locale?: string,
): ScheduleStatusInfo {
  let kind: ScheduleStatusKind = 'active';
  if (schedule.lastRunStatus === 'running') {
    kind = 'running';
  } else if (schedule.consecutiveFailures >= 3 && !schedule.enabled) {
    kind = 'failing';
  } else if (isScheduleExpired(schedule, nowMs)) {
    kind = 'expired';
  } else if (
    !schedule.enabled &&
    ((schedule.maxRuns !== null && schedule.runCount >= schedule.maxRuns) ||
      (schedule.scheduleKind === 'once' && schedule.runCount >= 1))
  ) {
    kind = 'done';
  } else if (!schedule.enabled) {
    kind = 'paused';
  }
  return { kind, label: translateServer(locale, `agents:schedule.status.${kind}`) };
}

export function formatIntervalLabel(seconds: number, locale?: string): string {
  if (!Number.isFinite(seconds) || seconds <= 0) {
    return translateServer(locale, 'agents:schedule.interval.custom');
  }
  if (seconds % 86400 === 0) {
    return translateServer(locale, 'agents:schedule.interval.days', { count: seconds / 86400 });
  }
  if (seconds % 3600 === 0) {
    return translateServer(locale, 'agents:schedule.interval.hours', { count: seconds / 3600 });
  }
  if (seconds % 60 === 0) {
    return translateServer(locale, 'agents:schedule.interval.minutes', { count: seconds / 60 });
  }
  return translateServer(locale, 'agents:schedule.interval.seconds', { count: seconds });
}

export function formatScheduleDateTime(
  iso: string | null | undefined,
  timezone?: string | null,
  locale?: string,
): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const resolvedLocale = resolveLocale(locale, DEFAULT_LOCALE);
  try {
    return d.toLocaleString(resolvedLocale, {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      ...(timezone ? { timeZone: timezone } : {}),
    });
  } catch {
    return d.toLocaleString(resolvedLocale, {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  }
}

export function formatNextRunLabel(
  iso: string | null,
  timezone?: string | null,
  locale?: string,
): string {
  if (!iso) return translateServer(locale, 'agents:schedule.nextRun.none');
  const formatted = formatScheduleDateTime(iso, timezone, locale);
  return formatted
    ? translateServer(locale, 'agents:schedule.nextRun.at', { time: formatted })
    : translateServer(locale, 'agents:schedule.nextRun.none');
}

export function formatRunDuration(startedAt: string, finishedAt: string | null): string | null {
  if (!finishedAt) return null;
  const start = new Date(startedAt).getTime();
  const end = new Date(finishedAt).getTime();
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
  const diffMs = end - start;
  if (diffMs < 1000) return `${diffMs}ms`;
  const totalSec = Math.round(diffMs / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return sec > 0 ? `${min}m ${sec}s` : `${min}m`;
}

function appendTimezone(description: string, timezone: string, locale?: string): string {
  if (!timezone) return description;
  return translateServer(locale, 'agents:schedule.describe.withTimezone', {
    description,
    timezone,
  });
}

export function describeSchedule(
  schedule: Pick<AgentSchedule, 'scheduleKind' | 'intervalSec' | 'cronExpr' | 'timezone' | 'runAt' | 'nextRunAt'>,
  locale?: string,
): string {
  const tz = schedule.timezone?.trim() || '';

  if (schedule.scheduleKind === 'once') {
    const targetIso = schedule.runAt || schedule.nextRunAt;
    const formatted = formatScheduleDateTime(targetIso, tz || undefined, locale);
    if (!formatted) {
      return translateServer(locale, 'agents:schedule.describe.onceFallback');
    }
    const base = translateServer(locale, 'agents:schedule.describe.onceAt', { time: formatted });
    return appendTimezone(base, tz, locale);
  }

  if (schedule.scheduleKind === 'cron' && schedule.cronExpr) {
    const parts = schedule.cronExpr.trim().split(/\s+/);
    if (parts.length === 5) {
      const [min, hour, dom, month, dow] = parts as [string, string, string, string, string];
      if (/^\d+$/.test(min) && /^\d+$/.test(hour) && month === '*') {
        const hh = hour.padStart(2, '0');
        const mm = min.padStart(2, '0');
        const time = `${hh}:${mm}`;
        if (dom === '*' && dow === '*') {
          const base = translateServer(locale, 'agents:schedule.describe.daily', { time });
          return appendTimezone(base, tz, locale);
        }
        if (dom === '*' && /^[0-7,]+$/.test(dow)) {
          const days = [...new Set(dow.split(',').map((d) => (d === '7' ? '0' : d)))];
          const weekdays = getScheduleWeekdays(locale);
          const labels = weekdays.filter((w) => days.includes(w.value)).map((w) => w.short);
          if (labels.length > 0) {
            const sep = translateServer(locale, 'agents:schedule.weekdays.separator');
            const base = translateServer(locale, 'agents:schedule.describe.weekly', {
              days: labels.join(sep),
              time,
            });
            return appendTimezone(base, tz, locale);
          }
        }
        if (/^\d+$/.test(dom) && dow === '*') {
          const base = translateServer(locale, 'agents:schedule.describe.monthly', {
            day: dom,
            time,
          });
          return appendTimezone(base, tz, locale);
        }
      }
    }
    const base = translateServer(locale, 'agents:schedule.describe.cron', {
      expr: schedule.cronExpr,
    });
    return appendTimezone(base, tz, locale);
  }

  return formatIntervalLabel(schedule.intervalSec, locale);
}

// --- Client-safe 5-field Cron next-N preview using native Intl.DateTimeFormat ---

interface ParsedCronField {
  values: Set<number>;
  wildcard: boolean;
}

function parseCronFieldValues(raw: string, min: number, max: number, mapSevenToZero = false): ParsedCronField | null {
  const values = new Set<number>();
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const wildcard = trimmed === '*';

  for (const segment of trimmed.split(',')) {
    if (!segment) return null;
    const [rangePart, stepPart, extra] = segment.split('/');
    if (extra !== undefined || !rangePart) return null;
    const step = stepPart === undefined ? 1 : Number(stepPart);
    if (!Number.isInteger(step) || step < 1) return null;

    let start: number;
    let end: number;
    if (rangePart === '*') {
      start = min;
      end = max;
    } else if (rangePart.includes('-')) {
      const bounds = rangePart.split('-');
      if (bounds.length !== 2 || !/^\d+$/.test(bounds[0]!) || !/^\d+$/.test(bounds[1]!)) return null;
      start = Number(bounds[0]);
      end = Number(bounds[1]);
      if (start < min || end > max || start > end) return null;
    } else {
      if (!/^\d+$/.test(rangePart)) return null;
      start = Number(rangePart);
      end = stepPart === undefined ? start : max;
      if (start < min || start > max) return null;
    }

    for (let v = start; v <= end; v += step) {
      values.add(mapSevenToZero && v === 7 ? 0 : v);
    }
  }

  return values.size > 0 ? { values, wildcard } : null;
}

const WEEKDAY_NAME_TO_NUM: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

function getZonedParts(
  date: Date,
  fmt: Intl.DateTimeFormat,
): { month: number; day: number; hour: number; minute: number; weekday: number } {
  const parts = fmt.formatToParts(date);
  let month = 1;
  let day = 1;
  let hour = 0;
  let minute = 0;
  let weekday = 0;
  for (const p of parts) {
    if (p.type === 'month') month = Number(p.value);
    else if (p.type === 'day') day = Number(p.value);
    else if (p.type === 'hour') hour = Number(p.value) % 24;
    else if (p.type === 'minute') minute = Number(p.value);
    else if (p.type === 'weekday') weekday = WEEKDAY_NAME_TO_NUM[p.value] ?? 0;
  }
  return { month, day, hour, minute, weekday };
}

export function computeNextCronRuns(
  expr: string,
  timezone = 'Asia/Shanghai',
  count = 3,
  after = new Date(),
): Date[] {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) return [];
  const minutes = parseCronFieldValues(fields[0]!, 0, 59);
  const hours = parseCronFieldValues(fields[1]!, 0, 23);
  const doms = parseCronFieldValues(fields[2]!, 1, 31);
  const months = parseCronFieldValues(fields[3]!, 1, 12);
  const dows = parseCronFieldValues(fields[4]!, 0, 7, true);
  if (!minutes || !hours || !doms || !months || !dows) return [];

  let fmt: Intl.DateTimeFormat;
  try {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone || 'UTC',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      weekday: 'short',
      hourCycle: 'h23',
    });
  } catch {
    return [];
  }

  const results: Date[] = [];
  let cursorMs = Math.floor(after.getTime() / 60_000) * 60_000 + 60_000;
  const maxCursorMs = after.getTime() + 366 * 86_400_000;

  while (results.length < count && cursorMs <= maxCursorMs) {
    const candidate = new Date(cursorMs);
    const p = getZonedParts(candidate, fmt);

    if (!months.values.has(p.month)) {
      cursorMs += 86_400_000;
      continue;
    }

    const domMatch = doms.values.has(p.day);
    const dowMatch = dows.values.has(p.weekday);
    const dayMatches =
      !doms.wildcard && !dows.wildcard
        ? domMatch || dowMatch
        : domMatch && dowMatch;

    if (!dayMatches) {
      cursorMs += 60 * 60_000;
      continue;
    }
    if (!hours.values.has(p.hour)) {
      cursorMs += 60 * 60_000 - p.minute * 60_000;
      continue;
    }
    if (!minutes.values.has(p.minute)) {
      cursorMs += 60_000;
      continue;
    }

    results.push(candidate);
    cursorMs += 60_000;
  }

  return results;
}
