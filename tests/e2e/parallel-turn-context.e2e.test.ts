import { expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveServerCommand, waitForServerHealth } from '../helpers/spawn-server';
import { BubaiClient } from '../../packages/chat-client/src';
import { startDirectBridge } from '../../packages/bot-adapters/src/runtimes/cli';
import { freePort } from './local-services';

async function until<T>(
  fn: () => Promise<T | undefined | false> | T | undefined | false,
  label: string,
  timeout = 15_000,
) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await Bun.sleep(40);
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

const fakeCliScript = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');

const args = process.argv.slice(2);
const prompt = fs.readFileSync(0, 'utf8');
const resumeIdx = args.indexOf('--resume');
const resumedSession = resumeIdx >= 0 ? args[resumeIdx + 1] : null;
const sessionId = resumedSession || ('sess-' + process.env.BUBAI_BOT_ID + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6));
const lines = prompt.trim().split('\\n');
const lastLine = lines.at(-1) || '';
const historyMatch = prompt.match(/<quoted_channel_history>\\n(\\[[\\s\\S]*?\\])\\n<\\/quoted_channel_history>/);
const parsedHistory = historyMatch ? JSON.parse(historyMatch[1]) : [];

const logFile = process.env.E2E_CAPTURE_LOG;
fs.appendFileSync(logFile, JSON.stringify({
  botId: process.env.BUBAI_BOT_ID,
  turnId: process.env.BUBAI_TURN_ID,
  threadId: process.env.BUBAI_THREAD_ID || null,
  resumedSession,
  sessionId,
  triggerLine: lastLine,
  history: parsedHistory,
}) + '\\n');

