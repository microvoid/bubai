import { expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TurnLimiter } from '../../core/process/index.js';
import type { BotTurnRequestedEvent } from '@buzz-botmux/chat-client';
import { buildDirectTurnPrompt, directInstructions, directTurnBindingKey } from './provider.js';
import { isBusyCliSession } from './execute.js';
import { openSessions } from './sessions.js';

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

test('isBusyCliSession detects active writer lock conflicts from Codex app-server', () => {
  const agent = {
    cliId: 'codex-app' as const,
    workingDir: '/tmp',
    permissionMode: 'read-only' as const,
  };
  expect(
    isBusyCliSession(agent, new Error('thread 01a230fa-56fc-7020-b11d-329446a3ee3d already has an active writer')),
  ).toBe(true);
  expect(isBusyCliSession(agent, new Error('network timeout'))).toBe(false);
});

test('turnMode parallel reuses main channel key when idle for --resume and forks distinct keys only when busy', async () => {
  const mainA = makeTurnEvent({
    turnId: 'card-a',
    threadId: undefined,
    replyTarget: { channelId: 'ch-1', messageId: 'card-a' },
  });
  const mainB = makeTurnEvent({
    turnId: 'card-b',
    threadId: undefined,
    replyTarget: { channelId: 'ch-1', messageId: 'card-b' },
  });
  const threadUnderB = makeTurnEvent({
    turnId: 'card-b-reply',
    threadId: 'card-b',
    replyTarget: { channelId: 'ch-1', threadId: 'card-b', messageId: 'card-b-reply' },
  });

  // Serial mode: main channel turns always share a single key even when busy.
  expect(directTurnBindingKey('https://bubai.app', mainA, 'serial', true)).toBe(
    directTurnBindingKey('https://bubai.app', mainB, 'serial', true),
  );
  expect(directTurnBindingKey('https://bubai.app', mainA, 'serial')).toBe(
    JSON.stringify(['https://bubai.app', 'bot-1', 'ch-1', '']),
  );

  // Parallel mode when idle: reuses main channel key so CLI can --resume seamlessly.
  const idleKeyA = directTurnBindingKey('https://bubai.app', mainA, 'parallel', false);
  const idleKeyB = directTurnBindingKey('https://bubai.app', mainB, 'parallel', false);
  expect(idleKeyA).toBe(JSON.stringify(['https://bubai.app', 'bot-1', 'ch-1', '']));
  expect(idleKeyB).toBe(idleKeyA);

  // Parallel mode when main channel is busy: forks a distinct key by replyTarget.messageId,
  // and opening a thread under card-b seamlessly reuses card-b's session key.
  const busyKeyB = directTurnBindingKey('https://bubai.app', mainB, 'parallel', true);
  const keyThreadB = directTurnBindingKey('https://bubai.app', threadUnderB, 'parallel', true);
  expect(busyKeyB).toBe(JSON.stringify(['https://bubai.app', 'bot-1', 'ch-1', 'card-b']));
  expect(busyKeyB).not.toBe(idleKeyA);
  expect(keyThreadB).toBe(busyKeyB);

  // Verify TurnLimiter reports busy while mainA runs and executes forked mainB concurrently.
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

  const p1 = runTurn(idleKeyA);
  expect(limiter.isBusy(idleKeyA)).toBe(true);
  const p2 = runTurn(
    directTurnBindingKey('https://bubai.app', mainB, 'parallel', limiter.isBusy(idleKeyA)),
  );
  await Promise.all([p1, p2]);
  expect(maxActive).toBe(2);
  expect(limiter.isBusy(idleKeyA)).toBe(false);
});

test('TurnLimiter invokes onQueued and onStart with waitedMs when capacity is full', async () => {
  const limiter = new TurnLimiter(1);
  const gate = Promise.withResolvers<void>();
  const queuedPositions: number[] = [];
  const startWaits: number[] = [];

  const first = limiter.run('k1', AbortSignal.timeout(2000), async () => {
    await gate.promise;
  });
  const second = limiter.run(
    'k2',
    AbortSignal.timeout(2000),
    async () => {},
    {
      onQueued(position) {
        queuedPositions.push(position);
      },
      onStart(waitedMs) {
        startWaits.push(waitedMs);
      },
    },
  );

  await Bun.sleep(30);
  expect(queuedPositions).toEqual([1]);
  gate.resolve();
  await Promise.all([first, second]);
  expect(startWaits.length).toBe(1);
  expect(startWaits[0]!).toBeGreaterThanOrEqual(20);
});

test('buildDirectTurnPrompt slices history incrementally on resume using lastSeenMessageId and strips ids', () => {
  const event: BotTurnRequestedEvent = {
    ...makeTurnEvent({
      turnId: 'turn-2',
      replyTarget: { channelId: 'ch-1', messageId: 'turn-2' },
    }),
    history: [
      { id: 'm0', sender: '用户A', role: 'human', content: '更早的旧消息' },
      { id: 'm1', sender: '用户A', role: 'human', content: '@agenta 测试 1' },
      { id: 'm1-reply', sender: 'agenta', role: 'agent', content: '测试 1 完成' },
      { id: 'm2', sender: '用户A', role: 'human', content: '@agentb 测试 3' },
      { sender: 'agentb', role: 'agent', content: '[正在处理「@agentb 测试 3」，尚未完成]' },
    ],
  };

  const freshPrompt = buildDirectTurnPrompt(event, 'codex', false, undefined, false, 'm1');
  expect(freshPrompt).toContain('更早的旧消息');
  expect(freshPrompt).toContain('@agenta 测试 1');
  expect(freshPrompt).toContain('[正在处理「@agentb 测试 3」，尚未完成]');
  expect(freshPrompt).not.toContain('"id":"m1"');

  const resumedPrompt = buildDirectTurnPrompt(event, 'codex', true, undefined, false, 'm1');
  expect(resumedPrompt).not.toContain('更早的旧消息');
  expect(resumedPrompt).not.toContain('@agenta 测试 1');
  expect(resumedPrompt).toContain('测试 1 完成');
  expect(resumedPrompt).toContain('@agentb 测试 3');
  expect(resumedPrompt).toContain('[正在处理「@agentb 测试 3」，尚未完成]');
});

test('openSessions persists and reads lastMessageId alongside session and revision', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-sessions-'));
  try {
    const sessions = openSessions(dir);
    sessions.set('key-1', 'sess-1', 'rev-1', 'msg-1');
    expect(sessions.get('key-1', 'rev-1')).toBe('sess-1');
    expect(sessions.getEntry('key-1', 'rev-1')).toEqual({
      session: 'sess-1',
      revision: 'rev-1',
      lastMessageId: 'msg-1',
    });
    expect(sessions.getEntry('key-1', 'rev-2')).toBeUndefined();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
