import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ChannelHistoryCache, type HistoryPage } from '../../apps/web/src/features/messages/channel-history';
import type { ChatMessage } from '../../apps/web/src/features/messages/types';

const row = (n: number, content = String(n)): ChatMessage => ({
  id: String(n), createdAt: n, channelId: 'a', senderId: 'bot', senderRole: 'agent', content,
});
function page(messages: ChatMessage[], hasMore = false): HistoryPage {
  return { messages, hasMore, nextCursor: hasMore ? messages[0].createdAt : null,
    nextCursorId: hasMore ? messages[0].id : undefined };
}

test('returning to a fresh cached channel or confirmed empty channel issues no request', async () => {
  const cache = new ChannelHistoryCache();
  const a = cache.open('a');
  await a.refresh(async () => page([]));
  cache.open('b');
  let calls = 0;
  await cache.open('a').refresh(async () => { calls++; return page([]); });
  assert.equal(calls, 0);
  assert.equal(a.snapshot().hasPage, true);
});

test('refresh covers the cached range after a gap, applying concurrent edits and deletions', async () => {
  const a = new ChannelHistoryCache().open('a');
  await a.refresh(async () => page([row(1), row(2), row(3)]));
  let release!: (p: HistoryPage) => void;
  a.invalidate();
  const loading = a.refresh(async cursor => {
    if (!cursor) return new Promise<HistoryPage>(resolve => { release = resolve; });
    return page([row(1, 'offline edit'), row(3), row(4)]);
  });
  a.mutate(rows => rows.filter(r => r.id !== '6'));
  a.mutate(rows => rows.map(r => r.id === '5' ? { ...r, content: 'new progress' } : r));
  release(page([row(5), row(6), row(7)], true));
  await loading;
  assert.deepEqual(a.snapshot().messages.map(r => r.content), ['offline edit', '3', '4', 'new progress', '7']);
});

test('a failed refresh preserves the last confirmed page and retry clears the error', async () => {
  const a = new ChannelHistoryCache().open('a');
  await a.refresh(async () => page([row(1)]));
  a.invalidate();
  await a.refresh(async () => { throw Error('offline'); });
  assert.equal(a.snapshot().status, 'error');
  assert.equal(a.snapshot().messages[0].id, '1');
  await a.refresh(async () => page([]));
  assert.equal(a.snapshot().status, 'ready');
  assert.equal(a.snapshot().messages.length, 0);
});

test('inactive channels are evicted independently of the current workspace', () => {
  const cache = new ChannelHistoryCache();
  const first = cache.open('0');
  for (let n = 1; n < 25; n++) cache.open(String(n));
  assert.equal(cache.peek('0'), undefined);
  assert.notEqual(new ChannelHistoryCache().open('0'), first);
});

test('simultaneous load-older calls share the page after an in-flight refresh', async () => {
  const a = new ChannelHistoryCache().open('a');
  let release!: (result: HistoryPage) => void;
  const refresh = a.refresh(() => new Promise(resolve => { release = resolve; }));
  let calls = 0;
  const readOlder = async () => {
    calls++;
    await new Promise(resolve => setTimeout(resolve, 5));
    return page([row(1)]);
  };
  const first = a.older(readOlder);
  const second = a.older(readOlder);
  release(page([row(2)], true));
  await Promise.all([first, second, refresh]);
  assert.equal(calls, 1);
  assert.deepEqual(a.snapshot().messages.map(r => r.id), ['1', '2']);
});

test('a stale recheck keeps the existing reading range without gradually loading earlier pages', async () => {
  const a = new ChannelHistoryCache().open('a');
  await a.refresh(async () => page([row(5), row(6)], true));
  a.invalidate();
  await a.refresh(async cursor => cursor ? page([row(4), row(5)], true) : page([row(6), row(7)], true));
  assert.deepEqual(a.snapshot().messages.map(r => r.id), ['5', '6', '7']);
  assert.equal(a.snapshot().nextCursorId, '5');
});

test('reconnect reaches its actual boundary when database timestamps share a millisecond', async () => {
  const a = new ChannelHistoryCache().open('a');
  const sameTime = (id: string): ChatMessage => ({ ...row(1), id });
  const original = [sameTime('z-old'), sameTime('m-middle')];
  await a.refresh(async () => page(original, true));
  a.invalidate();
  await a.refresh(async cursor => cursor ? page(original, true) : page([sameTime('a-later'), sameTime('b-tail')], true));
  assert.deepEqual(a.snapshot().messages.map(r => r.id), ['z-old', 'm-middle', 'a-later', 'b-tail']);
});

