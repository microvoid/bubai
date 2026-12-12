import { registerTestUser } from './account-mailbox';
import { expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  BubaiClient,
  type ActiveWorkingTurn,
  type BotTurnRequestedEvent,
  type ChatMessage,
} from '../../packages/chat-client/src/index';
import { resolveServerCommand } from '../helpers/spawn-server';

const SERVER_CMD = resolveServerCommand();

async function until<T>(read: () => T | undefined | Promise<T | undefined>, description: string, timeout = 15_000): Promise<T> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await read();
    if (value !== undefined) return value;
    await Bun.sleep(50);
  }
  throw new Error(`Timed out waiting for ${description}`);
}

function findFreePort(): number {
  const listener = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
  const port = listener.port;
  listener.stop();
  return port;
}

function startServer(dataDir: string, port: number) {
  return Bun.spawn([SERVER_CMD.command, ...SERVER_CMD.args], {
    cwd: dataDir,
    env: {
      ...process.env,
      CLOUDFLARE_ACCOUNT_ID: '',
      CLOUDFLARE_EMAIL_API_TOKEN: '',
      EMAIL_FROM: '',
      DATABASE_URL: '',
      S3_BUCKET: '',
      S3_ACCESS_KEY_ID: '',
      S3_SECRET_ACCESS_KEY: '',
      PORT: String(port),
      BETTER_AUTH_URL: `http://127.0.0.1:${port}`,
      BUBAI_AUTH_REQUIRED: 'true',
      BUBAI_ASYNC_PUSH: '1',
      BOTMUX_DISABLED: 'true', BUBAI_BOT_TOKEN: '',
      NODE_ENV: 'development',
    },
    stdout: Bun.file(path.join(dataDir, 'server.out')),
    stderr: Bun.file(path.join(dataDir, 'server.err')),
  });
}

async function waitForServer(server: ReturnType<typeof startServer>, baseUrl: string, dataDir: string) {
  await until(async () => {
    if (server.exitCode !== null) {
      throw new Error(fs.readFileSync(path.join(dataDir, 'server.err'), 'utf8'));
    }
    const healthy = await fetch(`${baseUrl}/healthz`).then((res) => res.ok).catch(() => false);
    return healthy || undefined;
  }, 'test server', 75_000);
}

async function signUpOwner(baseUrl: string, dataDir: string) {
  const signup = await registerTestUser(
    baseUrl,
    'async-push@example.com',
    'Owner',
    'Password123!',
    () => fs.readFileSync(path.join(dataDir, 'server.out'), 'utf8'),
  );
  const identity = (await signup.json()) as { token?: string; user: { id: string } };
  const token = signup.headers.get('set-auth-token') ?? identity.token;
  if (!signup.ok || !token) throw new Error(`Sign-up failed (${signup.status})`);
  const headers = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token, Origin: baseUrl };
  const created = await fetch(baseUrl + '/api/auth/organization/create', {
    method: 'POST',
    headers,
    body: JSON.stringify({ name: 'Async Push E2E', slug: 'async-push-e2e' }),
  });
  expect(created.status).toBe(200);
  const { id } = (await created.json()) as { id: string };
  const active = await fetch(baseUrl + '/api/auth/organization/set-active', {
    method: 'POST',
    headers,
    body: JSON.stringify({ organizationId: id }),
  });
  expect(active.status).toBe(200);
  return { owner: new BubaiClient({ baseUrl, token }), userId: identity.user.id };
}

