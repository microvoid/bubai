import { expect, test } from 'bun:test';
import { isPermissionAskFor } from './permission-ask';

test('tool approvals stay with the originating user, channel and thread', () => {
  const root = { askId: 'ask', larkAppId: 'bot', channelId: 'channel', permissionOwnerId: 'owner' };
  const reply = { ...root, threadId: 'thread' };
  expect(isPermissionAskFor(root, 'owner', 'channel')).toBe(true);
  expect(isPermissionAskFor(reply, 'owner', 'channel', 'thread')).toBe(true);
  expect(isPermissionAskFor(reply, 'owner', 'channel')).toBe(false);
  expect(isPermissionAskFor(root, 'owner', 'channel', 'thread')).toBe(false);
  expect(isPermissionAskFor(reply, 'owner', 'channel', 'other-thread')).toBe(false);
  expect(isPermissionAskFor(reply, 'owner', 'wrong-channel', 'thread')).toBe(false);
  expect(isPermissionAskFor(reply, 'someone-else', 'channel', 'thread')).toBe(false);
  expect(isPermissionAskFor({ ...root, permissionOwnerId: undefined }, 'owner', 'channel')).toBe(false);
});
