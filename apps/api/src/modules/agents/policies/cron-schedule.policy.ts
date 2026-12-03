import { Injectable } from '@nestjs/common';

/**
 * Lightweight, zero-dependency 5-field Cron parser & next-run calculator with IANA timezone support.
 * Fields: minute (0-59), hour (0-23), day-of-month (1-31), month (1-12), day-of-week (0-7, 0 & 7 = Sun).
 */

export interface ParsedCron {
  minutes: Set<number>;
  hours: Set<number>;
  daysOfMonth: Set<number>;
  months: Set<number>;
  daysOfWeek: Set<number>;
  domWildcard: boolean;
  dowWildcard: boolean;
}

const DOW_NAMES: Record<string, number> = {
  sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6,
};

const MONTH_NAMES: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};

const WEEKDAY_INDEX: Record<string, number> = {
  Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6,
};

function parseField(
  raw: string,
  min: number,
  max: number,
  names?: Record<string, number>,
  normalize?: (v: number) => number,
): Set<number> {
  const result = new Set<number>();
  const parts = raw.trim().toLowerCase().split(',');
  for (const part of parts) {
    if (!part) throw new Error(`Empty cron segment in "${raw}"`);
    const [rangePart, stepPart, extra] = part.split('/');
    if (extra !== undefined) throw new Error(`Invalid cron step in "${part}"`);
    const step = stepPart === undefined ? 1 : Number(stepPart);
    if (!Number.isInteger(step) || step < 1) throw new Error(`Invalid cron step "${stepPart}"`);

    const parseAtom = (token: string): number => {
      if (names && token in names) return names[token]!;
      if (!/^\d+$/.test(token)) throw new Error(`Invalid cron value "${token}"`);
      const num = Number(token);
      if (num < min || num > max) throw new Error(`Cron value ${num} out of range [${min}, ${max}]`);
      return num;
    };

    let start: number;
    let end: number;
    if (rangePart === '*') {
      start = min;
      end = max;
    } else if (rangePart!.includes('-')) {
      const [a, b, more] = rangePart!.split('-');
      if (more !== undefined || !a || !b) throw new Error(`Invalid cron range "${rangePart}"`);
      start = parseAtom(a);
      end = parseAtom(b);
      if (start > end) throw new Error(`Cron range start > end in "${rangePart}"`);
    } else {
      start = parseAtom(rangePart!);
      end = stepPart === undefined ? start : max;
    }
    for (let v = start; v <= end; v += step) {
      result.add(normalize ? normalize(v) : v);
    }
  }
  if (!result.size) throw new Error(`Empty cron field "${raw}"`);
  return result;
}

function zonedParts(date: Date, fmt: Intl.DateTimeFormat) {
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
    else if (p.type === 'weekday') weekday = WEEKDAY_INDEX[p.value] ?? 0;
  }
  return { month, day, hour, minute, weekday };
}

@Injectable()
export class CronSchedulePolicy {
  static parseCronExpression(expr: string): ParsedCron {
    const fields = expr.trim().split(/\s+/);
    if (fields.length !== 5) {
      throw new Error('Cron expression must have exactly 5 fields (minute hour day month weekday)');
    }
    const [minF, hourF, domF, monthF, dowF] = fields as [string, string, string, string, string];
    return {
      minutes: parseField(minF, 0, 59),
      hours: parseField(hourF, 0, 23),
      daysOfMonth: parseField(domF, 1, 31),
      months: parseField(monthF, 1, 12, MONTH_NAMES),
      daysOfWeek: parseField(dowF, 0, 7, DOW_NAMES, (v) => (v === 7 ? 0 : v)),
      domWildcard: domF === '*',
      dowWildcard: dowF === '*',
    };
  }

  static assertValidTimeZone(tz: string): string {
    const trimmed = tz.trim() || 'Asia/Shanghai';
    if (trimmed === 'Etc/Unknown') {
      throw new Error(`Invalid IANA timezone: "${tz}"`);
    }
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: trimmed });
      return trimmed;
    } catch {
      throw new Error(`Invalid IANA timezone: "${tz}"`);
    }
  }

  static nextCronDate(expr: string, timezone = 'Asia/Shanghai', after = new Date()): Date {
    const cron = CronSchedulePolicy.parseCronExpression(expr);
    const tz = CronSchedulePolicy.assertValidTimeZone(timezone);
    const fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      weekday: 'short',
      hourCycle: 'h23',
    });

    let ms = Math.floor(after.getTime() / 60_000) * 60_000 + 60_000;
    const maxMs = ms + 366 * 24 * 60 * 60_000;

    while (ms <= maxMs) {
      const candidate = new Date(ms);
      const { month, day, hour, minute, weekday } = zonedParts(candidate, fmt);

      if (!cron.months.has(month)) {
        ms += (24 - hour) * 3_600_000 - minute * 60_000;
        continue;
      }

      const domMatch = cron.daysOfMonth.has(day);
      const dowMatch = cron.daysOfWeek.has(weekday);
      const dayMatches =
        cron.domWildcard && cron.dowWildcard
          ? true
          : cron.domWildcard
            ? dowMatch
            : cron.dowWildcard
              ? domMatch
              : domMatch || dowMatch;

      if (!dayMatches) {
        ms += (24 - hour) * 3_600_000 - minute * 60_000;
        continue;
      }

      if (!cron.hours.has(hour)) {
        ms += (60 - minute) * 60_000;
        continue;
      }

      if (cron.minutes.has(minute)) {
        return candidate;
      }

      ms += 60_000;
    }

    throw new Error(`No matching run time found within 366 days for cron "${expr}"`);
  }
}
