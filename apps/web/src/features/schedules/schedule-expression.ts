/**
 * Adapted from references/buzz-app/src/bundled/workflows/{workflowSchedule,cronExpression,workflowDuration}.ts.
 * Maps between human-friendly schedule form state and BubAI's AgentSchedule fields (interval / cron / once).
 */
import type { AgentSchedule, AgentScheduleKind } from '@buzz-botmux/chat-client';

export const SCHEDULE_FREQUENCIES = [
  'every_15_minutes',
  'every_30_minutes',
  'hourly',
  'daily',
  'weekly',
  'monthly',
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
  custom_interval: '自定义间隔',
  custom_cron: '自定义 Cron',
};

export const WEEKDAYS = [
  { value: '1', short: '一', label: '周一' },
  { value: '2', short: '二', label: '周二' },
  { value: '3', short: '三', label: '周三' },
  { value: '4', short: '四', label: '周四' },
  { value: '5', short: '五', label: '周五' },
  { value: '6', short: '六', label: '周六' },
  { value: '0', short: '日', label: '周日' },
] as const;

export interface ScheduleFormState {
  frequency: ScheduleFrequency;
  time: string; // HH:MM
  weekdays: string[]; // '0'..'6' (0 = Sunday)
  monthDay: string; // '1'..'31'
  customInterval: string; // e.g. '10m', '2h', '60s'
  customCron: string; // standard 5-field cron
  timezone: string;
}

export const MINIMUM_INTERVAL_SECONDS = 60;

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

export function formatIntervalLabel(seconds: number): string {
  if (seconds % 86400 === 0) return `每 ${seconds / 86400} 天`;
  if (seconds % 3600 === 0) return `每 ${seconds / 3600} 小时`;
  if (seconds % 60 === 0) return `每 ${seconds / 60} 分钟`;
  return `每 ${seconds} 秒`;
}

export function validateCronFiveField(expr: string): string | null {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) return 'Cron 必须是 5 段（分 时 日 月 周），例如 0 9 * * 1-5';
  const limits: Array<[number, number, string]> = [
    [0, 59, '分钟'],
    [0, 23, '小时'],
    [1, 31, '日期'],
    [1, 12, '月份'],
    [0, 7, '星期'],
  ];
  for (let i = 0; i < 5; i += 1) {
    const raw = fields[i]!;
    const [min, max, name] = limits[i]!;
    for (const part of raw.split(',')) {
      if (!part) return `${name}字段格式无效`;
      const [rangePart, stepPart, extra] = part.split('/');
      if (extra !== undefined) return `${name}字段步长无效`;
      if (stepPart !== undefined && (!/^\d+$/.test(stepPart) || Number(stepPart) < 1)) {
        return `${name}字段步长必须为正整数`;
      }
      if (rangePart === '*') continue;
      const bounds = rangePart!.split('-');
      if (bounds.length > 2) return `${name}字段范围无效`;
      for (const b of bounds) {
        if (!/^\d+$/.test(b)) return `${name}字段值 "${b}" 无效`;
        const n = Number(b);
        if (n < min || n > max) return `${name}字段 ${n} 超出 [${min}-${max}]`;
      }
      if (bounds.length === 2 && Number(bounds[0]) > Number(bounds[1])) {
        return `${name}字段起始值不能大于结束值`;
      }
    }
  }
  return null;
}

export function defaultScheduleForm(timezone = 'Asia/Shanghai'): ScheduleFormState {
  return {
    frequency: 'daily',
    time: '09:00',
    weekdays: ['1', '2', '3', '4', '5'],
    monthDay: '1',
    customInterval: '10m',
    customCron: '0 9 * * 1-5',
    timezone,
  };
}

