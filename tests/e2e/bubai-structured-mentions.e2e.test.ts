import { registerTestUser } from './account-mailbox';
import { expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Slice } from '../../apps/web/node_modules/prosemirror-model';
import { EditorState } from '../../apps/web/node_modules/prosemirror-state';
import {
  BubaiClient,
  type BotTurnRequestedEvent,
  type ChatMessage,
  type MessageMention,
} from '../../packages/chat-client/src/index';
import {
  composerSchema,
  extractMentions,
  serializeDoc,
} from '../../apps/web/src/features/messages/ProseMirrorComposer';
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
      PORT: String(port),
      BETTER_AUTH_URL: `http://127.0.0.1:${port}`,
      BUBAI_AUTH_REQUIRED: 'true',
      BOTMUX_DISABLED: 'true',
      BUZZ_BOT_TOKEN: '',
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
    'structured-mentions@example.com',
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
    body: JSON.stringify({ name: 'Structured Mentions E2E', slug: 'structured-mentions-e2e' }),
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

test('composer mention lifecycle (add, delete, HTML copy/paste, plain-text paste) + server structured mention routing with duplicate-name bots', async () => {
  // Part 1: Verify ProseMirror composer add / delete / copy-paste mention preservation
  const botOfflineId = 'bot_dup_offline';
  const botOnlineAId = 'bot_dup_online_a';
  const botOnlineBId = 'bot_dup_online_b';

  // 1a. Add mention via composer node creation (same as insertMention)
  let state = EditorState.create({ schema: composerSchema });
  const mentionA = composerSchema.nodes.mention.create({
    id: botOnlineAId,
    label: 'Local AGY Direct',
    role: 'agent',
  });
  state = state.apply(state.tr.replaceWith(1, 1, [mentionA, composerSchema.text('\u00a0hello')]));
  expect(serializeDoc(state.doc)).toBe('@Local AGY Direct hello');
  expect(extractMentions(state.doc)).toEqual([
    { id: botOnlineAId, role: 'agent', name: 'Local AGY Direct' },
  ]);

  // 1b. Verify HTML DOM spec round-trip (toDOM -> parseDOM) preserves data-mention-id & data-mention-role
  const domSpec = composerSchema.nodes.mention.spec.toDOM!(mentionA) as [string, Record<string, string>, string];
  expect(domSpec[0]).toBe('span');
  expect(domSpec[1]['data-mention-id']).toBe(botOnlineAId);
  expect(domSpec[1]['data-mention-role']).toBe('agent');
  expect(domSpec[2]).toBe('@Local AGY Direct');
  const fakeEl = {
    getAttribute: (key: string) => domSpec[1][key] ?? null,
    textContent: domSpec[2],
  } as unknown as HTMLElement;
  const parsedAttrs = composerSchema.nodes.mention.spec.parseDOM![0]!.getAttrs!(fakeEl);
  expect(parsedAttrs).toEqual({ id: botOnlineAId, label: 'Local AGY Direct', role: 'agent' });

  // 1c. Copy Slice from composer and paste into a fresh composer (must preserve exact mention ID!)
  const copiedSlice: Slice = state.doc.slice(1, state.doc.content.size - 1);
  let pastedState = EditorState.create({ schema: composerSchema });
  pastedState = pastedState.apply(pastedState.tr.replace(1, 1, copiedSlice));
  const pastedDoc = pastedState.doc;
  expect(serializeDoc(pastedDoc)).toBe('@Local AGY Direct hello');
  expect(extractMentions(pastedDoc)).toEqual([
    { id: botOnlineAId, role: 'agent', name: 'Local AGY Direct' },
  ]);

  // 1d. Plain-text clipboard serialization via leafText produces "@Local AGY Direct"
  expect(state.doc.textBetween(0, state.doc.content.size, '\n')).toBe('@Local AGY Direct\u00a0hello');

  // 1e. Delete the atomic mention node (Backspace/Delete) -> mention ID is completely removed
  const deletedState = state.apply(state.tr.delete(1, 2));
  expect(serializeDoc(deletedState.doc).trim()).toBe('hello');
  expect(extractMentions(deletedState.doc)).toEqual([]);

  // Part 2: Real server E2E with 3 same-name bots (1 offline + 2 online)
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bubai-structured-mentions-'));
  const port = findFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const server = startServer(dataDir, port);
  let gwA: ReturnType<BubaiClient['connectBotGateway']> | undefined;
  let gwB: ReturnType<BubaiClient['connectBotGateway']> | undefined;
  let humanWs: ReturnType<BubaiClient['connectWebSocket']> | undefined;

  try {
    await waitForServer(server, baseUrl, dataDir);
    const { owner, userId } = await signUpOwner(baseUrl, dataDir);
    const channel = (await owner.createChannel({ name: 'mentions-room', createdByUserId: userId })).channel;

    // Provision 3 bots with the EXACT same display name "Local AGY Direct":
    // - botOffline: never connects (offline)
    // - botOnlineA: connects (online)
    // - botOnlineB: connects (online)
    await owner.provisionAgent({
      agentId: botOfflineId,
      name: 'Local AGY Direct',
      adapterType: 'gateway',
      capabilities: ['progress_steps', 'async_push'],
      channelId: channel.id,
      autoReply: false,
      issueKey: true,
      keyScope: 'bot',
    });
    const provA = await owner.provisionAgent({
      agentId: botOnlineAId,
      name: 'Local AGY Direct',
      adapterType: 'gateway',
      capabilities: ['progress_steps', 'async_push'],
      channelId: channel.id,
      autoReply: false,
      issueKey: true,
      keyScope: 'bot',
    });
    const provB = await owner.provisionAgent({
      agentId: botOnlineBId,
      name: 'Local AGY Direct',
      adapterType: 'gateway',
      capabilities: ['progress_steps', 'async_push'],
      channelId: channel.id,
      autoReply: false,
      issueKey: true,
      keyScope: 'bot',
    });

    const botA = new BubaiClient({ baseUrl, token: provA.apiKey });
    const botB = new BubaiClient({ baseUrl, token: provB.apiKey });
    const turnsA: BotTurnRequestedEvent[] = [];
    const turnsB: BotTurnRequestedEvent[] = [];
    let readyA = false;
    let readyB = false;

    gwA = botA.connectBotGateway({
      agents: [{ id: botOnlineAId, name: 'Local AGY Direct', capabilities: ['progress_steps', 'async_push'] }],
      onWelcome: () => { readyA = true; },
      onTurnRequested: (evt) => { turnsA.push(evt); },
    });
    gwB = botB.connectBotGateway({
      agents: [{ id: botOnlineBId, name: 'Local AGY Direct', capabilities: ['progress_steps', 'async_push'] }],
      onWelcome: () => { readyB = true; },
      onTurnRequested: (evt) => { turnsB.push(evt); },
    });
    await until(() => (readyA && readyB ? true : undefined), 'both online gateways ready');

    const createdMessages: ChatMessage[] = [];
    let wsOpen = false;
    humanWs = owner.connectWebSocket({
      userId,
      onStateChange: (s) => { if (s === 'open') wsOpen = true; },
      onEvent: (evt) => {
        if (evt.type === 'message.created') createdMessages.push(evt.payload);
      },
    });
    await until(() => (wsOpen ? true : undefined), 'human websocket open');

    // 2a. Send the pasted composer payload (structured mention -> botOnlineAId only!)
    const pastedMentions: MessageMention[] = extractMentions(pastedDoc);
    await humanWs.sendMessage({
      messageId: crypto.randomUUID(),
      channelId: channel.id,
      senderId: userId,
      content: serializeDoc(pastedDoc),
      attachments: [],
      mentions: pastedMentions,
    });

    const turnA1 = await until(() => turnsA[0], 'botOnlineA receives structured mention turn');
    await Bun.sleep(250);
    // Neither the second online same-name bot nor the offline same-name bot should be dispatched!
    expect(turnsB).toHaveLength(0);
    expect(createdMessages.some((m) => m.senderId === botOfflineId)).toBe(false);
    await botA.completeBotTurn(turnA1.turnId, { status: 'completed', content: 'Handled by A only' });

    // 2b. Send after deleting the mention in composer -> NO bot is dispatched
    await humanWs.sendMessage({
      messageId: crypto.randomUUID(),
      channelId: channel.id,
      senderId: userId,
      content: serializeDoc(deletedState.doc).trim(),
      attachments: [],
      mentions: extractMentions(deletedState.doc),
    });
    await Bun.sleep(250);
    expect(turnsA).toHaveLength(1);
    expect(turnsB).toHaveLength(0);

    // 2c. Plain-text fallback (no structured mentions): disconnect botOnlineB so only botOnlineA is online
    gwB.close();
    gwB = undefined;
    await Bun.sleep(200);
    await humanWs.sendMessage({
      messageId: crypto.randomUUID(),
      channelId: channel.id,
      senderId: userId,
      content: '@Local AGY Direct plain text fallback',
      attachments: [],
    });
    const turnA2 = await until(() => turnsA[1], 'botOnlineA receives plain-text fallback turn');
    await Bun.sleep(250);
    // Offline same-name bots must NOT produce a dispatch_failed card when an online instance exists!
    expect(createdMessages.some((m) => m.senderId === botOfflineId || m.senderId === botOnlineBId)).toBe(false);
    await botA.completeBotTurn(turnA2.turnId, { status: 'completed', content: 'Fallback handled by online A' });
  } finally {
    humanWs?.close();
    gwA?.close();
    gwB?.close();
    server.kill();
    await server.exited;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}, 90_000);
