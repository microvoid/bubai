import { expect, test } from 'bun:test';
import { VisibleReadQueue, type ViewedMessage } from '../../apps/web/src/features/messages/visible-read-queue';

async function waitFor(check: () => boolean) {
  const deadline = Date.now() + 5000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('Visible receipt was not sent');
    await Bun.sleep(10);
  }
}

test('batches visible rows, retries lost receipts, and retains a newer version arriving in flight', async () => {
  const calls: ViewedMessage[][] = [];
  let release: (() => void) | undefined;
  const queue = new VisibleReadQueue(async (_channel, rows) => {
    calls.push(rows);
    if (calls.length === 1) throw new Error('offline');
    if (calls.length === 2) await new Promise<void>(resolve => { release = resolve; });
  });
  try {
    const first = { id: 'a', activityAt: 1 };
    const second = { id: 'b', activityAt: 2 };
    queue.observe('room', [first, second, first]);
    await waitFor(() => calls.length === 2);
    expect(calls).toEqual([[first, second], [first, second]]);
    const completion = { id: 'a', activityAt: 3 };
    queue.observe('room', [completion, second]);
    release!();
    await waitFor(() => calls.length === 3);
    expect(calls[2]).toEqual([completion]);
    queue.observe('room', [completion, second]);
    await Bun.sleep(150);
    expect(calls).toHaveLength(3);
  } finally {
    queue.clear();
  }
});

test('clearing an identity aborts outstanding reads and drops its unsent channel receipts', async () => {
  let inFlight: AbortSignal | undefined;
  const calls: string[] = [];
  const queue = new VisibleReadQueue(async (channel, _rows, signal) => {
    calls.push(channel);
    inFlight = signal;
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
  });
  queue.observe('old room', [{ id: 'a', activityAt: 1 }]);
  queue.observe('other old room', [{ id: 'b', activityAt: 1 }]);
  await waitFor(() => !!inFlight);
  queue.clear();
  expect(inFlight!.aborted).toBe(true);
  await Bun.sleep(150);
  expect(calls).toEqual(['old room']);
});