export function formFromSchedule(schedule: Pick<AgentSchedule, 'scheduleKind' | 'intervalSec' | 'cronExpr' | 'timezone'>): ScheduleFormState {
  const base = defaultScheduleForm(schedule.timezone || 'Asia/Shanghai');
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
    schedule.intervalSec % 3600 === 0
      ? `${schedule.intervalSec / 3600}h`
      : schedule.intervalSec % 60 === 0
        ? `${schedule.intervalSec / 60}m`
        : `${schedule.intervalSec}s`;
  return { ...base, frequency: 'custom_interval', customInterval };
}

export function schedulePayloadFromForm(form: ScheduleFormState): {
  ok: true;
  scheduleKind: AgentScheduleKind;
  intervalSec?: number;
  cronExpr?: string | null;
  timezone: string;
} | {
  ok: false;
  error: string;
} {
  const tz = form.timezone.trim() || 'Asia/Shanghai';
  if (form.frequency === 'every_15_minutes') {
    return { ok: true, scheduleKind: 'interval', intervalSec: 900, cronExpr: null, timezone: tz };
  }
  if (form.frequency === 'every_30_minutes') {
    return { ok: true, scheduleKind: 'interval', intervalSec: 1800, cronExpr: null, timezone: tz };
  }
  if (form.frequency === 'hourly') {
    return { ok: true, scheduleKind: 'interval', intervalSec: 3600, cronExpr: null, timezone: tz };
  }
  if (form.frequency === 'custom_interval') {
    const sec = parseDurationSeconds(form.customInterval);
    if (!sec || sec < MINIMUM_INTERVAL_SECONDS) {
      return { ok: false, error: `间隔至少为 ${MINIMUM_INTERVAL_SECONDS} 秒（例如 1m、10m、2h）` };
    }
    return { ok: true, scheduleKind: 'interval', intervalSec: sec, cronExpr: null, timezone: tz };
  }
  if (form.frequency === 'custom_cron') {
    const err = validateCronFiveField(form.customCron);
    if (err) return { ok: false, error: err };
    return { ok: true, scheduleKind: 'cron', cronExpr: form.customCron.trim(), timezone: tz };
  }

  const timeMatch = form.time.trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!timeMatch) return { ok: false, error: '请输入有效时间（HH:MM）' };
  const hour = Number(timeMatch[1]);
  const minute = Number(timeMatch[2]);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    return { ok: false, error: '时间超出 00:00 - 23:59 范围' };
  }

  if (form.frequency === 'daily') {
    return { ok: true, scheduleKind: 'cron', cronExpr: `${minute} ${hour} * * *`, timezone: tz };
  }
  if (form.frequency === 'weekly') {
    if (!form.weekdays.length) return { ok: false, error: '请至少选择一个星期' };
    return { ok: true, scheduleKind: 'cron', cronExpr: `${minute} ${hour} * * ${form.weekdays.join(',')}`, timezone: tz };
  }
  const day = Number(form.monthDay);
  if (!Number.isInteger(day) || day < 1 || day > 31) {
    return { ok: false, error: '请选择 1-31 日' };
  }
  return { ok: true, scheduleKind: 'cron', cronExpr: `${minute} ${hour} ${day} * *`, timezone: tz };
}

export function describeSchedule(schedule: Pick<AgentSchedule, 'scheduleKind' | 'intervalSec' | 'cronExpr' | 'timezone'>): string {
  if (schedule.scheduleKind === 'once') return '一次性任务';
  if (schedule.scheduleKind === 'cron' && schedule.cronExpr) {
    const form = formFromSchedule(schedule);
    if (form.frequency === 'daily') return `每天 ${form.time}`;
    if (form.frequency === 'weekly') {
      const labels = WEEKDAYS.filter((w) => form.weekdays.includes(w.value)).map((w) => w.short);
      return `每周${labels.join('、')} ${form.time}`;
    }
    if (form.frequency === 'monthly') return `每月 ${form.monthDay} 日 ${form.time}`;
    return `Cron: ${schedule.cronExpr}`;
  }
  return formatIntervalLabel(schedule.intervalSec);
}
