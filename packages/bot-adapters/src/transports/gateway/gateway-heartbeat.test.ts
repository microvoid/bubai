import { describe, expect, it } from 'bun:test';
import { startTurnHeartbeat } from './gateway.js';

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
