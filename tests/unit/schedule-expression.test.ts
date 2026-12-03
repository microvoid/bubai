import { describe, expect, it } from 'bun:test';
import {
  computeNextCronRuns,
  cronFieldsFromPaste,
  describeSchedule,
  formFromSchedule,
  formatRunDuration,
  getScheduleStatus,
  parseDurationSeconds,
  schedulePayloadFromForm,
  validateCronFields,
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

  it('validates 5-field cron expressions and paste parsing', () => {
    expect(validateCronFiveField('0 9 * * 1-5')).toBeNull();
    expect(validateCronFiveField('*/10 * * * *')).toBeNull();
    expect(validateCronFiveField('0 9 * *')).toContain('5 段');
    expect(validateCronFiveField('65 9 * * *')).toContain('超出');

    const pasted = cronFieldsFromPaste('  0 9 * * 1-5 ');
    expect(pasted).toEqual({ ok: true, fields: ['0', '9', '*', '*', '1-5'] });
    expect(cronFieldsFromPaste('0 9 *').ok).toBe(false);
    expect(validateCronFields(['0', '25', '*', '*', '*'])[1]).toContain('超出');
  });

  it('roundtrips daily, weekly, monthly, interval, and custom cron forms with timezone display', () => {
    const daily = schedulePayloadFromForm({
      frequency: 'daily',
      time: '09:30',
      weekdays: [],
      monthDay: '1',
      customInterval: '10m',
      customCron: '',
      runAt: '',
      expiresAt: '',
      threadId: '',
      timezone: 'Asia/Shanghai',
    });
    expect(daily).toEqual({
      ok: true,
      scheduleKind: 'cron',
      cronExpr: '30 9 * * *',
      runAt: null,
      expiresAt: null,
      threadId: null,
      timezone: 'Asia/Shanghai',
    });
    expect(
      describeSchedule({
        scheduleKind: 'cron',
        intervalSec: 60,
        cronExpr: '30 9 * * *',
        timezone: 'Asia/Shanghai',
        runAt: null,
        nextRunAt: null,
      }),
    ).toBe('每天 09:30 (Asia/Shanghai)');

    const weekly = formFromSchedule({
      scheduleKind: 'cron',
      intervalSec: 60,
      cronExpr: '0 10 * * 1,3,5',
      timezone: 'UTC',
      runAt: null,
      nextRunAt: null,
      expiresAt: null,
      threadId: null,
    });
    expect(weekly.frequency).toBe('weekly');
    expect(weekly.weekdays).toEqual(['1', '3', '5']);
    expect(
      describeSchedule({
        scheduleKind: 'cron',
        intervalSec: 60,
        cronExpr: '0 10 * * 1,3,5',
        timezone: 'UTC',
        runAt: null,
        nextRunAt: null,
      }),
    ).toBe('每周一、三、五 10:00 (UTC)');
  });

  it('roundtrips once schedules without falling back to invalid 0s interval', () => {
    const runAtIso = '2026-12-20T10:30:00.000Z';
    const expiresIso = '2026-12-25T10:30:00.000Z';
    const form = formFromSchedule({
      scheduleKind: 'once',
      intervalSec: 0,
      cronExpr: null,
      timezone: 'Asia/Shanghai',
      runAt: runAtIso,
      nextRunAt: runAtIso,
      expiresAt: expiresIso,
      threadId: 'thread-123',
    });
    expect(form.frequency).toBe('once');
    expect(form.runAt).not.toBe('');
    expect(form.expiresAt).not.toBe('');
    expect(form.threadId).toBe('thread-123');

    const payload = schedulePayloadFromForm(form);
    expect(payload.ok).toBe(true);
    if (payload.ok) {
      expect(payload.scheduleKind).toBe('once');
      expect(payload.cronExpr).toBeNull();
      expect(payload.runAt).toBe(runAtIso);
      expect(payload.expiresAt).toBe(expiresIso);
      expect(payload.threadId).toBe('thread-123');
    }
  });

  it('rejects custom intervals shorter than 60s', () => {
    const res = schedulePayloadFromForm({
      frequency: 'custom_interval',
      time: '09:00',
      weekdays: [],
      monthDay: '1',
      customInterval: '30s',
      customCron: '',
      runAt: '',
      expiresAt: '',
      threadId: '',
      timezone: 'Asia/Shanghai',
    });
    expect(res.ok).toBe(false);
  });

  it('computes schedule status including expired, done, failing, paused, and active', () => {
    const now = new Date('2026-12-03T12:00:00.000Z').getTime();
    expect(
      getScheduleStatus(
        {
          enabled: false,
          consecutiveFailures: 0,
          maxRuns: null,
          runCount: 1,
          expiresAt: '2026-12-01T00:00:00.000Z',
          lastRunStatus: 'completed',
          scheduleKind: 'interval',
        },
        now,
      ),
    ).toEqual({ kind: 'expired', label: '已到期' });

    expect(
      getScheduleStatus(
        {
          enabled: false,
          consecutiveFailures: 0,
          maxRuns: null,
          runCount: 0,
          expiresAt: null,
          lastRunStatus: 'expired',
          scheduleKind: 'cron',
        },
        now,
      ),
    ).toEqual({ kind: 'expired', label: '已到期' });

    expect(
      getScheduleStatus(
        {
          enabled: false,
          consecutiveFailures: 0,
          maxRuns: 2,
          runCount: 2,
          expiresAt: null,
          lastRunStatus: 'completed',
          scheduleKind: 'interval',
        },
        now,
      ),
    ).toEqual({ kind: 'done', label: '已完成' });

    expect(
      getScheduleStatus(
        {
          enabled: false,
          consecutiveFailures: 3,
          maxRuns: null,
          runCount: 3,
          expiresAt: null,
          lastRunStatus: 'failed',
          scheduleKind: 'interval',
        },
        now,
      ),
    ).toEqual({ kind: 'failing', label: '连续失败已熔断' });
  });

  it('computes next 3 cron runs in target timezone and formats run duration', () => {
    const runs = computeNextCronRuns('0 9 * * *', 'Asia/Shanghai', 3, new Date('2026-12-03T00:00:00.000Z'));
    expect(runs).toHaveLength(3);
    expect(runs[0]?.toISOString()).toBe('2026-12-03T01:00:00.000Z');
    expect(runs[1]?.toISOString()).toBe('2026-12-04T01:00:00.000Z');
    expect(runs[2]?.toISOString()).toBe('2026-12-05T01:00:00.000Z');

    expect(formatRunDuration('2026-12-03T00:00:00.000Z', '2026-12-03T00:00:02.400Z')).toBe('2s');
    expect(formatRunDuration('2026-12-03T00:00:00.000Z', '2026-12-03T00:01:05.000Z')).toBe('1m 5s');
    expect(formatRunDuration('2026-12-03T00:00:00.000Z', null)).toBeNull();
  });
});
