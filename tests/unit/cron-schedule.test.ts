import { describe, expect, it } from 'bun:test';
import { CronSchedulePolicy } from '../../apps/api/src/modules/agents/policies/cron-schedule.policy';

const { assertValidTimeZone, nextCronDate, parseCronExpression } = CronSchedulePolicy;

describe('cron-schedule', () => {
  it('computes next run in Asia/Shanghai timezone for daily 09:00', () => {
    // 2026-12-03T00:30:00Z == 2026-12-03 08:30 Asia/Shanghai
    const after = new Date('2026-12-03T00:30:00Z');
    const next = nextCronDate('0 9 * * *', 'Asia/Shanghai', after);
    expect(next.toISOString()).toBe('2026-12-03T01:00:00.000Z');
  });

  it('rolls over to next matching weekday (Mon-Fri)', () => {
    // 2026-12-05 is Saturday 08:00 Asia/Shanghai (00:00Z)
    const after = new Date('2026-12-05T00:00:00Z');
    const next = nextCronDate('0 9 * * 1-5', 'Asia/Shanghai', after);
    // Next Monday is 2026-12-07 09:00 Asia/Shanghai == 2026-12-07T01:00:00Z
    expect(next.toISOString()).toBe('2026-12-07T01:00:00.000Z');
  });

  it('rejects invalid cron and invalid timezone', () => {
    expect(() => parseCronExpression('0 9 * *')).toThrow('5 fields');
    expect(() => assertValidTimeZone('Not/A_Zone')).toThrow('Invalid IANA timezone');
  });
});
