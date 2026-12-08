import { resolveLocale } from './locales.js';

function toValidDate(value: Date | number | string): Date | null {
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function formatDateTime(
  locale: string | null | undefined,
  value: Date | number | string,
  options?: Intl.DateTimeFormatOptions,
): string {
  const date = toValidDate(value);
  if (!date) return '';
  const resolved = resolveLocale(locale);
  const effectiveOptions: Intl.DateTimeFormatOptions = options ?? {
    dateStyle: 'medium',
    timeStyle: 'short',
  };
  return new Intl.DateTimeFormat(resolved, effectiveOptions).format(date);
}

export function formatTime(
  locale: string | null | undefined,
  value: Date | number | string,
  options?: Intl.DateTimeFormatOptions,
): string {
  const date = toValidDate(value);
  if (!date) return '';
  const resolved = resolveLocale(locale);
  const effectiveOptions: Intl.DateTimeFormatOptions = options ?? {
    hour: '2-digit',
    minute: '2-digit',
  };
  return new Intl.DateTimeFormat(resolved, effectiveOptions).format(date);
}

export interface FormatRelativeTimeOptions {
  readonly now?: Date | number;
  readonly unit?: Intl.RelativeTimeFormatUnit;
  readonly numeric?: Intl.RelativeTimeFormatNumeric;
  readonly style?: Intl.RelativeTimeFormatStyle;
}

const MINUTE_SEC = 60;
const HOUR_SEC = 3600;
const DAY_SEC = 86400;
const WEEK_SEC = 7 * DAY_SEC;
const MONTH_SEC = 30 * DAY_SEC;
const YEAR_SEC = 365 * DAY_SEC;

export function formatRelativeTime(
  locale: string | null | undefined,
  value: Date | number | string,
  options?: FormatRelativeTimeOptions,
): string {
  const resolved = resolveLocale(locale);
  const rtf = new Intl.RelativeTimeFormat(resolved, {
    numeric: options?.numeric ?? 'auto',
    style: options?.style ?? 'long',
  });

  if (options?.unit && typeof value === 'number') {
    return rtf.format(value, options.unit);
  }

  const date = toValidDate(value);
  if (!date) return '';

  const nowMs =
    options?.now instanceof Date
      ? options.now.getTime()
      : typeof options?.now === 'number'
        ? options.now
        : Date.now();

  const diffSeconds = Math.round((date.getTime() - nowMs) / 1000);
  const absSeconds = Math.abs(diffSeconds);

  if (absSeconds < MINUTE_SEC) {
    return rtf.format(diffSeconds, 'second');
  }
  if (absSeconds < HOUR_SEC) {
    return rtf.format(Math.round(diffSeconds / MINUTE_SEC), 'minute');
  }
  if (absSeconds < DAY_SEC) {
    return rtf.format(Math.round(diffSeconds / HOUR_SEC), 'hour');
  }
  if (absSeconds < WEEK_SEC) {
    return rtf.format(Math.round(diffSeconds / DAY_SEC), 'day');
  }
  if (absSeconds < MONTH_SEC) {
    return rtf.format(Math.round(diffSeconds / WEEK_SEC), 'week');
  }
  if (absSeconds < YEAR_SEC) {
    return rtf.format(Math.round(diffSeconds / MONTH_SEC), 'month');
  }
  return rtf.format(Math.round(diffSeconds / YEAR_SEC), 'year');
}

export function formatNumber(
  locale: string | null | undefined,
  value: number,
  options?: Intl.NumberFormatOptions,
): string {
  const resolved = resolveLocale(locale);
  return new Intl.NumberFormat(resolved, options).format(value);
}