test('a loader that fails before returning a promise can be retried', async () => {
  const a = new ChannelHistoryCache().open('a');
  await a.refresh(() => { throw new Error('unavailable'); });
  await a.refresh(async () => page([row(1)]));
  assert.equal(a.snapshot().status, 'ready');
});

test('disk retention keeps the anchor page and tail with an explicit gap and correct older cursor', async () => {
  const { compactHistory } = await import('../../apps/web/src/features/messages/channel-history-storage');
  const messages = Array.from({ length: 230 }, (_, n) => row(n + 1));
  const position = { bottom: false, anchor: { id: '80', y: -140 } };
  const saved = compactHistory({ ...page(messages), position });
  assert.equal(saved.messages.length, 100);
  assert.equal(saved.messages[0].id, '55');
  assert.equal(saved.gapBeforeId, '181');
  assert.equal(saved.hasMore, true);
  assert.equal(saved.nextCursorId, '55');
  assert.deepEqual(saved.position, position);
  // Re-saving a restored snapshot before reconciliation cannot collapse its seam.
  assert.deepEqual(compactHistory(saved), saved);
  const following = compactHistory({ ...saved, position: { bottom: true } });
  assert.equal(following.messages.length, 50);
  assert.equal(following.gapBeforeId, undefined);
  assert.equal(following.nextCursorId, '181');
});

test('disk retention preserves the original pagination boundary of a small or empty channel', async () => {
  const { compactHistory } = await import('../../apps/web/src/features/messages/channel-history-storage');
  const small = compactHistory({ ...page([row(3), row(4)], true), position: { bottom: true } });
  assert.equal(small.nextCursorId, '3');
  assert.equal(small.hasMore, true);
  assert.equal(small.gapBeforeId, undefined);
  const empty = compactHistory({ ...page([]), position: { bottom: true } });
  assert.deepEqual(empty.messages, []);
  assert.equal(empty.hasMore, false);
  assert.equal(empty.nextCursor, null);
});

test('a network snapshot cannot revert a completed card when timestamps tie', async () => {
  const item = { ...row(1), updatedAt: 20 };
  const a = new ChannelHistoryCache().open('a');
  await a.refresh(async () => page([{ ...item, card: { title: 'run', status: 'completed', finishedAt: 20 } }]));
  a.invalidate();
  await a.refresh(async () => page([{ ...item, card: { title: 'run', status: 'running' } }]));
  assert.equal(a.snapshot().messages[0].card?.status, 'completed');
});

