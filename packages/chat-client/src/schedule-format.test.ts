import { describe, expect, test } from 'bun:test';
import {
  describeSchedule,
  formatIntervalLabel,
  formatNextRunLabel,
  getScheduleStatus,
  getScheduleWeekdays,
  SCHEDULE_WEEKDAYS,
} from './schedule-format';

describe('schedule-format localization', () => {
  test('returns localized weekdays', () => {
    expect(SCHEDULE_WEEKDAYS.map((w) => w.short)).toEqual(['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']);
    expect(getScheduleWeekdays('zh-CN').map((w) => w.short)).toEqual(['一', '二', '三', '四', '五', '六', '日']);
    expect(getScheduleWeekdays('ja').map((w) => w.short)).toEqual(['月', '火', '水', '木', '金', '土', '日']);
  });

  test('localizes schedule statuses across locales', () => {
    const base = {
      enabled: true,
      consecutiveFailures: 0,
      maxRuns: null,
      runCount: 0,
      expiresAt: null,
      lastRunStatus: null,
      scheduleKind: 'interval' as const,
    };

    expect(getScheduleStatus(base)).toEqual({ kind: 'active', label: 'Active' });
    expect(getScheduleStatus(base, Date.now(), 'zh-CN')).toEqual({ kind: 'active', label: '运行中' });
    expect(
      getScheduleStatus({ ...base, enabled: false, consecutiveFailures: 3 }, Date.now(), 'en'),
    ).toEqual({ kind: 'failing', label: 'Paused after repeated failures' });
    expect(
      getScheduleStatus({ ...base, enabled: false, lastRunStatus: 'expired' }, Date.now(), 'zh-CN'),
    ).toEqual({ kind: 'expired', label: '已到期' });
    expect(
      getScheduleStatus({ ...base, enabled: false, maxRuns: 2, runCount: 2 }, Date.now(), 'ja'),
    ).toEqual({ kind: 'done', label: '完了' });
    expect(
      getScheduleStatus({ ...base, enabled: false }, Date.now(), 'en'),
    ).toEqual({ kind: 'paused', label: 'Paused' });
    // One-shot / maxRuns schedules set enabled=false & runCount=1 immediately upon claim;
    // while lastRunStatus === 'running' they must report running instead of done/paused.
    expect(
      getScheduleStatus(
        { ...base, scheduleKind: 'once', enabled: false, maxRuns: 1, runCount: 1, lastRunStatus: 'running' },
        Date.now(),
        'en',
      ),
    ).toEqual({ kind: 'running', label: 'Running' });
    expect(
      getScheduleStatus(
        { ...base, scheduleKind: 'once', enabled: false, maxRuns: 1, runCount: 1, lastRunStatus: 'running' },
        Date.now(),
        'zh-CN',
      ),
    ).toEqual({ kind: 'running', label: '执行中' });
    expect(
      getScheduleStatus({ ...base, enabled: true, lastRunStatus: 'running' }, Date.now(), 'ja'),
    ).toEqual({ kind: 'running', label: '実行中' });
  });

  test('localizes interval labels with plural rules', () => {
    expect(formatIntervalLabel(0, 'en')).toBe('Custom interval');
    expect(formatIntervalLabel(86400, 'en')).toBe('Every 1 day');
    expect(formatIntervalLabel(172800, 'en')).toBe('Every 2 days');
    expect(formatIntervalLabel(3600, 'zh-CN')).toBe('每 1 小时');
    expect(formatIntervalLabel(300, 'ja')).toBe('5 分ごと');
  });

  test('localizes next run and schedule descriptions', () => {
    expect(formatNextRunLabel(null, null, 'en')).toBe('No upcoming run');
    expect(formatNextRunLabel(null, null, 'zh-CN')).toBe('无下次执行');

    expect(
      describeSchedule(
        {
          scheduleKind: 'cron',
          intervalSec: 0,
          cronExpr: '30 9 * * 1,3,5',
          timezone: 'UTC',
          runAt: null,
          nextRunAt: null,
        },
        'en',
      ),
    ).toBe('Weekly on Mon, Wed, Fri 09:30 (UTC)');

    expect(
      describeSchedule(
        {
          scheduleKind: 'cron',
          intervalSec: 0,
          cronExpr: '30 9 * * 1,3,5',
          timezone: 'Asia/Shanghai',
          runAt: null,
          nextRunAt: null,
        },
        'zh-CN',
      ),
    ).toContain('一、三、五');

    expect(
      describeSchedule(
        {
          scheduleKind: 'once',
          intervalSec: 0,
          cronExpr: null,
          timezone: 'UTC',
          runAt: null,
          nextRunAt: null,
        },
        'en',
      ),
    ).toBe('One-time schedule');
  });
});
