export interface TurnLimiterHooks {
  onQueued?: (position: number) => void;
  onStart?: (waitedMs: number) => void;
}

// FIFO among runnable turns. A busy conversation does not block other conversations.
export class TurnLimiter {
  private readonly active = new Set<string>();
  private readonly waiting = new Set<{ key: string; start: () => void }>();

  constructor(private readonly capacity: number) {
    if (!Number.isSafeInteger(capacity) || capacity < 1) throw new Error('Expected positive concurrency');
  }

  isBusy(key: string): boolean {
    if (this.active.has(key)) return true;
    for (const entry of this.waiting) {
      if (entry.key === key) return true;
    }
    return false;
  }

  async run<T>(
    key: string,
    signal: AbortSignal,
    work: () => Promise<T>,
    hooks?: TurnLimiterHooks,
  ): Promise<T> {
    signal.throwIfAborted();
    const enqueuedAt = Date.now();
    let started = false;
    let waitedMs = 0;
    await new Promise<void>((resolve, reject) => {
      const entry = {
        key,
        start: () => {
          started = true;
          waitedMs = Date.now() - enqueuedAt;
          signal.removeEventListener('abort', abort);
          this.active.add(key);
          resolve();
        },
      };
      const abort = () => {
        this.waiting.delete(entry);
        reject(signal.reason);
      };
      signal.addEventListener('abort', abort, { once: true });
      this.waiting.add(entry);
      this.drain();
      if (!started && this.waiting.has(entry)) {
        hooks?.onQueued?.(this.waiting.size);
      }
    });
    try {
      signal.throwIfAborted();
      hooks?.onStart?.(waitedMs);
      return await work();
    } finally {
      this.active.delete(key);
      this.drain();
    }
  }

  private drain() {
    for (const entry of this.waiting) {
      if (this.active.size >= this.capacity) break;
      if (this.active.has(entry.key)) continue;
      this.waiting.delete(entry);
      entry.start();
    }
  }
}
