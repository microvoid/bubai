import { describe, expect, it } from 'bun:test';
import { resolveTurnErrorContent } from './gateway.js';
import { formatTimeoutDuration, turnAbortSignal } from './provider.js';

describe('formatTimeoutDuration', () => {
  it('formats ms, seconds, minutes, and hours cleanly', () => {
    expect(formatTimeoutDuration(0)).toBe('0ms');
    expect(formatTimeoutDuration(250)).toBe('250ms');
    expect(formatTimeoutDuration(5_000)).toBe('5s');
    expect(formatTimeoutDuration(1_500)).toBe('1.5s');
    expect(formatTimeoutDuration(600_000)).toBe('10m');
    expect(formatTimeoutDuration(3_600_000)).toBe('1h');
  });
});

describe('turnAbortSignal', () => {
  it('returns the parent signal unchanged when deadline is omitted or non-finite', () => {
    const parent = new AbortController();
    expect(turnAbortSignal(parent.signal, undefined)).toBe(parent.signal);
    expect(turnAbortSignal(parent.signal, Number.POSITIVE_INFINITY)).toBe(parent.signal);
  });

  it('aborts immediately with a clear hard-limit TimeoutError when deadline has already passed', () => {
    const parent = new AbortController();
    const signal = turnAbortSignal(parent.signal, Date.now() - 10, 600_000);
    expect(signal.aborted).toBe(true);
    expect((signal.reason as Error)?.name).toBe('TimeoutError');
    expect((signal.reason as Error)?.message).toBe(
      'Turn timed out: exceeded configured max duration limit (10m) while still running',
    );
  });

  it('aborts with clear hard-limit reason when deadline expires with maxDurationMs', async () => {
    const parent = new AbortController();
    const signal = turnAbortSignal(parent.signal, Date.now() + 30, 1_500_000);
    expect(signal.aborted).toBe(false);

    await Bun.sleep(60);
    expect(signal.aborted).toBe(true);
    expect((signal.reason as Error)?.name).toBe('TimeoutError');
    expect((signal.reason as Error)?.message).toBe(
      'Turn timed out: exceeded configured max duration limit (25m) while still running',
    );
    expect((signal.reason as Error)?.message).not.toContain('The operation was aborted due to timeout');
  });

  it('aborts with explicit turn-deadline reason when maxDurationMs is not provided', async () => {
    const parent = new AbortController();
    const signal = turnAbortSignal(parent.signal, Date.now() + 30);

    await Bun.sleep(60);
    expect(signal.aborted).toBe(true);
    expect((signal.reason as Error)?.name).toBe('TimeoutError');
    expect((signal.reason as Error)?.message).toBe('Turn timed out: exceeded turn deadline');
  });

  it('propagates parent abort immediately and clears its timeout timer', async () => {
    const parent = new AbortController();
    const signal = turnAbortSignal(parent.signal, Date.now() + 60, 600_000);
    const parentReason = new Error('user cancelled turn');

    parent.abort(parentReason);
    expect(signal.aborted).toBe(true);
    expect(signal.reason).toBe(parentReason);

    // Waiting past the original deadline must not overwrite the parent abort reason
    await Bun.sleep(90);
    expect(signal.reason).toBe(parentReason);
  });
});

describe('resolveTurnErrorContent', () => {
  it('replaces generic abort/timeout errors with clear hard-limit timeout reason', async () => {
    const parent = new AbortController();
    const hardLimitSignal = turnAbortSignal(parent.signal, Date.now() + 20, 600_000);
    await Bun.sleep(50);

    const genericErrors: unknown[] = [
      new DOMException('The operation was aborted due to timeout', 'TimeoutError'),
      new DOMException('This operation was aborted', 'AbortError'),
      new Error('The operation was aborted due to timeout'),
      new Error('AbortError'),
    ];

    for (const err of genericErrors) {
      const content = resolveTurnErrorContent(err, hardLimitSignal);
      expect(content).toBe(
        'Turn timed out: exceeded configured max duration limit (10m) while still running',
      );
      expect(content).not.toContain('The operation was aborted due to timeout');
    }
  });

  it('surfaces idle watchdog timeout reason distinctly from hard-limit timeout', () => {
    const idleController = new AbortController();
    idleController.abort(new DOMException('Turn timed out: no agent activity for 15m', 'TimeoutError'));

    const combined = AbortSignal.any([
      turnAbortSignal(new AbortController().signal, Date.now() + 60_000, 600_000),
      idleController.signal,
    ]);

    const content = resolveTurnErrorContent(
      new DOMException('The operation was aborted due to timeout', 'TimeoutError'),
      combined,
    );
    expect(content).toBe('Turn timed out: no agent activity for 15m');
    expect(content).not.toContain('max duration limit');
  });

  it('preserves detailed non-generic errors even when turnSignal timed out', () => {
    const idleController = new AbortController();
    idleController.abort(new DOMException('Turn timed out: no agent activity for 15m', 'TimeoutError'));

    const specific = new Error(
      'Upstream CLI exited with code 137 after OOM while rendering segment 4 of 6 in workspace',
    );
    expect(resolveTurnErrorContent(specific, idleController.signal)).toBe(specific.message);
  });

  it('returns formatted error directly when turnSignal was not aborted by TimeoutError', () => {
    const parent = new AbortController();
    parent.abort(new Error('manual stop'));
    const err = new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    expect(resolveTurnErrorContent(err, parent.signal)).toBe(
      'The operation was aborted due to timeout',
    );
  });
});
