import { describe, expect, it } from 'bun:test';
import type { AgentProgressSnapshot } from '../../core/progress/index.js';
import {
  computeRetryBackoffMs,
  createTurnProgressReporter,
  DEFAULT_COMPLETE_TURN_TIMEOUT_MS,
} from './gateway.js';

function makeSnapshot(label: string, stepId: string): AgentProgressSnapshot {
  return {
    activeLabel: label,
    toolCount: 1,
    steps: [{ id: stepId, kind: 'tool', label, status: 'running' }],
  };
}

describe('createTurnProgressReporter (WS-first, HTTP fallback, single-flight & trailing throttle)', () => {
  it('prefers WS bot.turn.progress when connected and coalesces burst updates with leading + trailing throttle', async () => {
    const controller = new AbortController();
    const wsSent: AgentProgressSnapshot[] = [];
    const httpSent: AgentProgressSnapshot[] = [];

    const reporter = createTurnProgressReporter({
      throttleMs: 60,
      signal: controller.signal,
      sendViaWs: (snap) => {
        wsSent.push(snap);
        return true;
      },
      sendViaHttp: async (snap) => {
        httpSent.push(snap);
      },
    });

    // Leading edge sends immediately over WS; burst updates coalesce into a single trailing frame
    await reporter.report(makeSnapshot('Step 1', 's1'));
    await reporter.report(makeSnapshot('Step 2', 's2'));
    await reporter.report(makeSnapshot('Step 3', 's3'));
    await reporter.report(makeSnapshot('Step 4', 's4'));

    expect(wsSent.map((s) => s.activeLabel)).toEqual(['Step 1']);
    expect(httpSent).toHaveLength(0);

    await Bun.sleep(90);
    expect(wsSent.map((s) => s.activeLabel)).toEqual(['Step 1', 'Step 4']);
    expect(httpSent).toHaveLength(0);
    reporter.stop();
  });

  it('falls back to HTTP when WS is disconnected while strictly enforcing single-flight concurrency', async () => {
    const controller = new AbortController();
    let activeHttp = 0;
    let maxConcurrentHttp = 0;
    const httpLabels: string[] = [];

    const reporter = createTurnProgressReporter({
      throttleMs: 40,
      signal: controller.signal,
      sendViaWs: () => false,
      sendViaHttp: async (snap) => {
        activeHttp += 1;
        maxConcurrentHttp = Math.max(maxConcurrentHttp, activeHttp);
        httpLabels.push(snap.activeLabel ?? '');
        await Bun.sleep(50);
        activeHttp -= 1;
      },
    });

    // Trigger leading HTTP request (takes 50ms) and push 3 rapid updates while it is in flight
    const firstPromise = reporter.report(makeSnapshot('HTTP 1', 'h1'));
    await Bun.sleep(10);
    await reporter.report(makeSnapshot('HTTP 2', 'h2'));
    await reporter.report(makeSnapshot('HTTP 3', 'h3'));
    await reporter.report(makeSnapshot('HTTP 4', 'h4'));
    await firstPromise;

    // Wait for trailing flush to finish
    await Bun.sleep(100);
    expect(maxConcurrentHttp).toBe(1);
    expect(httpLabels).toEqual(['HTTP 1', 'HTTP 4']);
    reporter.stop();
  });

  it('cancels pending trailing progress when stopped before turn completion', async () => {
    const controller = new AbortController();
    const wsSent: string[] = [];

    const reporter = createTurnProgressReporter({
      throttleMs: 80,
      signal: controller.signal,
      sendViaWs: (snap) => {
        wsSent.push(snap.activeLabel ?? '');
        return true;
      },
      sendViaHttp: async () => {},
    });

    await reporter.report(makeSnapshot('Initial', 'i1'));
    await reporter.report(makeSnapshot('Pending trailing', 'i2'));
    expect(wsSent).toEqual(['Initial']);

    reporter.stop();
    await Bun.sleep(120);
    expect(wsSent).toEqual(['Initial']);
  });

  it('flushes pending trailing progress immediately with HTTP acknowledgement before stop, and stays silent once stopped/aborted', async () => {
    const controller = new AbortController();
    const wsSent: string[] = [];
    const httpSent: string[] = [];

    const reporter = createTurnProgressReporter({
      throttleMs: 500,
      signal: controller.signal,
      sendViaWs: (snap) => {
        wsSent.push(snap.activeLabel ?? '');
        return true;
      },
      sendViaHttp: async (snap) => {
        httpSent.push(snap.activeLabel ?? '');
      },
    });

    await reporter.report(makeSnapshot('Step 1', 's1'));
    await reporter.report(makeSnapshot('Step 2', 's2'));
    expect(wsSent).toEqual(['Step 1']);
    expect(httpSent).toEqual([]);

    await reporter.flush({ preferHttp: true });
    expect(httpSent).toEqual(['Step 2']);

    // Once already confirmed over HTTP, a second flush is a no-op.
    await reporter.flush({ preferHttp: true });
    expect(httpSent).toEqual(['Step 2']);

    reporter.stop();
    await reporter.report(makeSnapshot('Step 3', 's3'));
    await reporter.flush({ preferHttp: true });
    expect(httpSent).toEqual(['Step 2']);

    // Aborted controller never sends on flush.
    const aborted = new AbortController();
    const afterAbortHttp: string[] = [];
    const abortedReporter = createTurnProgressReporter({
      throttleMs: 500,
      signal: aborted.signal,
      sendViaWs: () => true,
      sendViaHttp: async (snap) => {
        afterAbortHttp.push(snap.activeLabel ?? '');
      },
    });
    await abortedReporter.report(makeSnapshot('Before abort', 'a1'));
    await abortedReporter.report(makeSnapshot('Pending at abort', 'a2'));
    aborted.abort();
    await abortedReporter.flush({ preferHttp: true });
    expect(afterAbortHttp).toEqual([]);
  });

  it('confirms the last WS-only progress snapshot via HTTP when flush({ preferHttp: true }) is called', async () => {
    const controller = new AbortController();
    const wsSent: string[] = [];
    const httpSent: string[] = [];

    const reporter = createTurnProgressReporter({
      throttleMs: 0,
      signal: controller.signal,
      sendViaWs: (snap) => {
        wsSent.push(snap.activeLabel ?? '');
        return true;
      },
      sendViaHttp: async (snap) => {
        httpSent.push(snap.activeLabel ?? '');
      },
    });

    await reporter.report(makeSnapshot('Final WS step', 'w1'));
    expect(wsSent).toEqual(['Final WS step']);
    expect(httpSent).toEqual([]);

    await reporter.flush({ preferHttp: true });
    expect(httpSent).toEqual(['Final WS step']);
    reporter.stop();
  });

  it('uses 15s completeBotTurn timeout and bounded jittered retry backoff', () => {
    expect(DEFAULT_COMPLETE_TURN_TIMEOUT_MS).toBe(15_000);
    expect(computeRetryBackoffMs(500, () => 0)).toBe(375);
    expect(computeRetryBackoffMs(500, () => 0.5)).toBe(500);
    expect(computeRetryBackoffMs(500, () => 1)).toBe(625);
  });
});
