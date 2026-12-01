import { expect, test } from 'bun:test';
import { TurnLimiter } from '@bubx/agent/process';
import type { BotTurnRequestedEvent } from '@buzz-botmux/chat-client';
import { buildDirectTurnPrompt, directInstructions, directTurnBindingKey } from './provider.js';

function makeTurnEvent(overrides: Partial<BotTurnRequestedEvent> = {}): BotTurnRequestedEvent {
  return {
    eventId: 'evt-1',
    type: 'turn.requested',
    botId: 'bot-1',
    externalId: 'ext-1',
    turnId: 'turn-1',
    channel: { id: 'ch-1', name: 'general', kind: 'channel', topic: '', replyMode: 'always_thread' },
    triggerMessage: { id: 'msg-1', senderId: 'u-1', senderName: 'alice', content: 'hi', attachments: [] },
    replyTarget: { channelId: 'ch-1', messageId: 'turn-1' },
    history: [],
    outboundApi: {
      endpoint: 'https://bubai.app/api/bot/messages',
      progressEndpoint: 'https://bubai.app/api/bot/messages/turn-1/progress',
      botId: 'bot-1',
      channelId: 'ch-1',
      placeholderMessageId: 'turn-1',
    },
    ...overrides,
  };
}

test('token-only Direct applies reimported roles and explicit clears over stale server metadata', () => {
  const profile = { systemPrompt: 'new role', skills: ['code-review'] };
  const prompt = directInstructions(profile, 'old server role', true);
  expect(prompt).toContain('new role');
  expect(prompt).toContain('code-review');
  expect(prompt).not.toContain('old server role');
  expect(directInstructions({ systemPrompt: '' }, 'old server role', true)).toBe('');
  expect(directInstructions(undefined, 'server role', true)).toBe('server role');
});

test('provisioned Direct honors role edits and clears from the agent page', () => {
  expect(directInstructions({ systemPrompt: 'imported role' }, 'edited role', false)).toBe('edited role');
  expect(directInstructions({ systemPrompt: 'imported role' }, undefined, false)).toBe('');
});

test('auto-threaded top-level turns get distinct binding keys and match follow-ups in the same thread', async () => {
  const topA = makeTurnEvent({
    turnId: 'turn-a',
    threadId: undefined,
    replyTarget: { channelId: 'ch-1', threadId: 'msg-a', messageId: 'turn-a' },
  });
  const topB = makeTurnEvent({
    turnId: 'turn-b',
    threadId: undefined,
    replyTarget: { channelId: 'ch-1', threadId: 'msg-b', messageId: 'turn-b' },
  });
  const followUpA = makeTurnEvent({
    turnId: 'turn-a2',
    threadId: 'msg-a',
    replyTarget: { channelId: 'ch-1', threadId: 'msg-a', messageId: 'turn-a2' },
  });
  const mainStream = makeTurnEvent({
    turnId: 'turn-main',
    threadId: undefined,
    replyTarget: { channelId: 'ch-1', messageId: 'turn-main' },
  });

  const keyA = directTurnBindingKey('https://bubai.app', topA);
  const keyB = directTurnBindingKey('https://bubai.app', topB);
  const keyFollowUpA = directTurnBindingKey('https://bubai.app', followUpA);
  const keyMain = directTurnBindingKey('https://bubai.app', mainStream);

  expect(keyA).not.toBe(keyB);
  expect(keyA).toBe(keyFollowUpA);
  expect(keyMain).toBe(JSON.stringify(['https://bubai.app', 'bot-1', 'ch-1', '']));
  expect(buildDirectTurnPrompt(topA, 'codex', false)).toContain('话题: msg-a');

  // Verify TurnLimiter runs the two auto-threaded top-level turns concurrently.
  const limiter = new TurnLimiter(2);
  let active = 0;
  let maxActive = 0;
  const bothRunning = Promise.withResolvers<void>();
  const runTurn = (key: string) =>
    limiter.run(key, AbortSignal.timeout(2000), async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      if (active === 2) bothRunning.resolve();
      await bothRunning.promise;
      active -= 1;
    });

  await Promise.all([runTurn(keyA), runTurn(keyB)]);
  expect(maxActive).toBe(2);
});
