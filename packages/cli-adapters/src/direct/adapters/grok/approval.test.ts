import { expect, test } from 'bun:test';
import type { TurnContext } from '../../../bridge/provider.js';
import { grokApprovals } from './approval.js';

const intent = { title: 'Shell', input: { command: 'pwd' } };
function fixture(ttl = 10_000) {
  const approvals = grokApprovals();
  let id = '';
  let seen = '';
  const receipt = Promise.withResolvers<{ ask: { askId: string; permissionOwnerId: string } }>();
  const ctx = {
    initial: { messageId: 'reply', agentId: 'grok', deadline: Date.now() + ttl },
    sdk: { createToolPermissionAsk(messageId: string, args: { askId: string; question: string }) {
      expect(messageId).toBe('reply');
      id = args.askId;
      seen = args.question;
      return receipt.promise;
    } },
  } as unknown as TurnContext;
  const run = approvals.request(ctx, intent, new AbortController().signal);
  const answer = (selections: string[][], ownerId?: string, bot = 'grok') =>
    approvals.answered({ askId: id, larkAppId: bot, permissionOwnerId: ownerId, selections });
  return { approvals, run, answer, seen, acknowledge: (owner = 'host-owner') =>
    receipt.resolve({ ask: { askId: id, permissionOwnerId: owner } }) };
}

test('tool approval needs the correct request, bot, attested owner and a single explicit decision', async () => {
  const f = fixture();
  expect(f.seen).toContain('pwd');
  f.answer([['allow_once']], undefined);
  f.answer([['allow_once']], 'host-owner', 'other-bot');
  f.answer([['reject']], 'host-owner');
  f.acknowledge();
  expect(await f.run).toBe(false);
  f.answer([['allow_once']], 'host-owner');
  const allowed = fixture();
  allowed.answer([['allow_once']], 'host-owner');
  allowed.acknowledge();
  expect(await allowed.run).toBe(true);
  const wrongOwner = fixture();
  wrongOwner.acknowledge();
  wrongOwner.answer([['allow_once']], 'channel-peer');
  await expect(wrongOwner.run).rejects.toThrow('身份');
  const malformed = fixture();
  malformed.acknowledge();
  malformed.answer([['allow_once', 'reject']], 'host-owner');
  await expect(malformed.run).rejects.toThrow('选择');
});

test('disconnected or expired permissions fail closed even when the owner answers late', async () => {
  const lost = fixture();
  lost.approvals.disconnected(['grok']);
  await expect(lost.run).rejects.toThrow('断开');
  lost.answer([['allow_once']], 'host-owner');
  lost.acknowledge();
  const expired = fixture(60);
  expired.acknowledge();
  await expect(expired.run).rejects.toThrow('超时');
  expired.answer([['allow_once']], 'host-owner');
});
