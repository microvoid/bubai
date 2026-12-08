/**
 * Adapted from references/buzz-app/src/bundled/workflows/{workflowSchedule,cronExpression,workflowDuration}.ts.
 * Maps between human-friendly schedule form state and BubAI's AgentSchedule fields (interval / cron / once).
 */
import {
  SCHEDULE_WEEKDAYS,
  computeNextCronRuns,
  describeSchedule as describeScheduleBase,
  formatIntervalLabel as formatIntervalLabelBase,
  formatNextRunLabel as formatNextRunLabelBase,
  formatRunDuration,
  formatScheduleDateTime as formatScheduleDateTimeBase,
  getScheduleStatus as getScheduleStatusBase,
  getScheduleWeekdays as getScheduleWeekdaysBase,
  type AgentSchedule,
  type AgentScheduleKind,
  type ScheduleStatusInfo,
  type ScheduleWeekdayItem,
} from '@bubai/chat-client';
import { getActiveLocale, translate } from '../../shared/i18n';

export { computeNextCronRuns, formatRunDuration };

export function describeSchedule(
  schedule: Pick<AgentSchedule, 'scheduleKind' | 'intervalSec' | 'cronExpr' | 'timezone' | 'runAt' | 'nextRunAt'>,
  locale?: string,
): string {
  return describeScheduleBase(schedule, locale ?? getActiveLocale());
}

export function formatIntervalLabel(seconds: number, locale?: string): string {
  return formatIntervalLabelBase(seconds, locale ?? getActiveLocale());
}

export function formatNextRunLabel(
  iso: string | null,
  timezone?: string | null,
  locale?: string,
): string {
  return formatNextRunLabelBase(iso, timezone, locale ?? getActiveLocale());
}

export function formatScheduleDateTime(
  iso: string | null | undefined,
  timezone?: string | null,
  locale?: string,
): string {
  return formatScheduleDateTimeBase(iso, timezone, locale ?? getActiveLocale());
}

export function getScheduleStatus(
  schedule: Pick<
    AgentSchedule,
    'enabled' | 'consecutiveFailures' | 'maxRuns' | 'runCount' | 'expiresAt' | 'lastRunStatus' | 'scheduleKind'
  >,
  nowMs = Date.now(),
  locale?: string,
): ScheduleStatusInfo {
  return getScheduleStatusBase(schedule, nowMs, locale ?? getActiveLocale());
}

export function getScheduleWeekdays(locale?: string): ScheduleWeekdayItem[] {
  return getScheduleWeekdaysBase(locale ?? getActiveLocale());
}

export function formatCompactNextRun(
  iso: string | null | undefined,
  timezone?: string | null,
  now = new Date(),
  locale?: string,
): string | null {
  if (!iso) return null;
  const target = new Date(iso);
  if (Number.isNaN(target.getTime())) return null;

  const activeLocale = locale ?? getActiveLocale();
  const tz = timezone || undefined;
  const dayKey = (d: Date) =>
    new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(d);

  const timeLabel = new Intl.DateTimeFormat(activeLocale, {
    timeZone: tz,
    hour: '2-digit',
    minute: '2-digit',
  }).format(target);

  const todayKey = dayKey(now);
  const tomorrowKey = dayKey(new Date(now.getTime() + 86_400_000));
  const targetKey = dayKey(target);

  if (targetKey === todayKey) {
    return translate('agents:schedule.compactToday', 'Today {time}', { time: timeLabel });
  }
  if (targetKey === tomorrowKey) {
    return translate('agents:schedule.compactTomorrow', 'Tomorrow {time}', { time: timeLabel });
  }

  return new Intl.DateTimeFormat(activeLocale, {
    timeZone: tz,
    month: 'short',
    day: 'numeric',
  }).format(target);
}

