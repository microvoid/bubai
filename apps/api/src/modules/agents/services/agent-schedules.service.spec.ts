import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatPrismaClient } from '@buzz-botmux/db';
import type { AppConfigService } from '../../../config/app-config.service.js';
import type { BroadcastService } from '../../../realtime/broadcast.service.js';
import type { ChannelAccessPolicy } from '../../channels/policies/channel-access.policy.js';
import type { AgentScheduleRunnerService } from './agent-schedule-runner.service.js';
import { AgentSchedulesService, type AgentScheduleRow } from './agent-schedules.service.js';

const NOW = new Date('2026-12-03T00:30:00.000Z');

function createService(initial: Partial<AgentScheduleRow> = {}) {
  let row = {
    id: 'schedule', organizationId: 'org', channelId: 'channel', threadId: null,
    botId: 'bot', createdByUserId: null, title: null, prompt: 'Summarize progress',
    scheduleKind: 'interval', intervalSec: 600, cronExpr: null, timezone: 'UTC',
    runAt: null, expiresAt: null, silent: false, enabled: true,
    nextRunAt: new Date(NOW.getTime() + 600_000), lastRunAt: null,
    lastRunStatus: null, lastTurnId: null, consecutiveFailures: 0,
    runCount: 0, maxRuns: null, createdAt: NOW, updatedAt: NOW, ...initial,
  } as AgentScheduleRow;
  const channel = { id: 'channel', organizationId: 'org', archived: false };
  const update = vi.fn(async ({ data }) => { row = { ...row, ...data }; return row; });
  const prisma = {
    channel: { findUnique: vi.fn(async () => channel) },
    agentSchedule: {
      findFirst: vi.fn(async () => row), count: vi.fn(async () => 0), update,
      create: vi.fn(async ({ data }) => { row = { ...row, ...data }; return row; }),
    },
  };
  const service = new AgentSchedulesService(
    prisma as unknown as ChatPrismaClient,
    { scheduleMinIntervalSec: 60, defaultScheduleTimeZone: 'Asia/Shanghai' } as AppConfigService,
    { isBotChannelMember: vi.fn(async () => true) } as unknown as ChannelAccessPolicy,
    { broadcastChannel: vi.fn(async () => {}) } as unknown as BroadcastService,
    {} as AgentScheduleRunnerService,
  );
  return { service, update };
}

describe('AgentSchedulesService schedule rules', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW); });
  afterEach(() => vi.useRealTimers());

  it('creates a one-shot from local time using the selected timezone', async () => {
    const { service } = createService();
    const result = await service.createSchedule({
      channelId: 'channel', botId: 'bot', prompt: 'Reminder', kind: 'once',
      runAt: '2026-12-04T18:00', timeZone: 'Asia/Shanghai',
    });
    expect(result).toMatchObject({ scheduleKind: 'once', intervalSec: 0,
      runAt: '2026-12-04T10:00:00.000Z', nextRunAt: '2026-12-04T10:00:00.000Z', maxRuns: 1 });
  });

  it('switches an interval to cron without retaining inactive timing fields', async () => {
    const { service } = createService();
    const result = await service.updateSchedule('schedule', 'channel', {
      scheduleKind: 'cron', intervalSec: 0, cronExpr: '0 9 * * *', timezone: 'Asia/Shanghai', runAt: null,
    });
    expect(result).toMatchObject({ scheduleKind: 'cron', intervalSec: 0, cronExpr: '0 9 * * *',
      runAt: null, nextRunAt: '2026-12-03T01:00:00.000Z' });
  });

  it('recomputes existing cron timing when only the timezone changes', async () => {
    const { service } = createService({ scheduleKind: 'cron', intervalSec: 0, cronExpr: '0 9 * * *' });
    const result = await service.updateSchedule('schedule', 'channel', { timezone: 'America/New_York' });
    expect(result.nextRunAt).toBe('2026-12-03T14:00:00.000Z');
  });

  it('rejects invalid maxRuns on an update instead of storing unusable limits', async () => {
    const { service, update } = createService();
    for (const maxRuns of [0, -1, 1.5]) {
      await expect(service.updateSchedule('schedule', 'channel', { maxRuns })).rejects.toThrow('positive integer');
    }
    expect(update).not.toHaveBeenCalled();
    expect((await service.updateSchedule('schedule', 'channel', { maxRuns: null })).maxRuns).toBeNull();
  });

  it('keeps the one-shot limit at one, including cosmetic edits after completion', async () => {
    const { service, update } = createService({ scheduleKind: 'once', intervalSec: 0,
      runAt: new Date('2026-12-02T10:00:00Z'), enabled: false, nextRunAt: null, maxRuns: 1 });
    await expect(service.updateSchedule('schedule', 'channel', { maxRuns: 2 })).rejects.toThrow('maxRuns');
    expect(update).not.toHaveBeenCalled();
    expect(await service.updateSchedule('schedule', 'channel', { title: 'Old reminder', maxRuns: null }))
      .toMatchObject({ title: 'Old reminder', maxRuns: 1, nextRunAt: null });
  });

  it('uses a replacement delay instead of the existing one-shot timestamp', async () => {
    const { service } = createService({ scheduleKind: 'once', intervalSec: 0,
      runAt: new Date('2026-12-02T10:00:00Z'), enabled: false, nextRunAt: null, maxRuns: 1 });
    expect(await service.updateSchedule('schedule', 'channel', { delaySec: 120, enabled: true }))
      .toMatchObject({ scheduleKind: 'once', runAt: '2026-12-03T00:32:00.000Z',
        nextRunAt: '2026-12-03T00:32:00.000Z', enabled: true, maxRuns: 1 });
  });

  it('accepts intervalSec: 0 echoed by clients when creating once or cron schedules', async () => {
    const { service } = createService();
    const once = await service.createSchedule({
      channelId: 'channel', botId: 'bot', prompt: 'One-shot',
      scheduleKind: 'once', intervalSec: 0, cronExpr: null,
      runAt: '2026-12-04T10:00:00.000Z', timezone: 'Asia/Shanghai',
    });
    expect(once).toMatchObject({ scheduleKind: 'once', intervalSec: 0, runAt: '2026-12-04T10:00:00.000Z' });
  });

  it('rejects past expiresAt on create and rejects re-enabling an expired schedule', async () => {
    const { service } = createService({
      scheduleKind: 'interval', intervalSec: 600, enabled: false,
      expiresAt: new Date('2026-12-02T00:00:00.000Z'),
    });
    await expect(service.createSchedule({
      channelId: 'channel', botId: 'bot', prompt: 'Expired create',
      scheduleKind: 'interval', intervalSec: 600, expiresAt: '2026-12-02T00:00:00.000Z',
    })).rejects.toThrow('expiresAt must be in the future');
    await expect(service.updateSchedule('schedule', 'channel', { enabled: true }))
      .rejects.toThrow('Cannot enable an expired schedule');
  });

  it('updates threadId when provided on schedule update', async () => {
    const { service } = createService();
    const updated = await service.updateSchedule('schedule', 'channel', { threadId: 'thread-42' });
    expect(updated.threadId).toBe('thread-42');
    const cleared = await service.updateSchedule('schedule', 'channel', { threadId: null });
    expect(cleared.threadId).toBeNull();
  });
});
