import { describe, expect, it } from 'vitest';
import { ScheduleSpecPolicy } from '../policies/schedule-spec.policy.js';
import { CronSchedulePolicy } from '../policies/cron-schedule.policy.js';

const { computeNextRunAt, parseRunAtInput, resolveScheduleSpec } = ScheduleSpecPolicy;
const { nextCronDate } = CronSchedulePolicy;

describe('schedule-spec (cron, timezone, one-shot)', () => {
  it('computes 5-field cron accurately across timezones', () => {
    // 2026-12-03T00:30:00Z is 08:30 in Asia/Shanghai (+08:00), so 09:00 Shanghai is 01:00Z same day
    const now = new Date('2026-12-03T00:30:00.000Z');
    const shanghai = resolveScheduleSpec(
      { cronExpr: '0 9 * * *', timezone: 'Asia/Shanghai' },
      { minIntervalSec: 60, defaultTimeZone: 'UTC', now },
    );
    expect(shanghai.scheduleKind).toBe('cron');
    expect(shanghai.timezone).toBe('Asia/Shanghai');
    expect(shanghai.nextRunAt.toISOString()).toBe('2026-12-03T01:00:00.000Z');

    // In America/New_York (EST, -05:00 in Dec), 09:00 NY is 14:00Z
    const ny = resolveScheduleSpec(
      { cronExpr: '0 9 * * *', timezone: 'America/New_York' },
      { minIntervalSec: 60, defaultTimeZone: 'UTC', now },
    );
    expect(ny.nextRunAt.toISOString()).toBe('2026-12-03T14:00:00.000Z');
  });

  it('never double-fires on the exact matching minute boundary', () => {
    const exactMatch = new Date('2026-12-03T01:00:00.000Z'); // 09:00:00.000 Asia/Shanghai
    const next = nextCronDate('0 9 * * *', 'Asia/Shanghai', exactMatch);
    expect(next.toISOString()).toBe('2026-12-04T01:00:00.000Z');
  });

  it('rejects 6-field cron, impossible dates, and invalid timezones', () => {
    const now = new Date('2026-12-03T00:00:00.000Z');
    expect(() =>
      resolveScheduleSpec(
        { cronExpr: '*/10 * * * * *', timezone: 'Asia/Shanghai' },
        { minIntervalSec: 60, defaultTimeZone: 'Asia/Shanghai', now },
      ),
    ).toThrow(/5 fields/i);

    expect(() =>
      resolveScheduleSpec(
        { cronExpr: '0 0 31 2 *', timezone: 'Asia/Shanghai' },
        { minIntervalSec: 60, defaultTimeZone: 'Asia/Shanghai', now },
      ),
    ).toThrow(/No matching run time/i);

    expect(() =>
      resolveScheduleSpec(
        { cronExpr: '0 9 * * *', timezone: 'Mars/Olympus' },
        { minIntervalSec: 60, defaultTimeZone: 'Asia/Shanghai', now },
      ),
    ).toThrow(/Invalid IANA timezone/i);

    expect(() =>
      resolveScheduleSpec(
        { cronExpr: '0 9 * * *', timezone: 'Etc/Unknown' },
        { minIntervalSec: 60, defaultTimeZone: 'Asia/Shanghai', now },
      ),
    ).toThrow(/Invalid IANA timezone/i);
  });

  it('parses one-shot runAt with explicit offset and wall-clock time in target timezone', () => {
    const withOffset = parseRunAtInput('2026-12-04T18:00:00+08:00', 'UTC');
    expect(withOffset.toISOString()).toBe('2026-12-04T10:00:00.000Z');

    // Naive local datetime interpreted in Asia/Shanghai (+08:00), NOT server timezone
    const naiveShanghai = parseRunAtInput('2026-12-04T18:00', 'Asia/Shanghai');
    expect(naiveShanghai.toISOString()).toBe('2026-12-04T10:00:00.000Z');

    // Same naive string interpreted in America/New_York (-05:00 in Dec)
    const naiveNy = parseRunAtInput('2026-12-04T18:00', 'America/New_York');
    expect(naiveNy.toISOString()).toBe('2026-12-04T23:00:00.000Z');

    // Invalid calendar date rejected
    expect(() => parseRunAtInput('2026-02-31T10:00', 'Asia/Shanghai')).toThrow(/Invalid calendar date/i);
  });

  it('resolves one-shot schedules via runAt or delaySec and rejects invalid inputs', () => {
    const now = new Date('2026-12-03T10:00:00.000Z');

    const byDelay = resolveScheduleSpec(
      { delaySec: 1800, timezone: 'Asia/Shanghai' },
      { minIntervalSec: 60, defaultTimeZone: 'Asia/Shanghai', now },
    );
    expect(byDelay.scheduleKind).toBe('once');
    expect(byDelay.maxRuns).toBe(1);
    expect(byDelay.runAt?.toISOString()).toBe('2026-12-03T10:30:00.000Z');
    expect(byDelay.nextRunAt.toISOString()).toBe('2026-12-03T10:30:00.000Z');

    // Past runAt rejected
    expect(() =>
      resolveScheduleSpec(
        { runAt: '2026-12-03T09:59:00Z' },
        { minIntervalSec: 60, defaultTimeZone: 'Asia/Shanghai', now },
      ),
    ).toThrow(/in the future/i);

    // maxRuns > 1 rejected for once
    expect(() =>
      resolveScheduleSpec(
        { delaySec: 120, maxRuns: 2 },
        { minIntervalSec: 60, defaultTimeZone: 'Asia/Shanghai', now },
      ),
    ).toThrow(/maxRuns/i);

    // Conflicting modes rejected
    expect(() =>
      resolveScheduleSpec(
        { intervalSec: 60, cronExpr: '0 9 * * *' },
        { minIntervalSec: 60, defaultTimeZone: 'Asia/Shanghai', now },
      ),
    ).toThrow(/only one schedule mode/i);
  });

  it('computeNextRunAt returns null for expired once schedules', () => {
    const now = new Date('2026-12-03T10:00:00.000Z');
    expect(
      computeNextRunAt(
        { scheduleKind: 'once', intervalSec: 0, cronExpr: null, timezone: 'UTC', runAt: new Date('2026-12-03T09:00:00.000Z') },
        now,
      ),
    ).toBeNull();
    expect(
      computeNextRunAt(
        { scheduleKind: 'once', intervalSec: 0, cronExpr: null, timezone: 'UTC', runAt: new Date('2026-12-03T11:00:00.000Z') },
        now,
      )?.toISOString(),
    ).toBe('2026-12-03T11:00:00.000Z');
  });
});
