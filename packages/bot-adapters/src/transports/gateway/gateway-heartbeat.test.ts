import { describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildQueuedProgressSnapshot,
  createIdleStallGuard,
  DEFAULT_DRAIN_IDLE_GRACE_MS,
  DEFAULT_DRAIN_MAX_TIMEOUT_MS,
  DEFAULT_TURN_IDLE_TIMEOUT_MS,
  resolveDrainIdleTimeoutMs,
  resolveDrainMaxTimeoutMs,
  startTurnHeartbeat,
} from './gateway.js';
import {
  clearCrossDaemonTurnActivity,
  pruneCrossDaemonTurnActivity,
  readCrossDaemonTurnActivity,
  touchCrossDaemonTurnActivity,
  turnActivityFilePath,
} from './turn-activity.js';

describe('startTurnHeartbeat', () => {
  it('fires periodically while active and stops cleanly when stopped', async () => {
    const controller = new AbortController();
    let ticks = 0;
    const stop = startTurnHeartbeat(25, controller.signal, async () => {
      ticks += 1;
    });

    await Bun.sleep(95);
    stop();
    const countAtStop = ticks;
    expect(countAtStop).toBeGreaterThanOrEqual(2);

    await Bun.sleep(70);
    expect(ticks).toBe(countAtStop);
  });

  it('stops automatically when AbortSignal aborts', async () => {
    const controller = new AbortController();
    let ticks = 0;
    startTurnHeartbeat(25, controller.signal, async () => {
      ticks += 1;
    });

    await Bun.sleep(70);
    controller.abort();
    const countAtAbort = ticks;
    expect(countAtAbort).toBeGreaterThanOrEqual(1);

    await Bun.sleep(70);
    expect(ticks).toBe(countAtAbort);
  });

  it('does not overlap ticks when a previous tick is still in flight', async () => {
    const controller = new AbortController();
    let active = 0;
    let maxConcurrent = 0;
    const stop = startTurnHeartbeat(15, controller.signal, async () => {
      active += 1;
      maxConcurrent = Math.max(maxConcurrent, active);
      await Bun.sleep(50);
      active -= 1;
    });

    await Bun.sleep(100);
    stop();
    expect(maxConcurrent).toBe(1);
  });
});

describe('createIdleStallGuard', () => {
  it('allows heartbeats while queued before execution starts', () => {
    let stalledCount = 0;
    const guard = createIdleStallGuard(1000, () => {
      stalledCount += 1;
    });
    expect(guard.checkHeartbeatAllowed(Date.now() + 60_000)).toBe(true);
    expect(stalledCount).toBe(0);
    expect(guard.isStalled()).toBe(false);
  });

  it('stops heartbeats and triggers onStall once idle timeout elapses without activity', () => {
    let stalledElapsed = 0;
    let stalledCount = 0;
    const guard = createIdleStallGuard(10_000, (elapsed) => {
      stalledCount += 1;
      stalledElapsed = elapsed;
    });

    guard.start(1000);
    expect(guard.checkHeartbeatAllowed(5000)).toBe(true);
    expect(stalledCount).toBe(0);

    // Real activity resets the idle window
    guard.touch(8000);
    expect(guard.checkHeartbeatAllowed(17_999)).toBe(true);
    expect(stalledCount).toBe(0);

    // Exceeding idleTimeoutMs blocks heartbeat and fires onStall exactly once
    expect(guard.checkHeartbeatAllowed(18_000)).toBe(false);
    expect(guard.checkHeartbeatAllowed(25_000)).toBe(false);
    expect(stalledCount).toBe(1);
    expect(stalledElapsed).toBe(10_000);
    expect(guard.isStalled()).toBe(true);
  });

  it('keeps touch() strictly monotonic so stale past or non-finite timestamps never rewind lastActivityAt', () => {
    let stalledElapsed = 0;
    let stalledCount = 0;
    const guard = createIdleStallGuard(10_000, (elapsed) => {
      stalledCount += 1;
      stalledElapsed = elapsed;
    });

    const startTs = 10_000_000;
    guard.start(startTs);

    // Reproduces the 100m stale cross-daemon marker bug on in-place message retry:
    // passing a timestamp 100m in the past must NEVER rewind lastActivityAt backwards.
    guard.touch(startTs - 100 * 60_000);
    guard.touch(Number.NaN);
    guard.touch(Number.NEGATIVE_INFINITY);
    expect(guard.checkHeartbeatAllowed(startTs + 5_000)).toBe(true);
    expect(stalledCount).toBe(0);
    expect(guard.isStalled()).toBe(false);

    // Forward touch advances the window, and an older out-of-order touch still cannot rewind it.
    guard.touch(startTs + 6_000);
    guard.touch(startTs + 1_000);
    expect(guard.checkHeartbeatAllowed(startTs + 15_999)).toBe(true);
    expect(stalledCount).toBe(0);

    // Genuine silence still triggers stall accurately based on the latest forward activity.
    expect(guard.checkHeartbeatAllowed(startTs + 16_000)).toBe(false);
    expect(stalledCount).toBe(1);
    expect(stalledElapsed).toBe(10_000);
    expect(guard.isStalled()).toBe(true);
  });

  it('aborts heartbeat loop when combined with AbortController on stall', async () => {
    const controller = new AbortController();
    let beats = 0;
    const guard = createIdleStallGuard(60, () => {
      controller.abort(new DOMException('No agent activity', 'TimeoutError'));
    });
    guard.start();

    startTurnHeartbeat(20, controller.signal, async () => {
      if (!guard.checkHeartbeatAllowed()) return;
      beats += 1;
    });

    await Bun.sleep(130);
    expect(controller.signal.aborted).toBe(true);
    expect((controller.signal.reason as Error)?.name).toBe('TimeoutError');
    expect(guard.isStalled()).toBe(true);
    expect(beats).toBeLessThanOrEqual(3);
  });
});