const emit = (v) => console.log(JSON.stringify(v));
emit({ type: 'system', session_id: sessionId });
emit({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Read' }] } });

// Keep 测试 1 and 测试 2 running long enough for overlap & queueing; 测试 3 finishes in 120ms
// (out-of-order, BEFORE 测试 2 finishes) to also verify parallel turns are never deleted as stale.
const delayMs = lastLine.includes('测试 1') ? 800 : lastLine.includes('测试 2') ? 1600 : 120;
setTimeout(() => {
  emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1' }] } });
  emit({
    type: 'result',
    subtype: 'success',
    result: '完成:' + lastLine.trim(),
    session_id: sessionId,
  });
}, delayMs);
`;

test('E2E: parallel in-flight hints, queued late history hydration, and thread resume incremental history', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-parallel-ctx-e2e-'));
  const stateDir = path.join(dir, 'state');
  const workDir = path.join(dir, 'work');
  const captureLog = path.join(dir, 'captures.jsonl');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });

  const cliBin = path.join(dir, 'claude');
  fs.writeFileSync(cliBin, fakeCliScript, { mode: 0o700 });

  const port = freePort();
  const serverUrl = `http://127.0.0.1:${port}`;
  const botToken = 'e2e-parallel-ctx-token';
  const serverCmd = resolveServerCommand();
  const server = Bun.spawn([serverCmd.command, ...serverCmd.args], {
    cwd: dir,
    env: {
      ...process.env,
      PORT: String(port),
      BUBAI_BIND_HOST: '127.0.0.1',
      DATABASE_URL: '',
      BOTMUX_DISABLED: 'true',
      BUBAI_AUTH_REQUIRED: 'false',
      BUBAI_STORAGE_DRIVER: 'local',
      BUBAI_UPLOAD_DIR: path.join(dir, 'uploads'),
      BUBAI_BOT_TOKEN: botToken,
      NODE_ENV: 'test',
    },
    stdout: Bun.file(path.join(dir, 'server.log')),
    stderr: Bun.file(path.join(dir, 'server.stderr')),
  });

  let bridge: Awaited<ReturnType<typeof startDirectBridge>> | undefined;
  try {
    await waitForServerHealth(serverUrl, 20_000);

    const ready = Promise.withResolvers<void>();
    process.env.E2E_CAPTURE_LOG = captureLog;
    bridge = await startDirectBridge(
      {
        stateDir,
        serverUrl,
        botToken,
        onReady() {
          ready.resolve();
        },
      },
      [
        {
          cliId: 'claude',
          externalId: 'e2e-agenta',
          name: 'agenta',
          executable: cliBin,
          workingDir: workDir,
          permissionMode: 'read-only',
          turnMode: 'parallel',
        },
        {
          cliId: 'claude',
          externalId: 'e2e-agentb',
          name: 'agentb',
          executable: cliBin,
          workingDir: workDir,
          permissionMode: 'read-only',
          turnMode: 'serial',
        },
      ],
      2, // Total local concurrency = 2, so 3rd concurrent turn queues and refreshes history on start!
    );
    await ready.promise;

    const client = new BubaiClient({ baseUrl: serverUrl, token: botToken });
    const userId = 'u-owner';
    const { channel } = await client.createChannel({ name: 'parallel-room', userId });
    await client.updateChannelSettings(channel.id, { userId, replyMode: 'always_channel' });
    const channelId = channel.id;

    let wsOpen = false;
    const queuedProgressSeen: string[] = [];
    const userWs = client.connectWebSocket({
      userId,
      onStateChange(state) {
        wsOpen = state === 'open';
      },
      onEvent(evt: any) {
        if (evt?.type === 'agent.working' && evt.payload?.progress?.activeLabel?.includes('排队中')) {
          queuedProgressSeen.push(evt.payload.progress.activeLabel);
        }
        if (evt?.type === 'message.updated' && evt.payload?.card?.progress?.activeLabel?.includes('排队中')) {
          queuedProgressSeen.push(evt.payload.card.progress.activeLabel);
        }
      },
    });
    await until(() => wsOpen, 'user websocket connected');

    const sendUserMsg = (content: string, threadId?: string) => {
      userWs.send({
        type: 'message.send',
        payload: {
          senderId: userId,
          channelId,
          content,
          ...(threadId ? { threadId } : {}),
        },
      });
    };

    try {
      // 1. Send @agenta 测试 1 -> takes slot 1 (runs ~700ms)
      sendUserMsg('@agenta 测试 1');
      await until(() => {
        if (!fs.existsSync(captureLog)) return false;
        const lines = fs.readFileSync(captureLog, 'utf8').trim().split('\n').filter(Boolean);
        return lines.length >= 1;
      }, 'agenta 测试 1 started');

      // 2. While 测试 1 is running, send @agenta 测试 2 -> takes slot 2 in parallel (runs ~1300ms)
      sendUserMsg('@agenta 测试 2');
      await until(() => {
        const lines = fs.readFileSync(captureLog, 'utf8').trim().split('\n').filter(Boolean);
        return lines.length >= 2;
      }, 'agenta 测试 2 started in parallel');

      // 3. While both of agenta's per-bot slots are busy, send @agenta 测试 3 -> queues until slot 1 finishes, then refreshes history!
      sendUserMsg('@agenta 测试 3');

      // Wait for all 3 replies to complete
      const settledMessages = await until(async () => {
        const { messages } = await client.getChannelMessages(channelId, { limit: 50 });
        const done = messages.filter((m) => m.senderRole === 'agent' && m.content.startsWith('完成:'));
        return done.length >= 3 ? messages : false;
      }, 'all 3 main channel turns completed');

      const captures = fs
        .readFileSync(captureLog, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l));

      const cap1 = captures.find((c) => c.triggerLine.includes('测试 1'));
      const cap2 = captures.find((c) => c.triggerLine.includes('测试 2'));
      const cap3 = captures.find((c) => c.triggerLine.includes('测试 3'));

      expect(cap1).toBeDefined();
      expect(cap2).toBeDefined();
      expect(cap3).toBeDefined();

      // Verify 1: 测试 2 runs in parallel with a fresh session and sees 测试 1 + in-flight placeholder
      expect(cap2.resumedSession).toBeNull();
      expect(cap2.history.some((h: any) => h.content.includes('测试 1') && h.role === 'human')).toBe(true);
      expect(
        cap2.history.some((h: any) => h.sender === 'agenta' && h.content.includes('正在处理') && h.content.includes('测试 1')),
      ).toBe(true);

      // Verify 2: 测试 3 queued behind slots 1 & 2, reported queued progress, and when slot 1 finished
      // refreshed history to receive 测试 1's COMPLETED reply + 测试 2's in-flight placeholder!
      expect(queuedProgressSeen.length).toBeGreaterThanOrEqual(1);
      expect(cap3.history.some((h: any) => h.sender === 'agenta' && h.content.includes('完成:@agenta 测试 1'))).toBe(true);
      expect(
        cap3.history.some((h: any) => h.sender === 'agenta' && h.content.includes('正在处理') && h.content.includes('测试 2')),
      ).toBe(true);

      // 4. Thread follow-up under 测试 1's reply card -> resumes cap1's session and uses incremental history
      await client.updateChannelSettings(channelId, { userId, replyMode: 'follow_source' });
      const reply1Msg = settledMessages.find((m) => m.senderRole === 'agent' && m.content.includes('完成:@agenta 测试 1'))!;
      expect(reply1Msg).toBeDefined();

      sendUserMsg('@agenta 追问 1', reply1Msg.id);
      await until(async () => {
        const { messages } = await client.getBotChannelMessages(channelId, { threadId: reply1Msg.id, limit: 20 });
        return messages.some((m) => m.senderRole === 'agent' && m.content.includes('完成:@agenta 追问 1'));
      }, 'thread follow-up 1 completed');

      // Another human comment in the thread without mentioning agenta
      sendUserMsg('补充一条背景信息', reply1Msg.id);
      await until(async () => {
        const { messages } = await client.getBotChannelMessages(channelId, { threadId: reply1Msg.id, limit: 20 });
        return messages.some((m) => m.content === '补充一条背景信息');
      }, 'background message saved');

      sendUserMsg('@agenta 追问 2', reply1Msg.id);
      await until(async () => {
        const { messages } = await client.getBotChannelMessages(channelId, { threadId: reply1Msg.id, limit: 20 });
        return messages.some((m) => m.senderRole === 'agent' && m.content.includes('完成:@agenta 追问 2'));
      }, 'thread follow-up 2 completed');

      const allCaptures = fs
        .readFileSync(captureLog, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l));
      const capFollow2 = allCaptures.find((c) => c.triggerLine.includes('追问 2'));
      expect(capFollow2).toBeDefined();
      expect(capFollow2.resumedSession).toBeTruthy();
      // Incremental history: should include the new comment & previous reply, NOT re-inject old 追问 1 trigger
      expect(capFollow2.history.some((h: any) => h.content === '补充一条背景信息')).toBe(true);
      expect(capFollow2.history.some((h: any) => h.role === 'human' && h.content.includes('@agenta 追问 1'))).toBe(false);

      console.log('\n=== E2E CAPTURED CONTEXTS ===');
      console.log('queuedProgressSeen:', JSON.stringify(queuedProgressSeen));
      for (const c of allCaptures) {
        console.log(
          JSON.stringify({
            trigger: c.triggerLine,
            botId: c.botId,
            threadId: c.threadId,
            resumedSession: c.resumedSession,
            history: c.history,
          }),
        );
      }
    } finally {
      userWs.close();
    }
  } finally {
    delete process.env.E2E_CAPTURE_LOG;
    bridge?.stop();
    server.kill();
    await server.exited;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