export function formatCompactCadence(schedule: AgentSchedule, locale?: string): string {
  const full = describeSchedule(schedule, locale);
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

export function getScheduleFrequencyLabel(freq: ScheduleFrequency): string {
  switch (freq) {
    case 'every_15_minutes':
      return translate('agents:schedule.frequency.every15Minutes', 'Every 15 minutes');
    case 'every_30_minutes':
      return translate('agents:schedule.frequency.every30Minutes', 'Every 30 minutes');
    case 'hourly':
      return translate('agents:schedule.frequency.hourly', 'Hourly');
    case 'daily':
      return translate('agents:schedule.frequency.daily', 'Daily');
    case 'weekly':
      return translate('agents:schedule.frequency.weekly', 'Weekly');
    case 'monthly':
      return translate('agents:schedule.frequency.monthly', 'Monthly');
    case 'once':
      return translate('agents:schedule.frequency.once', 'One-time reminder');
    case 'custom_interval':
      return translate('agents:schedule.frequency.customInterval', 'Custom interval');
    case 'custom_cron':
      return translate('agents:schedule.frequency.customCron', 'Custom Cron');
  }
}

export const SCHEDULE_FREQUENCY_LABELS: Record<ScheduleFrequency, string> = {
  every_15_minutes: 'Every 15 minutes',
  every_30_minutes: 'Every 30 minutes',
  hourly: 'Hourly',
  daily: 'Daily',
  weekly: 'Weekly',
  monthly: 'Monthly',
  once: 'One-time reminder',
  custom_interval: 'Custom interval',
  custom_cron: 'Custom Cron',
};

export const WEEKDAYS = SCHEDULE_WEEKDAYS;

export type CronFields = [string, string, string, string, string];

export interface CronFieldDefinition {
  label: string;
  short: string;
  min: number;
  max: number;
  placeholder: string;
}

export function getCronFieldDefinitions(): ReadonlyArray<CronFieldDefinition> {
  return [
    {
      label: translate('agents:schedule.cron.minute', 'Minute'),
      short: translate('agents:schedule.cron.minuteShort', 'Min'),
      min: 0,
      max: 59,
      placeholder: '0',
    },
    {
      label: translate('agents:schedule.cron.hour', 'Hour'),
      short: translate('agents:schedule.cron.hourShort', 'Hr'),
      min: 0,
      max: 23,
      placeholder: '9',
    },
    {
      label: translate('agents:schedule.cron.dayOfMonth', 'Day of month'),
      short: translate('agents:schedule.cron.dayOfMonthShort', 'Day'),
      min: 1,
      max: 31,
      placeholder: '*',
    },
    {
      label: translate('agents:schedule.cron.month', 'Month'),
      short: translate('agents:schedule.cron.monthShort', 'Mon'),
      min: 1,
      max: 12,
      placeholder: '*',
    },
    {
      label: translate('agents:schedule.cron.dayOfWeek', 'Day of week'),
      short: translate('agents:schedule.cron.dayOfWeekShort', 'Wk'),
      min: 0,
      max: 7,
      placeholder: '*',
    },
  ];
}

export const CRON_FIELD_DEFINITIONS: ReadonlyArray<CronFieldDefinition> = [
  { label: 'Minute', short: 'Min', min: 0, max: 59, placeholder: '0' },
  { label: 'Hour', short: 'Hr', min: 0, max: 23, placeholder: '9' },
  { label: 'Day of month', short: 'Day', min: 1, max: 31, placeholder: '*' },
  { label: 'Month', short: 'Mon', min: 1, max: 12, placeholder: '*' },
  { label: 'Day of week', short: 'Wk', min: 0, max: 7, placeholder: '*' },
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
    return {
      ok: false,
      error: translate(
        'agents:schedule.validation.cronPasteLength',
        'Pasted Cron must have 5 fields (got {count}), e.g. 0 9 * * 1-5',
        { count: parts.length },
      ),
    };
  }
  return { ok: true, fields: parts as CronFields };
}

