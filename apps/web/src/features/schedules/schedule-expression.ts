/**
 * Adapted from references/buzz-app/src/bundled/workflows/{workflowSchedule,cronExpression,workflowDuration}.ts.
 * Maps between human-friendly schedule form state and BubAI's AgentSchedule fields (interval / cron / once).
 */
import {
  SCHEDULE_WEEKDAYS,
  computeNextCronRuns,
  describeSchedule,
  formatIntervalLabel,
  formatNextRunLabel,
  formatRunDuration,
  formatScheduleDateTime,
  getScheduleStatus,
  type AgentSchedule,
  type AgentScheduleKind,
} from '@buzz-botmux/chat-client';

export {
  computeNextCronRuns,
  describeSchedule,
  formatIntervalLabel,
  formatNextRunLabel,
  formatRunDuration,
  formatScheduleDateTime,
  getScheduleStatus,
};

export function formatCompactNextRun(
  iso: string | null | undefined,
  timezone?: string | null,
  now = new Date(),
): string | null {
  if (!iso) return null;
  const target = new Date(iso);
  if (Number.isNaN(target.getTime())) return null;

  const tz = timezone || undefined;
  const dayKey = (d: Date) =>
    new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(d);

  const timeParts = new Intl.DateTimeFormat('zh-CN', {
    timeZone: tz,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(target);
  const hour = timeParts.find((p) => p.type === 'hour')?.value ?? '00';
  const minute = timeParts.find((p) => p.type === 'minute')?.value ?? '00';
  const timeLabel = minute === '00' ? `${Number(hour)}时` : `${hour}:${minute}`;

  const todayKey = dayKey(now);
  const tomorrowKey = dayKey(new Date(now.getTime() + 86_400_000));
  const targetKey = dayKey(target);

  if (targetKey === todayKey) return `今天 ${timeLabel}`;
  if (targetKey === tomorrowKey) return `明天 ${timeLabel}`;

  const mdParts = new Intl.DateTimeFormat('zh-CN', {
    timeZone: tz,
    month: 'numeric',
    day: 'numeric',
  }).formatToParts(target);
  const month = mdParts.find((p) => p.type === 'month')?.value ?? '';
  const day = mdParts.find((p) => p.type === 'day')?.value ?? '';
  return `${month}月${day}日`;
}

export function formatCompactCadence(schedule: AgentSchedule): string {
  const full = describeSchedule(schedule);
  return full.replace(/\s*\([^)]+\)\s*$/, '').trim();
}

export const SCHEDULE_FREQUENCIES = [
  'every_15_minutes',
  'every_30_minutes',
  'hourly',
  'daily',
  'weekly',
  'monthly',
  'once',
  'custom_interval',
  'custom_cron',
] as const;

export type ScheduleFrequency = (typeof SCHEDULE_FREQUENCIES)[number];

export const SCHEDULE_FREQUENCY_LABELS: Record<ScheduleFrequency, string> = {
  every_15_minutes: '每 15 分钟',
  every_30_minutes: '每 30 分钟',
  hourly: '每小时',
  daily: '每天',
  weekly: '每周',
  monthly: '每月',
  once: '一次性提醒',
  custom_interval: '自定义间隔',
  custom_cron: '自定义 Cron',
};

export const WEEKDAYS = SCHEDULE_WEEKDAYS;

export type CronFields = [string, string, string, string, string];

export const CRON_FIELD_DEFINITIONS: ReadonlyArray<{
  label: string;
  short: string;
  min: number;
  max: number;
  placeholder: string;
}> = [
  { label: '分钟', short: '分', min: 0, max: 59, placeholder: '0' },
  { label: '小时', short: '时', min: 0, max: 23, placeholder: '9' },
  { label: '日期', short: '日', min: 1, max: 31, placeholder: '*' },
  { label: '月份', short: '月', min: 1, max: 12, placeholder: '*' },
  { label: '星期', short: '周', min: 0, max: 7, placeholder: '*' },
];

export interface ScheduleFormState {
  frequency: ScheduleFrequency;
  time: string; // HH:MM
  weekdays: string[]; // '0'..'6' (0 = Sunday)
  monthDay: string; // '1'..'31'
  customInterval: string; // e.g. '10m', '2h', '60s'
  customCron: string; // standard 5-field cron
  runAt: string; // YYYY-MM-DDTHH:mm (for frequency === 'once')
  expiresAt: string; // optional YYYY-MM-DDTHH:mm
  threadId: string; // optional target thread id
  timezone: string;
}

export const MINIMUM_INTERVAL_SECONDS = 60;

export function toDateTimeLocalValue(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function fromDateTimeLocalValue(local: string): string | null {
  const trimmed = local.trim();
  if (!trimmed) return null;
  const d = new Date(trimmed);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString();
}

export function defaultOnceRunAtValue(now = new Date()): string {
  return toDateTimeLocalValue(new Date(now.getTime() + 60 * 60 * 1000).toISOString());
}

export function parseDurationSeconds(raw: string): number | null {
  const trimmed = raw.trim().toLowerCase();
  const match = trimmed.match(/^(\d+)\s*(s|sec|secs|m|min|mins|h|hr|hrs|d|day|days)?$/);
  if (!match) return null;
  const value = Number(match[1]);
  const unit = match[2] || 's';
  if (!Number.isFinite(value) || value <= 0) return null;
  if (unit.startsWith('m')) return value * 60;
  if (unit.startsWith('h')) return value * 3600;
  if (unit.startsWith('d')) return value * 86400;
  return value;
}

export function normalizeCronExpression(expr: string): string {
  return expr.trim().replace(/\s+/g, ' ');
}

export function cronFieldsFromExpression(expr: string): CronFields {
  const parts = expr.trim().split(/\s+/).filter(Boolean);
  return [
    parts[0] ?? '*',
    parts[1] ?? '*',
    parts[2] ?? '*',
    parts[3] ?? '*',
    parts[4] ?? '*',
  ];
}

export function cronExpressionFromFields(fields: CronFields): string {
  return fields.map((f) => f.trim()).join(' ');
}

export function cronFieldsFromPaste(
  raw: string,
): { ok: true; fields: CronFields } | { ok: false; error: string } {
  const parts = raw.trim().split(/\s+/).filter(Boolean);
  if (parts.length !== 5) {
    return { ok: false, error: `粘贴的 Cron 需要 5 段（当前 ${parts.length} 段），例如 0 9 * * 1-5` };
  }
  return { ok: true, fields: parts as CronFields };
}

export function validateCronSingleField(raw: string, index: number): string | null {
  const def = CRON_FIELD_DEFINITIONS[index];
  if (!def) return '未知字段';
  const trimmed = raw.trim();
  if (!trimmed) return `${def.label}不能为空`;
  for (const part of trimmed.split(',')) {
    if (!part) return `${def.label}字段格式无效`;
    const [rangePart, stepPart, extra] = part.split('/');
    if (extra !== undefined) return `${def.label}字段步长无效`;
    if (stepPart !== undefined && (!/^\d+$/.test(stepPart) || Number(stepPart) < 1)) {
      return `${def.label}字段步长必须为正整数`;
    }
    if (rangePart === '*') continue;
    const bounds = rangePart!.split('-');
    if (bounds.length > 2) return `${def.label}字段范围无效`;
    for (const b of bounds) {
      if (!/^\d+$/.test(b)) return `${def.label}字段值 "${b}" 无效`;
      const n = Number(b);
      if (n < def.min || n > def.max) return `${def.label}字段 ${n} 超出 [${def.min}-${def.max}]`;
    }
    if (bounds.length === 2 && Number(bounds[0]) > Number(bounds[1])) {
      return `${def.label}字段起始值不能大于结束值`;
    }
  }
  return null;
}

export function validateCronFields(fields: CronFields): Array<string | null> {
  return fields.map((field, index) => validateCronSingleField(field, index));
}

export function validateCronFiveField(expr: string): string | null {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) return 'Cron 必须是 5 段（分 时 日 月 周），例如 0 9 * * 1-5';
  const errors = validateCronFields(fields as CronFields);
  return errors.find(Boolean) ?? null;
}

export function defaultScheduleForm(timezone = 'Asia/Shanghai'): ScheduleFormState {
  return {
    frequency: 'daily',
    time: '09:00',
    weekdays: ['1', '2', '3', '4', '5'],
    monthDay: '1',
    customInterval: '10m',
    customCron: '0 9 * * 1-5',
    runAt: defaultOnceRunAtValue(),
    expiresAt: '',
    threadId: '',
    timezone,
  };
}

export function formFromSchedule(
  schedule: Pick<
    AgentSchedule,
    'scheduleKind' | 'intervalSec' | 'cronExpr' | 'timezone' | 'runAt' | 'nextRunAt' | 'expiresAt' | 'threadId'
  >,
): ScheduleFormState {
  const base: ScheduleFormState = {
    ...defaultScheduleForm(schedule.timezone || 'Asia/Shanghai'),
    expiresAt: toDateTimeLocalValue(schedule.expiresAt),
    threadId: schedule.threadId || '',
  };

  if (schedule.scheduleKind === 'once') {
    const targetIso = schedule.runAt || schedule.nextRunAt;
    return {
      ...base,
      frequency: 'once',
      runAt: toDateTimeLocalValue(targetIso) || base.runAt,
    };
  }

  if (schedule.scheduleKind === 'cron' && schedule.cronExpr) {
    const parts = schedule.cronExpr.trim().split(/\s+/);
    if (parts.length === 5) {
      const [min, hour, dom, month, dow] = parts as [string, string, string, string, string];
      if (/^\d+$/.test(min) && /^\d+$/.test(hour) && month === '*') {
        const hh = hour.padStart(2, '0');
        const mm = min.padStart(2, '0');
        if (dom === '*' && dow === '*') {
          return { ...base, frequency: 'daily', time: `${hh}:${mm}`, customCron: schedule.cronExpr };
        }
        if (dom === '*' && /^[0-7,]+$/.test(dow)) {
          const days = [...new Set(dow.split(',').map((d) => (d === '7' ? '0' : d)))];
          return { ...base, frequency: 'weekly', time: `${hh}:${mm}`, weekdays: days, customCron: schedule.cronExpr };
        }
        if (/^\d+$/.test(dom) && dow === '*') {
          return { ...base, frequency: 'monthly', time: `${hh}:${mm}`, monthDay: dom, customCron: schedule.cronExpr };
        }
      }
    }
    return { ...base, frequency: 'custom_cron', customCron: schedule.cronExpr };
  }

  if (schedule.intervalSec === 900) return { ...base, frequency: 'every_15_minutes' };
  if (schedule.intervalSec === 1800) return { ...base, frequency: 'every_30_minutes' };
  if (schedule.intervalSec === 3600) return { ...base, frequency: 'hourly' };
  const customInterval =
    schedule.intervalSec > 0 && schedule.intervalSec % 3600 === 0
      ? `${schedule.intervalSec / 3600}h`
      : schedule.intervalSec > 0 && schedule.intervalSec % 60 === 0
        ? `${schedule.intervalSec / 60}m`
        : `${schedule.intervalSec}s`;
  return { ...base, frequency: 'custom_interval', customInterval };
}

export interface ResolvedSchedulePayload {
  ok: true;
  scheduleKind: AgentScheduleKind;
  intervalSec?: number;
  cronExpr?: string | null;
  runAt?: string | null;
  expiresAt?: string | null;
  threadId?: string | null;
  timezone: string;
}

export function schedulePayloadFromForm(
  form: ScheduleFormState,
): ResolvedSchedulePayload | { ok: false; error: string } {
  const tz = form.timezone.trim() || 'Asia/Shanghai';
  const threadId = form.threadId.trim() || null;

  let expiresAt: string | null = null;
  if (form.expiresAt.trim()) {
    const parsedExp = fromDateTimeLocalValue(form.expiresAt);
    if (!parsedExp) return { ok: false, error: '到期时间格式无效' };
    expiresAt = parsedExp;
  }

  if (form.frequency === 'once') {
    const runAtIso = fromDateTimeLocalValue(form.runAt);
    if (!runAtIso) return { ok: false, error: '请选择有效的一次性执行时间' };
    return {
      ok: true,
      scheduleKind: 'once',
      cronExpr: null,
      runAt: runAtIso,
      expiresAt,
      threadId,
      timezone: tz,
    };
  }

  if (form.frequency === 'every_15_minutes') {
    return { ok: true, scheduleKind: 'interval', intervalSec: 900, cronExpr: null, runAt: null, expiresAt, threadId, timezone: tz };
  }
  if (form.frequency === 'every_30_minutes') {
    return { ok: true, scheduleKind: 'interval', intervalSec: 1800, cronExpr: null, runAt: null, expiresAt, threadId, timezone: tz };
  }
  if (form.frequency === 'hourly') {
    return { ok: true, scheduleKind: 'interval', intervalSec: 3600, cronExpr: null, runAt: null, expiresAt, threadId, timezone: tz };
  }
  if (form.frequency === 'custom_interval') {
    const sec = parseDurationSeconds(form.customInterval);
    if (!sec || sec < MINIMUM_INTERVAL_SECONDS) {
      return { ok: false, error: `间隔至少为 ${MINIMUM_INTERVAL_SECONDS} 秒（例如 1m、10m、2h）` };
    }
    return { ok: true, scheduleKind: 'interval', intervalSec: sec, cronExpr: null, runAt: null, expiresAt, threadId, timezone: tz };
  }
  if (form.frequency === 'custom_cron') {
    const err = validateCronFiveField(form.customCron);
    if (err) return { ok: false, error: err };
    return { ok: true, scheduleKind: 'cron', cronExpr: normalizeCronExpression(form.customCron), runAt: null, expiresAt, threadId, timezone: tz };
  }

  const timeMatch = form.time.trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!timeMatch) return { ok: false, error: '请输入有效时间（HH:MM）' };
  const hour = Number(timeMatch[1]);
  const minute = Number(timeMatch[2]);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    return { ok: false, error: '时间超出 00:00 - 23:59 范围' };
  }

  if (form.frequency === 'daily') {
    return { ok: true, scheduleKind: 'cron', cronExpr: `${minute} ${hour} * * *`, runAt: null, expiresAt, threadId, timezone: tz };
  }
  if (form.frequency === 'weekly') {
    if (!form.weekdays.length) return { ok: false, error: '请至少选择一个星期' };
    return { ok: true, scheduleKind: 'cron', cronExpr: `${minute} ${hour} * * ${form.weekdays.join(',')}`, runAt: null, expiresAt, threadId, timezone: tz };
  }
  const day = Number(form.monthDay);
  if (!Number.isInteger(day) || day < 1 || day > 31) {
    return { ok: false, error: '请选择 1-31 日' };
  }
  return { ok: true, scheduleKind: 'cron', cronExpr: `${minute} ${hour} ${day} * *`, runAt: null, expiresAt, threadId, timezone: tz };
}
