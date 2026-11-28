export interface ViewedMessage {
  id: string;
  activityAt: number;
}

// Keep receipts serial and batch rows that become visible in the same scroll.
// Retrying a batch after a network failure is safe: the server keys receipts by message/version.
export class VisibleReadQueue {
  private pending = new Map<string, Map<string, number>>();
  private seen = new Map<string, number>();
  private timer?: ReturnType<typeof setTimeout>;
  private request?: AbortController;
  private retryDelay = 500;

  constructor(private send: (channel: string, rows: ViewedMessage[], signal: AbortSignal) => Promise<void>) {}

  observe(channel: string, rows: ViewedMessage[], markedUnread = false) {
    let batch = this.pending.get(channel);
    for (const row of rows) {
      if (!markedUnread && (this.seen.get(row.id) ?? -1) >= row.activityAt) continue;
      if (!batch) this.pending.set(channel, batch = new Map());
      batch.set(row.id, Math.max(batch.get(row.id) ?? -1, row.activityAt));
    }
    this.schedule(100);
  }

  clear() {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.request?.abort();
    this.request = undefined;
    this.pending.clear();
    this.seen.clear();
  }

  private schedule(delay: number) {
    if (this.timer || this.request || !this.pending.size) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.flush();
    }, delay);
  }

  private async flush() {
    const first = this.pending.entries().next().value;
    if (!first) return;
    const [channel, batch] = first;
    const rows = Array.from(batch, ([id, activityAt]) => ({ id, activityAt })).slice(0, 100);
    const controller = new AbortController();
    this.request = controller;
    let delay = 100;
    try {
      await this.send(channel, rows, controller.signal);
      if (controller.signal.aborted) return;
      for (const row of rows) {
        this.seen.set(row.id, row.activityAt);
        if (batch.get(row.id) === row.activityAt) batch.delete(row.id);
      }
      if (!batch.size) this.pending.delete(channel);
      while (this.seen.size > 2048) this.seen.delete(this.seen.keys().next().value!);
      this.retryDelay = 500;
    } catch {
      if (controller.signal.aborted) return;
      // One failing channel should not indefinitely block receipts for another.
      this.pending.delete(channel);
      this.pending.set(channel, batch);
      delay = this.retryDelay;
      this.retryDelay = Math.min(this.retryDelay * 2, 30_000);
    } finally {
      if (this.request === controller) {
        this.request = undefined;
        this.schedule(delay);
      }
    }
  }
}