export function validateCronSingleField(raw: string, index: number): string | null {
  const def = getCronFieldDefinitions()[index];
  if (!def) {
    return translate('agents:schedule.validation.unknownField', 'Unknown field');
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return translate('agents:schedule.validation.fieldRequired', '{label} is required', {
      label: def.label,
    });
  }
  for (const part of trimmed.split(',')) {
    if (!part) {
      return translate('agents:schedule.validation.fieldInvalid', '{label} format is invalid', {
        label: def.label,
      });
    }
    const [rangePart, stepPart, extra] = part.split('/');
    if (extra !== undefined) {
      return translate('agents:schedule.validation.stepInvalid', '{label} step is invalid', {
        label: def.label,
      });
    }
    if (stepPart !== undefined && (!/^\d+$/.test(stepPart) || Number(stepPart) < 1)) {
      return translate(
        'agents:schedule.validation.stepPositive',
        '{label} step must be a positive integer',
        { label: def.label },
      );
    }
    if (rangePart === '*') continue;
    const bounds = rangePart!.split('-');
    if (bounds.length > 2) {
      return translate('agents:schedule.validation.rangeInvalid', '{label} range is invalid', {
        label: def.label,
      });
    }
    for (const b of bounds) {
      if (!/^\d+$/.test(b)) {
        return translate(
          'agents:schedule.validation.valueInvalid',
          '{label} value "{value}" is invalid',
          { label: def.label, value: b },
        );
      }
      const n = Number(b);
      if (n < def.min || n > def.max) {
        return translate(
          'agents:schedule.validation.valueOutOfRange',
          '{label} value {value} is outside [{min}-{max}]',
          { label: def.label, value: n, min: def.min, max: def.max },
        );
      }
    }
    if (bounds.length === 2 && Number(bounds[0]) > Number(bounds[1])) {
      return translate(
        'agents:schedule.validation.rangeOrder',
        '{label} start value cannot exceed end value',
        { label: def.label },
      );
    }
  }
  return null;
}

export function validateCronFields(fields: CronFields): Array<string | null> {
  return fields.map((field, index) => validateCronSingleField(field, index));
}

export function validateCronFiveField(expr: string): string | null {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) {
    return translate(
      'agents:schedule.validation.cronFiveFields',
      'Cron must have 5 fields (min hr day month weekday), e.g. 0 9 * * 1-5',
    );
  }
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
    if (!parsedExp) {
      return {
        ok: false,
        error: translate('agents:schedule.validation.invalidExpiry', 'Invalid expiration time format'),
      };
    }
    expiresAt = parsedExp;
  }

  if (form.frequency === 'once') {
    const runAtIso = fromDateTimeLocalValue(form.runAt);
    if (!runAtIso) {
      return {
        ok: false,
        error: translate('agents:schedule.validation.invalidOnceTime', 'Please choose a valid one-time run date and time'),
      };
    }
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
      return {
        ok: false,
        error: translate(
          'agents:schedule.validation.minInterval',
          'Interval must be at least {seconds} seconds (e.g. 1m, 10m, 2h)',
          { seconds: MINIMUM_INTERVAL_SECONDS },
        ),
      };
    }
    return { ok: true, scheduleKind: 'interval', intervalSec: sec, cronExpr: null, runAt: null, expiresAt, threadId, timezone: tz };
  }
  if (form.frequency === 'custom_cron') {
    const err = validateCronFiveField(form.customCron);
    if (err) return { ok: false, error: err };
    return { ok: true, scheduleKind: 'cron', cronExpr: normalizeCronExpression(form.customCron), runAt: null, expiresAt, threadId, timezone: tz };
  }

  const timeMatch = form.time.trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!timeMatch) {
    return {
      ok: false,
      error: translate('agents:schedule.validation.invalidTime', 'Please enter a valid time (HH:MM)'),
    };
  }
  const hour = Number(timeMatch[1]);
  const minute = Number(timeMatch[2]);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    return {
      ok: false,
      error: translate('agents:schedule.validation.timeRange', 'Time must be between 00:00 and 23:59'),
    };
  }

  if (form.frequency === 'daily') {
    return { ok: true, scheduleKind: 'cron', cronExpr: `${minute} ${hour} * * *`, runAt: null, expiresAt, threadId, timezone: tz };
  }
  if (form.frequency === 'weekly') {
    if (!form.weekdays.length) {
      return {
        ok: false,
        error: translate('agents:schedule.validation.selectWeekday', 'Please select at least one day of the week'),
      };
    }
    return { ok: true, scheduleKind: 'cron', cronExpr: `${minute} ${hour} * * ${form.weekdays.join(',')}`, runAt: null, expiresAt, threadId, timezone: tz };
  }
  const day = Number(form.monthDay);
  if (!Number.isInteger(day) || day < 1 || day > 31) {
    return {
      ok: false,
      error: translate('agents:schedule.validation.selectMonthDay', 'Please select a day between 1 and 31'),
    };
  }
  return { ok: true, scheduleKind: 'cron', cronExpr: `${minute} ${hour} ${day} * *`, runAt: null, expiresAt, threadId, timezone: tz };
}