test('terminal card beats clock-skewed running progress on live edit, reload self-heal, and out-of-order frames, while preserving retries', async () => {
  const { applyMessageEdit } = await import('../../apps/web/src/features/messages/channel-history');
  const { newerMessage } = await import('../../apps/web/src/features/messages/channel-history-storage');

  // 1. Live WS completion beats running row whose client-clock progress.updatedAt is ahead of server clock
  const skewedRunning: ChatMessage = {
    ...row(1, ''),
    createdAt: 1_000,
    updatedAt: 2_000,
    card: {
      title: 'Leader',
      status: 'running',
      startedAt: 1_000,
      progress: { toolCount: 3, steps: [], updatedAt: 7_000 },
    },
  };
  const serverCompleted: ChatMessage = {
    ...row(1, 'Final answer'),
    createdAt: 1_000,
    updatedAt: 2_500,
    card: {
      title: 'Leader',
      status: 'completed',
      startedAt: 1_000,
      finishedAt: 2_500,
      progress: { toolCount: 3, steps: [], updatedAt: 2_500 },
    },
  };
  const applied = applyMessageEdit(skewedRunning, serverCompleted);
  assert.equal(applied.card?.status, 'completed');
  assert.equal(applied.content, 'Final answer');

  // 2. Out-of-order stale running frame with even further skewed progress.updatedAt cannot revert completed
  const lateStaleRunning: ChatMessage = {
    ...skewedRunning,
    card: {
      ...skewedRunning.card!,
      progress: { toolCount: 4, steps: [], updatedAt: 15_000 },
    },
  };
  assert.equal(applyMessageEdit(serverCompleted, lateStaleRunning).card?.status, 'completed');

  // 3. Cached poisoned running row self-heals on authoritative channel refresh
  const a = new ChannelHistoryCache().open('a');
  await a.refresh(async () => page([skewedRunning]));
  assert.equal(a.snapshot().messages[0].card?.status, 'running');
  a.invalidate();
  await a.refresh(async () => page([serverCompleted]));
  assert.equal(a.snapshot().messages[0].card?.status, 'completed');
  assert.equal(a.snapshot().messages[0].content, 'Final answer');

  // 4. Counterexample: retried failed/timeout turn (strictly newer card.startedAt) transitions back to running
  const failedAttempt1: ChatMessage = {
    ...row(2, 'Timed out'),
    createdAt: 1_000,
    updatedAt: 3_000,
    card: { title: 'Leader', status: 'timeout', startedAt: 1_000, finishedAt: 3_000 },
  };
  const retriedAttempt2: ChatMessage = {
    ...row(2, ''),
    createdAt: 1_000,
    updatedAt: 5_000,
    card: { title: 'Leader', status: 'running', startedAt: 5_000 },
  };
  assert.equal(applyMessageEdit(failedAttempt1, retriedAttempt2).card?.status, 'running');
  assert.equal(applyMessageEdit(retriedAttempt2, failedAttempt1).card?.status, 'running');

  // 5. Legacy failed row without startedAt still allows retry with newer startedAt
  const legacyFailed: ChatMessage = {
    ...row(3, 'Failed'),
    createdAt: 1_000,
    updatedAt: 2_000,
    card: { title: 'Leader', status: 'failed', finishedAt: 2_000 },
  };
  const legacyRetry: ChatMessage = {
    ...row(3, ''),
    createdAt: 1_000,
    updatedAt: 5_000,
    card: { title: 'Leader', status: 'running', startedAt: 5_000 },
  };
  assert.equal(newerMessage(legacyRetry, legacyFailed), true);
  assert.equal(newerMessage(legacyFailed, legacyRetry), false);

  // 6. Late recovery from server timeout to completed on same attempt wins and never reverts
  const recoveredCompleted: ChatMessage = {
    ...row(2, 'Recovered answer'),
    createdAt: 1_000,
    updatedAt: 3_000,
    card: { title: 'Leader', status: 'completed', startedAt: 1_000, finishedAt: 3_000 },
  };
  assert.equal(applyMessageEdit(failedAttempt1, recoveredCompleted).card?.status, 'completed');
  assert.equal(applyMessageEdit(recoveredCompleted, failedAttempt1).card?.status, 'completed');
});

test('mentionHopPause paused and resumed updates advance message version and survive IndexedDB merge', async () => {
  const { applyMessageEdit } = await import('../../apps/web/src/features/messages/channel-history');
  const { newerMessage } = await import('../../apps/web/src/features/messages/channel-history-storage');

  const base: ChatMessage = {
    ...row(10, '@WinQA run batch 3'),
    createdAt: 1_000,
    updatedAt: 2_000,
    card: { title: 'Dev', status: 'completed', startedAt: 1_000, finishedAt: 2_000 },
  };
  const paused: ChatMessage = {
    ...base,
    updatedAt: 2_000,
    adapterMeta: {
      agentMentionHop: 50,
      mentionHopPause: {
        status: 'paused',
        reason: 'hop_limit',
        limit: 50,
        hop: 50,
        blockedTargets: [{ id: 'bot-win', name: 'WinQA' }],
        pausedAt: 2_500,
      },
    },
  };
  const resumed: ChatMessage = {
    ...paused,
    updatedAt: 2_000,
    adapterMeta: {
      agentMentionHop: 50,
      mentionHopPause: {
        status: 'resumed',
        reason: 'hop_limit',
        limit: 50,
        hop: 50,
        blockedTargets: [{ id: 'bot-win', name: 'WinQA' }],
        pausedAt: 2_500,
        resumedAt: 3_200,
        resumedByUserId: 'u-owner',
      },
    },
  };

  assert.equal(newerMessage(paused, base), true);
  assert.equal(newerMessage(resumed, paused), true);
  assert.equal(newerMessage(paused, resumed), false);

  const afterPause = applyMessageEdit(base, paused);
  assert.equal(
    (afterPause.adapterMeta?.mentionHopPause as { status?: string } | undefined)?.status,
    'paused',
  );
  const afterResume = applyMessageEdit(afterPause, resumed);
  assert.equal(
    (afterResume.adapterMeta?.mentionHopPause as { status?: string } | undefined)?.status,
    'resumed',
  );
  // Stale paused frame cannot revert resumed state
  const afterStale = applyMessageEdit(afterResume, paused);
  assert.equal(
    (afterStale.adapterMeta?.mentionHopPause as { status?: string } | undefined)?.status,
    'resumed',
  );
});
