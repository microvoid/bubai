import { expect, test } from 'bun:test';
import { activitySoloSeed } from '../../apps/mobile/src/services/activitySolo';
import type { ActivityItem, Channel } from '../../packages/chat-client/src/types';

test('public references link the exact message while private sources are quoted within 6 KB', () => {
  const row = {channelId:'notes', messageId:'message', message:{content:'First\n\nSecond'}} as ActivityItem;
  const channel = (visibility: 'private' | 'public', kind: 'dm' | 'channel' = 'channel') => ({id:'notes',kind,visibility}) as Channel;
  expect(activitySoloSeed('https://example.test/',row,channel('public'))?.text).toBe('https://example.test/#channel=notes&message=message\n\n');
  for(const source of [undefined,channel('private'),channel('public','dm')]) {
    expect(activitySoloSeed('https://example.test',row,source)?.text).toBe('> First\n>\n> Second\n\n');
  }
  const long = {...row,message:{...row.message, content:'🌱'.repeat(2000)}};
  const text = activitySoloSeed('https://example.test',long)?.text.trimEnd()!;
  expect(new TextEncoder().encode(text).length).toBeLessThanOrEqual(6144);
  expect(text.endsWith('…')).toBe(true);
});
