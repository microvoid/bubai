import type { AgentSchedule } from './types.js';

export type ScheduleStatusKind = 'failing' | 'expired' | 'done' | 'paused' | 'active';

export interface ScheduleStatusInfo {
  kind: ScheduleStatusKind;
  label: string;
}

export const SCHEDULE_WEEKDAYS = [
  { value: '1', short: '一', label: '周一' },
  { value: '2', short: '二', label: '周二' },
  { value: '3', short: '三', label: '周三' },
  { value: '4', short: '四', label: '周四' },
  { value: '5', short: '五', label: '周五' },
  { value: '6', short: '六', label: '周六' },
  { value: '0', short: '日', label: '周日' },
] as const;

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
): ScheduleStatusInfo {
  if (schedule.consecutiveFailures >= 3 && !schedule.enabled) {
    return { kind: 'failing', label: '连续失败已熔断' };
  }
  if (isScheduleExpired(schedule, nowMs)) {
    return { kind: 'expired', label: '已到期' };
  }
  if (
    !schedule.enabled &&
    ((schedule.maxRuns !== null && schedule.runCount >= schedule.maxRuns) ||
      (schedule.scheduleKind === 'once' && schedule.runCount >= 1))
  ) {
    return { kind: 'done', label: '已完成' };
  }
  if (!schedule.enabled) {
    return { kind: 'paused', label: '已暂停' };
  }
  return { kind: 'active', label: '运行中' };
}

export function formatIntervalLabel(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '自定义间隔';
  if (seconds % 86400 === 0) return `每 ${seconds / 86400} 天`;
  if (seconds % 3600 === 0) return `每 ${seconds / 3600} 小时`;
  if (seconds % 60 === 0) return `每 ${seconds / 60} 分钟`;
  return `每 ${seconds} 秒`;
}

export function formatScheduleDateTime(iso: string | null | undefined, timezone?: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  try {
    return d.toLocaleString('zh-CN', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      ...(timezone ? { timeZone: timezone } : {}),
    });
  } catch {
    return d.toLocaleString('zh-CN', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  }
}

export function formatNextRunLabel(iso: string | null, timezone?: string | null): string {
  if (!iso) return '无下次执行';
  const formatted = formatScheduleDateTime(iso, timezone);
  return formatted ? `下次 ${formatted}` : '无下次执行';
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

export function describeSchedule(
  schedule: Pick<AgentSchedule, 'scheduleKind' | 'intervalSec' | 'cronExpr' | 'timezone' | 'runAt' | 'nextRunAt'>,
): string {
  const tz = schedule.timezone?.trim() || '';
  const tzSuffix = tz ? ` (${tz})` : '';

  if (schedule.scheduleKind === 'once') {
    const targetIso = schedule.runAt || schedule.nextRunAt;
    const formatted = formatScheduleDateTime(targetIso, tz || undefined);
    return formatted ? `单次 ${formatted}${tzSuffix}` : '一次性任务';
  }

  if (schedule.scheduleKind === 'cron' && schedule.cronExpr) {
    const parts = schedule.cronExpr.trim().split(/\s+/);
    if (parts.length === 5) {
      const [min, hour, dom, month, dow] = parts as [string, string, string, string, string];
      if (/^\d+$/.test(min) && /^\d+$/.test(hour) && month === '*') {
        const hh = hour.padStart(2, '0');
        const mm = min.padStart(2, '0');
        if (dom === '*' && dow === '*') {
          return `每天 ${hh}:${mm}${tzSuffix}`;
        }
        if (dom === '*' && /^[0-7,]+$/.test(dow)) {
          const days = [...new Set(dow.split(',').map((d) => (d === '7' ? '0' : d)))];
          const labels = SCHEDULE_WEEKDAYS.filter((w) => days.includes(w.value)).map((w) => w.short);
          if (labels.length > 0) {
            return `每周${labels.join('、')} ${hh}:${mm}${tzSuffix}`;
          }
        }
        if (/^\d+$/.test(dom) && dow === '*') {
          return `每月 ${dom} 日 ${hh}:${mm}${tzSuffix}`;
        }
      }
    }
    return `Cron ${schedule.cronExpr}${tzSuffix}`;
  }

  return formatIntervalLabel(schedule.intervalSec);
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
