import { expect, test } from 'bun:test';
import { orderChannels, activeUntil, reminderPresets } from '../../apps/mobile/src/services/activityViews';

test('recent compares creation and last message; equal times use case-insensitive names then ids', () => {
  const rows = [
    { id:'z', name:'a', createdAt:2, lastMessageAt:12 },
    { id:'a', name:'A', createdAt:1, lastMessageAt:12 },
    { id:'n', name:'New', createdAt:15, lastMessageAt:null },
  ];
  expect(orderChannels(rows,'recent').map(c=>c.id)).toEqual(['n','a','z']);
  expect(orderChannels(rows,'alpha').map(c=>c.id)).toEqual(['a','z','n']);
  expect(rows[0].id).toBe('z');
});

test('active uses actual message time, keeps unknown history visible, excludes empty and expired channels', () => {
  expect(activeUntil(undefined,1)).toBe(Infinity);
  expect(activeUntil(null,1)).toBe(0);
  expect(activeUntil(500,1)).toBe(86400500);
});

test('reminder presets use local 9am and next Monday always means the following Monday', () => {
  const now = new Date(2025, 2, 3, 18, 30);
  expect(reminderPresets(now).map(p=>p.dueAt)).toEqual([
    now.getTime()+1800000, now.getTime()+3600000, now.getTime()+10800000,
    new Date(2025,2,4,9).getTime(),new Date(2025,2,10,9).getTime(),
  ]);
});
