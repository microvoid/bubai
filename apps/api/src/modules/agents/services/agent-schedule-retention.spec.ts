import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AUTH_DDL } from '@bubai/auth';
import { openChatDatabase } from '@bubai/db';
import { describe, expect, it, vi } from 'vitest';
import { AgentScheduleRetentionService } from './agent-schedule-retention.service.js';

const DAY_MS = 24 * 60 * 60 * 1000;

describe('AgentScheduleRetentionService bounded TTL pruning (PGlite)', () => {
  it('deletes expired terminal runs (>30d) while preserving running, pending, and recent terminal runs', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bubai-schedule-ttl-'));
    const db = await openChatDatabase({ dataDir: tmpDir, databaseUrl: '', beforeDdl: AUTH_DDL });
    try {
      const channel = await db.prisma.channel.create({
        data: { name: 'sched-ttl-ch', organizationId: 'org-1', visibility: 'public', kind: 'channel' },
      });
      const schedule = await db.prisma.agentSchedule.create({
        data: {
          organizationId: 'org-1',
          channelId: channel.id,
          botId: 'bot-ttl-1',
          prompt: 'daily digest',
          scheduleKind: 'interval',
          intervalSec: 3600,
        },
      });

      const now = new Date('2026-06-15T00:00:00.000Z');
      const oldTs = new Date(now.getTime() - 45 * DAY_MS);
      const recentTs = new Date(now.getTime() - 10 * DAY_MS);

      const runningOld = await db.prisma.agentScheduleRun.create({
        data: { scheduleId: schedule.id, status: 'running', startedAt: oldTs, finishedAt: null },
      });
      const pendingOld = await db.prisma.agentScheduleRun.create({
        data: { scheduleId: schedule.id, status: 'pending', startedAt: oldTs, finishedAt: null },
      });
      const longRunningFinishedRecently = await db.prisma.agentScheduleRun.create({
        data: { scheduleId: schedule.id, status: 'succeeded', startedAt: oldTs, finishedAt: recentTs },
      });
      const recentSucceeded = await db.prisma.agentScheduleRun.create({
        data: { scheduleId: schedule.id, status: 'succeeded', startedAt: recentTs, finishedAt: recentTs },
      });
      const recentFailed = await db.prisma.agentScheduleRun.create({
        data: { scheduleId: schedule.id, status: 'failed', startedAt: recentTs, finishedAt: recentTs },
      });

      // Expired terminal runs (>30d): succeeded, failed, cancelled (null finishedAt), skipped, completed
      await db.prisma.agentScheduleRun.createMany({
        data: [
          { scheduleId: schedule.id, status: 'succeeded', startedAt: oldTs, finishedAt: oldTs },
          { scheduleId: schedule.id, status: 'failed', startedAt: oldTs, finishedAt: oldTs },
          { scheduleId: schedule.id, status: 'cancelled', startedAt: oldTs, finishedAt: null },
          { scheduleId: schedule.id, status: 'skipped', startedAt: oldTs, finishedAt: oldTs },
          { scheduleId: schedule.id, status: 'completed', startedAt: oldTs, finishedAt: oldTs },
        ],
      });

      const retention = new AgentScheduleRetentionService(db.prisma);
      const result = await retention.pruneExpiredRuns({ now });
      expect(result).toEqual({
        skipped: false,
        deletedRuns: 5,
        batches: 1,
      });

      const remaining = await db.prisma.agentScheduleRun.findMany();
      const remainingIds = remaining.map((r) => r.id).sort();
      expect(remainingIds).toEqual(
        [
          runningOld.id,
          pendingOld.id,
          longRunningFinishedRecently.id,
          recentSucceeded.id,
          recentFailed.id,
        ].sort(),
      );
    } finally {
      await db.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('enforces bounded batch limits across rounds and skips overlapping re-entrant runs', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bubai-schedule-ttl-batch-'));
    const db = await openChatDatabase({ dataDir: tmpDir, databaseUrl: '', beforeDdl: AUTH_DDL });
    try {
      const channel = await db.prisma.channel.create({
        data: { name: 'sched-ttl-batch-ch', organizationId: 'org-1', visibility: 'public', kind: 'channel' },
      });
      const schedule = await db.prisma.agentSchedule.create({
        data: {
          organizationId: 'org-1',
          channelId: channel.id,
          botId: 'bot-ttl-2',
          prompt: 'batch prune test',
          scheduleKind: 'interval',
          intervalSec: 3600,
        },
      });

      const now = new Date('2026-06-15T00:00:00.000Z');
      const terminalStatuses = ['succeeded', 'failed', 'cancelled', 'skipped'] as const;

      // 8 expired terminal runs
      for (let i = 0; i < 8; i += 1) {
        const ts = new Date(now.getTime() - (35 + i) * DAY_MS);
        await db.prisma.agentScheduleRun.create({
          data: {
            scheduleId: schedule.id,
            status: terminalStatuses[i % terminalStatuses.length],
            startedAt: ts,
            finishedAt: ts,
          },
        });
      }
      // 1 expired running run (must never be deleted) + 1 fresh succeeded run (must never be deleted)
      const activeRun = await db.prisma.agentScheduleRun.create({
        data: {
          scheduleId: schedule.id,
          status: 'running',
          startedAt: new Date(now.getTime() - 60 * DAY_MS),
          finishedAt: null,
        },
      });
      const freshRun = await db.prisma.agentScheduleRun.create({
        data: {
          scheduleId: schedule.id,
          status: 'succeeded',
          startedAt: new Date(now.getTime() - 5 * DAY_MS),
          finishedAt: new Date(now.getTime() - 5 * DAY_MS),
        },
      });

      const retention = new AgentScheduleRetentionService(db.prisma);

      // Round 1: batchSize=3, maxBatches=2 -> deletes exactly 6 rows, leaves 2 expired + 2 preserved = 4
      const round1 = await retention.pruneExpiredRuns({ now, batchSize: 3, maxBatches: 2 });
      expect(round1).toEqual({ skipped: false, deletedRuns: 6, batches: 2 });
      expect(await db.prisma.agentScheduleRun.count()).toBe(4);

      // Round 2: finishes remaining 2 expired rows in 1 batch
      const round2 = await retention.pruneExpiredRuns({ now, batchSize: 3, maxBatches: 2 });
      expect(round2).toEqual({ skipped: false, deletedRuns: 2, batches: 1 });

      const remaining = await db.prisma.agentScheduleRun.findMany();
      expect(remaining.map((r) => r.id).sort()).toEqual([activeRun.id, freshRun.id].sort());

      // Round 3: no-op
      const round3 = await retention.pruneExpiredRuns({ now, batchSize: 3, maxBatches: 2 });
      expect(round3).toEqual({ skipped: false, deletedRuns: 0, batches: 0 });

      // Re-entrancy guard
      let releaseSlow!: () => void;
      const slowGate = new Promise<void>((resolve) => {
        releaseSlow = resolve;
      });
      let startedQuery!: () => void;
      const started = new Promise<void>((resolve) => {
        startedQuery = resolve;
      });
      const guarded = new AgentScheduleRetentionService({
        $executeRaw: vi.fn(async () => {
          startedQuery();
          await slowGate;
          return 0;
        }),
      } as never);
      const first = guarded.pruneExpiredRuns({ now });
      await started;
      const concurrent = await guarded.pruneExpiredRuns({ now });
      expect(concurrent).toEqual({ skipped: true, deletedRuns: 0, batches: 0 });
      releaseSlow();
      expect((await first).skipped).toBe(false);
    } finally {
      await db.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