describe('buildQueuedProgressSnapshot', () => {
  it('emits activeLabel with zero tools and no synthetic step when queued behind one turn', () => {
    const snap = buildQueuedProgressSnapshot(1, 12345);
    expect(snap).toEqual({
      activeLabel: '排队中，等待前序任务完成…',
      toolCount: 0,
      steps: [],
      updatedAt: 12345,
    });
  });

  it('includes ahead count when queued behind multiple turns', () => {
    const snap = buildQueuedProgressSnapshot(3, 67890);
    expect(snap).toEqual({
      activeLabel: '排队中（前方 2 个任务）',
      toolCount: 0,
      steps: [],
      updatedAt: 67890,
    });
  });
});

describe('drain timeout resolvers & cross-daemon turn activity', () => {
  it('defaults turn and drain idle watchdogs to disabled (0) and honors positive turnIdleTimeoutMs or env overrides', () => {
    const prevIdle = process.env.BUBAI_DRAIN_IDLE_TIMEOUT_MS;
    const prevMax = process.env.BUBAI_DRAIN_MAX_TIMEOUT_MS;
    try {
      delete process.env.BUBAI_DRAIN_IDLE_TIMEOUT_MS;
      delete process.env.BUBAI_DRAIN_MAX_TIMEOUT_MS;

      // Local idle-stall kill is disabled (0) by default — live CLI turns are not killed for silence.
      expect(DEFAULT_TURN_IDLE_TIMEOUT_MS).toBe(0);
      expect(resolveDrainIdleTimeoutMs(DEFAULT_TURN_IDLE_TIMEOUT_MS)).toBe(0);
      expect(resolveDrainIdleTimeoutMs(0)).toBe(0);
      expect(resolveDrainMaxTimeoutMs()).toBe(DEFAULT_DRAIN_MAX_TIMEOUT_MS);

      // Opt-in positive turnIdleTimeoutMs still derives turnIdleTimeoutMs + grace for drain idle window.
      expect(resolveDrainIdleTimeoutMs(15 * 60_000)).toBe(15 * 60_000 + DEFAULT_DRAIN_IDLE_GRACE_MS);

      process.env.BUBAI_DRAIN_IDLE_TIMEOUT_MS = '1200';
      process.env.BUBAI_DRAIN_MAX_TIMEOUT_MS = '5000';
      expect(resolveDrainIdleTimeoutMs(DEFAULT_TURN_IDLE_TIMEOUT_MS)).toBe(1200);
      expect(resolveDrainMaxTimeoutMs()).toBe(5000);

      // Explicit 0 disables optional watchdog even when positive turnIdleTimeoutMs is supplied.
      process.env.BUBAI_DRAIN_IDLE_TIMEOUT_MS = '0';
      process.env.BUBAI_DRAIN_MAX_TIMEOUT_MS = '0';
      expect(resolveDrainIdleTimeoutMs(15 * 60_000)).toBe(0);
      expect(resolveDrainMaxTimeoutMs()).toBe(0);
    } finally {
      if (prevIdle === undefined) delete process.env.BUBAI_DRAIN_IDLE_TIMEOUT_MS;
      else process.env.BUBAI_DRAIN_IDLE_TIMEOUT_MS = prevIdle;
      if (prevMax === undefined) delete process.env.BUBAI_DRAIN_MAX_TIMEOUT_MS;
      else process.env.BUBAI_DRAIN_MAX_TIMEOUT_MS = prevMax;
    }
  });

  it('records, clamps future timestamps, sanitizes unsafe IDs, clears, and prunes cross-daemon activity', async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-turn-activity-'));
    try {
      const now = 1_700_000_100_000;
      touchCrossDaemonTurnActivity(stateDir, 'msg-drain-1', now - 500);
      expect(readCrossDaemonTurnActivity(stateDir, 'msg-drain-1', now)).toBe(now - 500);

      // Future timestamp written to disk must be clamped to `now`
      touchCrossDaemonTurnActivity(stateDir, 'msg-future', now + 999_999);
      expect(readCrossDaemonTurnActivity(stateDir, 'msg-future', now)).toBe(now);

      // Unsafe path traversal turn ID stays contained inside stateDir/turn-activity
      const traversalId = '../../etc/passwd';
      touchCrossDaemonTurnActivity(stateDir, traversalId, now - 10);
      const traversalPath = turnActivityFilePath(stateDir, traversalId);
      expect(traversalPath.startsWith(path.join(stateDir, 'turn-activity'))).toBe(true);
      expect(readCrossDaemonTurnActivity(stateDir, traversalId, now)).toBe(now - 10);

      clearCrossDaemonTurnActivity(stateDir, 'msg-drain-1');
      expect(readCrossDaemonTurnActivity(stateDir, 'msg-drain-1', now)).toBeUndefined();

      // Prune stale marker while keeping fresh marker
      const staleFile = turnActivityFilePath(stateDir, 'msg-future');
      const staleDate = new Date(now - 2 * 24 * 3600 * 1000);
      fs.utimesSync(staleFile, staleDate, staleDate);
      const removed = await pruneCrossDaemonTurnActivity(stateDir, 24 * 3600 * 1000, now);
      expect(removed).toBe(1);
      expect(readCrossDaemonTurnActivity(stateDir, 'msg-future', now)).toBeUndefined();
      expect(readCrossDaemonTurnActivity(stateDir, traversalId, now)).toBe(now - 10);
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });
});
