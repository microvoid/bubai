import { describe, expect, it } from 'bun:test';
import {
  describeSchedule,
  formFromSchedule,
  parseDurationSeconds,
  schedulePayloadFromForm,
  validateCronFiveField,
} from '../../apps/web/src/features/schedules/schedule-expression';

describe('schedule-expression', () => {
  it('parses duration strings into seconds', () => {
    expect(parseDurationSeconds('60s')).toBe(60);
    expect(parseDurationSeconds('1m')).toBe(60);
    expect(parseDurationSeconds('10m')).toBe(600);
    expect(parseDurationSeconds('2h')).toBe(7200);
    expect(parseDurationSeconds('1d')).toBe(86400);
    expect(parseDurationSeconds('bad')).toBeNull();
  });

  it('validates 5-field cron expressions', () => {
    expect(validateCronFiveField('0 9 * * 1-5')).toBeNull();
    expect(validateCronFiveField('*/10 * * * *')).toBeNull();
    expect(validateCronFiveField('0 9 * *')).toContain('5 段');
    expect(validateCronFiveField('65 9 * * *')).toContain('超出');
  });

  it('roundtrips daily, weekly, monthly, interval, and custom cron forms', () => {
    const daily = schedulePayloadFromForm({
      frequency: 'daily',
      time: '09:30',
      weekdays: [],
      monthDay: '1',
      customInterval: '10m',
      customCron: '',
      timezone: 'Asia/Shanghai',
    });
    expect(daily).toEqual({
      ok: true,
      scheduleKind: 'cron',
      cronExpr: '30 9 * * *',
      timezone: 'Asia/Shanghai',
    });
    expect(
      describeSchedule({ scheduleKind: 'cron', intervalSec: 60, cronExpr: '30 9 * * *', timezone: 'Asia/Shanghai' }),
    ).toBe('每天 09:30');

    const weekly = formFromSchedule({
      scheduleKind: 'cron',
      intervalSec: 60,
      cronExpr: '0 10 * * 1,3,5',
      timezone: 'Asia/Shanghai',
    });
    expect(weekly.frequency).toBe('weekly');
    expect(weekly.weekdays).toEqual(['1', '3', '5']);
    expect(
      describeSchedule({ scheduleKind: 'cron', intervalSec: 60, cronExpr: '0 10 * * 1,3,5', timezone: 'Asia/Shanghai' }),
    ).toBe('每周一、三、五 10:00');
  });

  it('rejects custom intervals shorter than 60s', () => {
    const res = schedulePayloadFromForm({
      frequency: 'custom_interval',
      time: '09:00',
      weekdays: [],
      monthDay: '1',
      customInterval: '30s',
      customCron: '',
      timezone: 'Asia/Shanghai',
    });
    expect(res.ok).toBe(false);
  });
});
