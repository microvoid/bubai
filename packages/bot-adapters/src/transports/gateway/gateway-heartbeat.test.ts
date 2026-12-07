import { describe, expect, it } from 'bun:test';
import {
  buildQueuedProgressSnapshot,
  createIdleStallGuard,
  startTurnHeartbeat,
} from './gateway.js';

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