test('async_push bot emits ephemeral working state without DB placeholders, pushes real message on complete, and clears working state on disconnect', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bubai-async-push-'));
  const port = findFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  let server = startServer(dataDir, port);
  let gateway: ReturnType<BubaiClient['connectBotGateway']> | undefined;
  let humanWs: ReturnType<BubaiClient['connectWebSocket']> | undefined;

  try {
    await waitForServer(server, baseUrl, dataDir);
    const { owner, userId } = await signUpOwner(baseUrl, dataDir);
    const channel = (await owner.createChannel({ name: 'async-room', createdByUserId: userId })).channel;
    await owner.updateChannelSettings(channel.id, { userId, replyMode: 'always_channel' });
    const provisioned = await owner.provisionAgent({
      agentId: 'bot_async_push_1',
      name: 'Async Bot',
      adapterType: 'gateway',
      capabilities: ['progress_steps', 'async_push'],
      channelId: channel.id,
      autoReply: true,
      issueKey: true,
      keyScope: 'bot',
    });
    expect(provisioned.apiKey).toBeTruthy();

    const otherProvisioned = await owner.provisionAgent({
      agentId: 'bot_async_push_other',
      name: 'Other Async Bot',
      adapterType: 'gateway',
      capabilities: ['progress_steps', 'async_push'],
      channelId: channel.id,
      autoReply: false,
      issueKey: true,
      keyScope: 'bot',
    });
    expect(otherProvisioned.apiKey).toBeTruthy();

    const bot = new BubaiClient({ baseUrl, token: provisioned.apiKey });
    const otherBot = new BubaiClient({ baseUrl, token: otherProvisioned.apiKey });
    const turns: BotTurnRequestedEvent[] = [];
    let gatewayReady = false;
    gateway = bot.connectBotGateway({
      agents: [{ id: provisioned.agent.id, name: 'Async Bot', capabilities: ['progress_steps', 'async_push'] }],
      onWelcome: () => { gatewayReady = true; },
      onTurnRequested: (evt) => { turns.push(evt); },
    });
    await until(() => (gatewayReady ? true : undefined), 'bot gateway ready');

    const workingEvents: ActiveWorkingTurn[] = [];
    const idleEvents: Array<{ turnId: string; channelId: string; botId: string }> = [];
    const createdMessages: ChatMessage[] = [];
    let wsOpen = false;
    humanWs = owner.connectWebSocket({
      userId,
      onStateChange: (s) => { if (s === 'open') wsOpen = true; },
      onEvent: (evt) => {
        if (evt.type === 'agent.working') workingEvents.push(evt.payload);
        if (evt.type === 'agent.idle') idleEvents.push(evt.payload);
        if (evt.type === 'message.created') createdMessages.push(evt.payload);
      },
    });
    await until(() => (wsOpen ? true : undefined), 'human websocket open');

    // 1. Send message with attachment -> server dispatches async_push turn WITHOUT creating a DB placeholder row
    const inputForm = new FormData();
    inputForm.set('file', new File(['async-reference'], 'reference.txt', { type: 'text/plain' }));
    const reference = await owner.uploadFile(inputForm);

    await humanWs.sendMessage({
      messageId: crypto.randomUUID(),
      channelId: channel.id,
      senderId: userId,
      content: '@Async Bot hello async',
      attachments: [reference],
    } as any);

    const turn1 = await until(() => turns[0], 'first async_push turn');
    expect(turn1.outboundApi.asyncPush).toBe(true);
    await until(() => workingEvents.find((w) => w.turnId === turn1.turnId), 'agent.working event');

    // Verify async_push bot can download trigger attachments and upload turn outputs, while other bots get 403
    const ioSignal = AbortSignal.timeout(3000);
    const downloaded = await bot.downloadTurnAttachment(turn1.turnId, turn1.triggerMessage.id, reference, ioSignal);
    expect(await new Response(downloaded).text()).toBe('async-reference');
    await expect(otherBot.downloadTurnAttachment(turn1.turnId, turn1.triggerMessage.id, reference, ioSignal)).rejects.toThrow('403');
    const outputForm = new FormData();
    outputForm.set('file', new File(['async-output'], 'output.txt', { type: 'text/plain' }));
    const output = await bot.uploadFile(outputForm, { turnId: turn1.turnId, signal: ioSignal });
    await expect(otherBot.uploadFile(outputForm, { turnId: turn1.turnId, signal: ioSignal })).rejects.toThrow('403');

    // Verify ZERO empty placeholder rows exist in DB messages!
    const duringMessages = (await owner.getChannelMessages(channel.id, userId)).messages;
    expect(duringMessages.some((m) => m.senderId === provisioned.agent.id)).toBe(false);

    // Verify bootstrap snapshot includes activeWorkingTurns
    const bootDuring = await owner.bootstrap(userId);
    expect(bootDuring.activeWorkingTurns?.some((w) => w.turnId === turn1.turnId)).toBe(true);

    // 2. Bot reports progress -> updates ephemeral working turn, still ZERO DB placeholder rows
    await bot.sendBotProgress(turn1.turnId, {
      activeLabel: 'Running tool',
      toolCount: 1,
      steps: [{ id: 's1', kind: 'tool', label: 'dreamina-canvas', status: 'running' }],
    });
    await until(
      () => workingEvents.find((w) => w.turnId === turn1.turnId && w.progress?.toolCount === 1),
      'agent.working progress update',
    );
    expect((await owner.getChannelMessages(channel.id, userId)).messages.some((m) => m.senderId === provisioned.agent.id)).toBe(false);

    // 3. Bot completes turn -> clears working state (agent.idle) and pushes real message (message.created)
    const completed = await bot.completeBotTurn(turn1.turnId, {
      status: 'completed',
      content: 'Async reply delivered cleanly!',
      attachments: [output],
    });
    expect(completed.settled).toBe(true);
    expect(completed.message?.content).toBe('Async reply delivered cleanly!');
    expect(completed.message?.attachments).toEqual([output]);
    await until(() => idleEvents.find((e) => e.turnId === turn1.turnId), 'agent.idle after complete');
    await until(() => createdMessages.find((m) => m.id === turn1.turnId), 'message.created on complete');
    await expect(bot.downloadTurnAttachment(turn1.turnId, turn1.triggerMessage.id, reference, AbortSignal.timeout(3000))).rejects.toThrow('403');
    await expect(bot.uploadFile(outputForm, { turnId: turn1.turnId, signal: AbortSignal.timeout(3000) })).rejects.toThrow('403');

    // Replay is idempotent and does not duplicate messages
    const replay = await bot.completeBotTurn(turn1.turnId, {
      status: 'completed',
      content: 'Duplicate attempt',
    });
    expect(replay.settled).toBe(false);
    expect(replay.message?.content).toBe('Async reply delivered cleanly!');

    // 4. Silent empty completion -> clears working state and inserts ZERO blank messages
    await humanWs.sendMessage({
      messageId: crypto.randomUUID(),
      channelId: channel.id,
      senderId: userId,
      content: '@Async Bot silent turn',
      attachments: [],
    } as any);
    const turn2 = await until(() => turns[1], 'second async_push turn');
    await bot.completeBotTurn(turn2.turnId, { status: 'completed', content: '' });
    await until(() => idleEvents.find((e) => e.turnId === turn2.turnId), 'agent.idle after silent turn');
    const afterSilent = (await owner.getChannelMessages(channel.id, userId)).messages;
    expect(afterSilent.some((m) => m.id === turn2.turnId)).toBe(false);

    // 4b. Merged turns: two back-to-back triggers, only the later one completes -> earlier working turn is also cleared
    await humanWs.sendMessage({
      messageId: crypto.randomUUID(),
      channelId: channel.id,
      senderId: userId,
      content: '@Async Bot merged first',
      attachments: [],
    } as any);
    const mergedFirst = await until(() => turns[2], 'merged first turn');
    await humanWs.sendMessage({
      messageId: crypto.randomUUID(),
      channelId: channel.id,
      senderId: userId,
      content: '@Async Bot merged second',
      attachments: [],
    } as any);
    const mergedSecond = await until(() => turns[3], 'merged second turn');
    await bot.completeBotTurn(mergedSecond.turnId, {
      status: 'completed',
      content: 'Combined answer for merged first + second',
    });
    await until(() => idleEvents.find((e) => e.turnId === mergedSecond.turnId), 'agent.idle for merged second');
    await until(() => idleEvents.find((e) => e.turnId === mergedFirst.turnId), 'agent.idle auto-cleared for merged first');
    const bootAfterMerged = await owner.bootstrap(userId);
    expect(bootAfterMerged.activeWorkingTurns?.some((w) => w.turnId === mergedFirst.turnId)).toBe(false);

    // 4c. Bare @mention inherits attachments from the same author's immediately preceding message
    const mentionOnlyChannel = (await owner.createChannel({ name: 'async-bare-mention', createdByUserId: userId })).channel;
    await owner.provisionAgent({
      agentId: 'bot_async_push_1',
      name: 'Async Bot',
      adapterType: 'gateway',
      capabilities: ['progress_steps', 'async_push'],
      channelId: mentionOnlyChannel.id,
      autoReply: false,
    });
    const precedingForm = new FormData();
    precedingForm.set('file', new File(['preceding-image-bytes'], 'screenshot.png', { type: 'image/png' }));
    const precedingFile = await owner.uploadFile(precedingForm);
    const precedingMsgId = crypto.randomUUID();
    await humanWs.sendMessage({
      messageId: precedingMsgId,
      channelId: mentionOnlyChannel.id,
      senderId: userId,
      content: '看下这个，为什么没有外显到外面？',
      attachments: [precedingFile],
    } as any);
    await until(() => createdMessages.find((m) => m.id === precedingMsgId), 'preceding message created');
    expect(turns.length).toBe(4);

    await humanWs.sendMessage({
      messageId: crypto.randomUUID(),
      channelId: mentionOnlyChannel.id,
      senderId: userId,
      content: '@Async Bot',
      attachments: [],
    } as any);
    const bareMentionTurn = await until(() => turns[4], 'bare mention turn');
    expect(bareMentionTurn.triggerMessage.attachments).toEqual([
      { ...precedingFile, sourceMessageId: precedingMsgId, sourceIndex: 0 },
    ]);
    const inheritedStream = await bot.downloadTurnAttachment(
      bareMentionTurn.turnId,
      bareMentionTurn.triggerMessage.id,
      precedingFile,
      AbortSignal.timeout(3000),
    );
    expect(await new Response(inheritedStream).text()).toBe('preceding-image-bytes');
    await expect(
      otherBot.downloadTurnAttachment(
        bareMentionTurn.turnId,
        bareMentionTurn.triggerMessage.id,
        precedingFile,
        AbortSignal.timeout(3000),
      ),
    ).rejects.toThrow('403');

    // 5. Gateway disconnect mid-turn -> automatically emits agent.idle, ZERO stuck loading bubbles!
    await humanWs.sendMessage({
      messageId: crypto.randomUUID(),
      channelId: channel.id,
      senderId: userId,
      content: '@Async Bot crash mid turn',
      attachments: [],
    } as any);
    const turn3 = await until(() => turns[5], 'sixth async_push turn');
    await until(() => workingEvents.find((w) => w.turnId === turn3.turnId), 'agent.working for turn3');
    // A later channel answer may clear merged channel turns, but not a still-working thread.
    const threadId = turn1.turnId;
    await owner.updateChannelSettings(channel.id, { userId, replyMode: 'follow_source' });
    await humanWs.sendMessage({
      messageId: crypto.randomUUID(), channelId: channel.id, threadId, senderId: userId,
      content: '@Async Bot reply in thread', attachments: [],
    });
    const threadTurn = await until(() => turns[6], 'thread turn');
    await owner.updateChannelSettings(channel.id, { userId, replyMode: 'always_channel' });
    await humanWs.sendMessage({
      messageId: crypto.randomUUID(), channelId: channel.id, senderId: userId,
      content: '@Async Bot later channel answer', attachments: [],
    });
    const laterChannelTurn = await until(() => turns[7], 'later channel turn');
    await bot.completeBotTurn(laterChannelTurn.turnId, { status: 'completed', content: 'Channel answer' });
    expect((await owner.bootstrap(userId)).activeWorkingTurns?.some(t => t.turnId === threadTurn.turnId)).toBe(true);
    gateway.close();
    gateway = undefined;

    await until(() => idleEvents.find((e) => e.turnId === threadTurn.turnId), 'agent.idle on gateway disconnect');
    const bootAfterCrash = await owner.bootstrap(userId);
    expect(bootAfterCrash.activeWorkingTurns?.some((w) => w.turnId === threadTurn.turnId)).toBe(false);
    const afterCrash = (await owner.getChannelMessages(channel.id, userId)).messages;
    expect(afterCrash.some((m) => m.id === turn3.turnId)).toBe(false);

    // The bridge owns an accepted turn even when its socket and the server restart.
    humanWs.close();
    server.kill();
    await server.exited;
    server = startServer(dataDir, port);
    await waitForServer(server, baseUrl, dataDir);
    const restoredStream = await bot.downloadTurnAttachment(
      bareMentionTurn.turnId,
      bareMentionTurn.triggerMessage.id,
      precedingFile,
      AbortSignal.timeout(3000),
    );
    expect(await new Response(restoredStream).text()).toBe('preceding-image-bytes');
    await bot.completeBotTurn(bareMentionTurn.turnId, {
      status: 'completed',
      content: 'Saw the inherited screenshot!',
    });
    await expect(
      bot.downloadTurnAttachment(
        bareMentionTurn.turnId,
        bareMentionTurn.triggerMessage.id,
        precedingFile,
        AbortSignal.timeout(3000),
      ),
    ).rejects.toThrow('403');

    const other = await owner.provisionAgent({
      agentId: 'wrong-owner', name: 'Other Bot', channelId: channel.id,
      issueKey: true, keyScope: 'bot',
    });
    const unauthorized = await fetch(baseUrl + '/api/bot/messages/' + turn3.turnId + '/complete', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + other.apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'completed', content: 'Wrong agent' }),
    });
    expect(unauthorized.status).toBe(403);
    const receipt = { status: 'completed' as const, content: 'Recovered original reply' };
    const results = await Promise.all([bot.completeBotTurn(turn3.turnId, receipt), bot.completeBotTurn(turn3.turnId, receipt)]);
    expect(results.filter(result => result.settled)).toHaveLength(1);
    const delivered = (await owner.getChannelMessages(channel.id)).messages.filter(m => m.id === turn3.turnId);
    expect(delivered.map(m => m.content)).toEqual([receipt.content]);
    const silentReplay = await bot.completeBotTurn(turn2.turnId, { status: 'completed', content: 'Unexpected duplicate' });
    expect(silentReplay.settled).toBe(false);
    expect(silentReplay.message).toBeNull();
    await bot.completeBotTurn(threadTurn.turnId, { status: 'completed', content: 'Recovered thread reply' });
    const thread = await owner.getThread(channel.id, threadId);
    expect(thread.replies.find(m => m.id === threadTurn.turnId)?.threadId).toBe(threadId);
  } finally {
    humanWs?.close();
    gateway?.close();
    server.kill();
    await server.exited;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}, 90_000);
