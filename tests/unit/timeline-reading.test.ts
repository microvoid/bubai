import assert from 'node:assert/strict';
import { it } from 'node:test';
import { countMessagesAfter, measureVisibleRows } from '../../apps/web/src/features/messages/timeline-reading';

const row = (id: string, top: number, bottom: number) => ({
  dataset: { messageId: id },
  getBoundingClientRect: () => ({ top, bottom }),
});

it('anchors inside a tall row with a signed offset and excludes overscan from read receipts', () => {
  const rows = [row('above', -900, -700), row('tall', -700, 240), row('next', 240, 510), row('below', 510, 550)];
  assert.deepEqual(measureVisibleRows(rows, { top: 10, bottom: 510 }), {
    anchor: { id: 'tall', y: -710 },
    visibleIds: ['tall', 'next'],
  });
});

it('does not acknowledge zero-height, off-screen or boundary-touching rows', () => {
  const rows = [row('above', -10, 0), row('zero', 50, 50), row('below', 100, 110)];
  assert.deepEqual(measureVisibleRows(rows, { top: 0, bottom: 100 }), { visibleIds: [] });
});

it('counts arrivals while away independently of prepended pages and in-place edits', () => {
  const messages = ['older', 'a', 'b', 'c', 'd'].map((id, i) => ({ id, createdAt: i }));
  assert.equal(countMessagesAfter(messages, messages[2]), 2);
  assert.equal(countMessagesAfter(messages.filter(message => message.id !== 'b'), messages[2]), 2);
  assert.equal(countMessagesAfter(messages, undefined), 0);
});
