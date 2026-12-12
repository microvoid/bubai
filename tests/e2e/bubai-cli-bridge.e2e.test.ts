import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type TriggerRequest, validateTriggerRequest } from '../../packages/bot-adapters/src/runtimes/botmux/client/index.ts';
import { BubaiClient, type ChatMessage, type MessageAttachment } from '../../packages/chat-client/src/index.ts';
import { resolveServerCommand } from '../helpers/spawn-server';
import { freePort } from './local-services';

const SERVER_CMD = resolveServerCommand();
const CLI_ENTRY = path.resolve(import.meta.dir, '../../apps/cli/src/index.ts');
const BOT_ID = 'e2e_botmux_agent_1';
const ANTIGRAVITY_BOT_ID = 'e2e_antigravity_agent';

async function waitForHttp(
  url: string,
  timeoutMs = 20_000,
  proc?: ChildProcess | null,
  getStderr?: () => string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (proc && proc.exitCode !== null) {
      throw new Error(
        `Server exited prematurely (code=${proc.exitCode}) before ${url} became ready: ${getStderr?.().slice(-2000) ?? ''}`,
      );
    }
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // server starting
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

async function waitForCondition<T>(
  fn: () => Promise<T | null | undefined | false>,
  label: string,
  timeoutMs = 15_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

async function runCli(args: string[], env: Record<string, string>): Promise<{
  code: number;
  stdout: string;
  stderr: string;
}> {
  const outFile = path.join(os.tmpdir(), `bubai-cli-out-${Date.now()}-${Math.random().toString(36).slice(2)}.log`);
  const errFile = path.join(os.tmpdir(), `bubai-cli-err-${Date.now()}-${Math.random().toString(36).slice(2)}.log`);
  try {
    const proc = Bun.spawn([process.execPath, CLI_ENTRY, ...args], {
      env: { ...process.env, ...env },
      stdout: Bun.file(outFile),
      stderr: Bun.file(errFile),
    });
    const code = await proc.exited;
    const stdout = fs.existsSync(outFile) ? fs.readFileSync(outFile, 'utf8') : '';
    const stderr = fs.existsSync(errFile) ? fs.readFileSync(errFile, 'utf8') : '';
    return { code, stdout, stderr };
  } finally {
    if (fs.existsSync(outFile)) fs.rmSync(outFile, { force: true });
    if (fs.existsSync(errFile)) fs.rmSync(errFile, { force: true });
  }
}

describe('E2E: BubaiCLI + Unified SDK + AgentUser + Botmux Bridge', () => {
  const serverPort = freePort();
  const serverUrl = `http://127.0.0.1:${serverPort}`;
  let tmpDataDir: string;
  let tmpConfigDir: string;
  let serverProc: ChildProcess | null = null;
  let fakeBotmux: ReturnType<typeof Bun.serve> | null = null;
  let fakeBotmuxUrl = '';
  let bridgeProc: ReturnType<typeof Bun.spawn> | null = null;

  const triggerRecords: Array<{
    triggerId: string;
    sessionId: string;
    prompt: string;
    request: TriggerRequest;
    key?: string;
  }> = [];
  const triggerRequests: Array<{ prompt: string; request: TriggerRequest }> = [];
  const polledTriggerIds = new Set<string>();
  const runningPrompts = new Set<string>();
  const heldTriggerAcks = new Map<string, Promise<void>>();
  const nextTriggerError = new Map<string, { errorCode: string; error: string }>();
  let legacyBotmux = false;

  function launchBridge(channelId: string, configDir = tmpConfigDir, botId = BOT_ID) {
    bridgeProc = Bun.spawn(
      [
        process.execPath,
        CLI_ENTRY,
        'bridge',
        'botmux',
        '--server',
        serverUrl,
        '--token',
        'e2e-cli-secret-token',
        '--botmux',
        fakeBotmuxUrl,
        '--botmux-token',
        'fake-e2e-botmux-token',
        '--bots',
        botId,
        '--channel',
        channelId,
        '--auto-reply',
        '--poll-ms',
        '100',
      ],
      {
        env: { ...process.env, HOME: configDir, BUBAI_CONFIG_DIR: configDir },
        stdout: Bun.file(path.join(configDir, 'bridge-out.log')),
        stderr: Bun.file(path.join(configDir, 'bridge-err.log')),
      },
    );
  }

  async function stopBridge(signal: NodeJS.Signals = 'SIGTERM') {
    if (!bridgeProc) return;
    const proc = bridgeProc;
    bridgeProc = null;
    proc.kill(signal);
    await proc.exited;
  }

  function waitForBridge(sdk: BubaiClient, status: 'online' | 'offline', botId = BOT_ID) {
    return waitForCondition(async () => {
      const boot = await sdk.bootstrap('u-owner');
      return boot.participants.find((p) => p.role === 'agent' && p.id === botId && p.status === status);
    }, `Botmux AgentUser ${status}`);
  }

  function waitForWorkingTurn(sdk: BubaiClient, channelId: string) {
    return waitForCondition(async () => {
      const snapshot = await sdk.bootstrap('u-owner');
      const active = snapshot.activeWorkingTurns?.find(turn => turn.channelId === channelId);
      if (active) return active;
      const { messages } = await sdk.getChannelMessages(channelId);
      const running = messages.find(m => m.card?.status === 'running');
      if (!running) return undefined;
      return {
        turnId: running.id,
        channelId: running.channelId,
        threadId: running.threadId,
        botId: running.senderId,
        botName: running.senderName || running.senderId,
        startedAt: running.createdAt,
        phase: 'thinking' as const,
        progress: running.card?.progress,
      };
    }, 'Botmux working turn');
  }

  function waitForReply(
    sdk: BubaiClient,
    channelId: string,
    status: 'completed' | 'failed',
    messageId?: string,
  ) {
    return waitForCondition(async () => {
      const { messages } = await sdk.getChannelMessages(channelId);
      return messages.find(
        (m) => m.senderRole === 'agent' && m.card?.status === status &&
          (messageId === undefined || m.id === messageId),
      );
    }, `Botmux reply ${status}`);
  }

  async function withRecoveryBridge(
    name: string,
    run: (fixture: {
      sdk: BubaiClient;
      channelId: string;
      homeDir: string;
      send: (content: string, threadId?: string, attachments?: MessageAttachment[]) => void;
      relaunch: () => void;
    }) => Promise<void>,
    botId = BOT_ID,
  ) {
    const sdk = new BubaiClient({ baseUrl: serverUrl });
    const { channel } = await sdk.createChannel({ name, userId: 'u-owner' });
    const configDir = fs.mkdtempSync(path.join(tmpConfigDir, 'bridge-recovery-'));
    const relaunch = () => launchBridge(channel.id, configDir, botId);
    let humanWsOpen = false;
    const humanWs = sdk.connectWebSocket({
      userId: 'u-owner',
      onStateChange: (state) => { humanWsOpen = state === 'open'; },
    });
    const send = (content: string, threadId?: string, attachments?: MessageAttachment[]) => {
      expect(humanWs.send({
        type: 'message.send',
        payload: { channelId: channel.id, senderId: 'u-owner', content, threadId, attachments },
      })).toBe(true);
    };

    try {
      relaunch();
      await waitForBridge(sdk, 'online', botId);
      await waitForCondition(async () => humanWsOpen, 'Human WebSocket open');
      await run({ sdk, channelId: channel.id, homeDir: configDir, send, relaunch });
    } finally {
      humanWs.close();
      await stopBridge();
      await waitForBridge(sdk, 'offline', botId);
    }
  }

  beforeAll(async () => {
    tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bubai-cli-e2e-db-'));
    tmpConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bubai-cli-e2e-cfg-'));

    // 1. Start lightweight Fake Botmux Daemon (simulates local Botmux)
    fakeBotmux = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === '/api/bots') {
          return Response.json({
            bots: [
              {
                larkAppId: BOT_ID,
                botName: 'E2E Botmux Agent',
                cliId: 'claude',
                online: true,
                workingDir: '/tmp/e2e-botmux-repo',
              },
              {
                larkAppId: ANTIGRAVITY_BOT_ID,
                botName: 'E2E Antigravity Agent',
                cliId: 'antigravity',
                online: true,
                workingDir: '/tmp/e2e-botmux-repo',
              },
            ],
          });
        }
        if (url.pathname === '/api/sessions' && req.method === 'GET') {
          const sessions = triggerRecords
            .filter((record) => record.request.target.botId === ANTIGRAVITY_BOT_ID)
            .map((record) => ({
              sessionId: record.sessionId,
              larkAppId: ANTIGRAVITY_BOT_ID,
              cliId: 'antigravity',
              status: 'idle',
              backendType: 'tmux',
              queued: false,
              tuiPromptActive: false,
            }));
          return Response.json({ sessions });
        }
        if (url.pathname === '/api/trigger' && req.method === 'POST') {
          const request = (await req.json()) as TriggerRequest;
          const { idempotencyKey, turnIdempotencyKey, dryRun } = request.options ?? {};
          if (dryRun) {
            if (!legacyBotmux) {
              const validation = validateTriggerRequest(request);
              if (!validation.ok) return Response.json(validation.body, { status: validation.status });
            }
            return Response.json({ ok: true, action: 'dry_run' });
          }

          const botId = request.target.botId || BOT_ID;
          const prompt = (request.envelope.payload as { message?: string } | undefined)?.message || '';
          triggerRequests.push({ prompt, request });
          const rejection = nextTriggerError.get(prompt);
          if (rejection) {
            nextTriggerError.delete(prompt);
            return Response.json({ ok: false, ...rejection }, { status: 500 });
          }
          const key = turnIdempotencyKey
            ? JSON.stringify([botId, request.target.sessionId, turnIdempotencyKey])
            : idempotencyKey ? JSON.stringify([botId, idempotencyKey]) : undefined;
          let record = !legacyBotmux && key ? triggerRecords.find((turn) => turn.key === key) : undefined;
          if (record && !Bun.deepEquals(record.request, request)) {
            return Response.json({ ok: false, errorCode: 'idempotency_conflict' }, { status: 409 });
          }
          if (!record) {
            record = {
              triggerId: `trg_e2e_${triggerRecords.length + 1}`,
              sessionId: request.target.sessionId || `sess_e2e_${triggerRecords.length + 1}`,
              prompt,
              request,
              key,
            };
            triggerRecords.push(record);
            await heldTriggerAcks.get(prompt);
          }
          return Response.json({
            ok: true,
            accepted: true,
            triggerId: record.triggerId,
            target: { sessionId: record.sessionId, larkAppId: botId },
          });
        }
        const pollMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/trigger-result$/);
        if (pollMatch && req.method === 'GET') {
          const [, sessionId] = pollMatch;
          const triggerId = url.searchParams.get('triggerId') || '';
          const rec = triggerRecords.find(
            (r) => r.sessionId === sessionId && (!triggerId || r.triggerId === triggerId),
          );
          if (!rec) {
            return Response.json({ ok: false, error: 'unknown_session' }, { status: 404 });
          }
          polledTriggerIds.add(rec.triggerId);
          if (runningPrompts.has(rec.prompt)) {
            return Response.json({ ok: true, state: 'running', triggerId: rec.triggerId });
          }
          return Response.json({
            ok: true,
            state: 'completed',
            triggerId: rec.triggerId,
            output: {
              content: `Botmux reply to: ${rec.prompt}`,
            },
          });
        }
        return Response.json({ ok: true });
      },
    });
    fakeBotmuxUrl = `http://127.0.0.1:${fakeBotmux.port}`;

    // 2. Start real BubAI Server with BOTMUX_DISABLED=true (zero direct Botmux coupling!)
    let serverStderr = '';
    serverProc = spawn(SERVER_CMD.command, SERVER_CMD.args, {
      cwd: tmpDataDir,
      env: {
        ...process.env,
        DATABASE_URL: '',
        S3_BUCKET: '',
        UPLOAD_DIR: path.join(tmpDataDir, 'uploads'),
        PORT: String(serverPort),
        BUBAI_BIND_HOST: '127.0.0.1',
        BOTMUX_DISABLED: 'true',
        BUBAI_AUTH_REQUIRED: 'false',
        BUBAI_BOT_TOKEN: 'e2e-cli-secret-token',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    serverProc.stderr?.on('data', (chunk) => {
      serverStderr += String(chunk);
    });

    await waitForHttp(`${serverUrl}/healthz`, 75_000, serverProc, () => serverStderr);
  }, 90_000);

  afterAll(async () => {
    await stopBridge();
    if (serverProc) {
      serverProc.kill('SIGTERM');
      serverProc = null;
    }
    if (fakeBotmux) {
      fakeBotmux.stop(true);
      fakeBotmux = null;
    }
    if (tmpDataDir) fs.rmSync(tmpDataDir, { recursive: true, force: true });
    if (tmpConfigDir) fs.rmSync(tmpConfigDir, { recursive: true, force: true });
  });

  test('start keeps the bridge online after CLI exit and stop releases it', async () => {
    const env = {
      BUBAI_CONFIG_DIR: tmpConfigDir,
      BUBAI_URL: serverUrl,
      BUBAI_TOKEN: 'e2e-cli-secret-token',
      BOTMUX_ENDPOINT: fakeBotmuxUrl,
      BOTMUX_TOKEN: 'fake-e2e-botmux-token',
    };
    const start = ['start', '--bots', BOT_ID];
    try {
      const invalid = await runCli(['start', '--bots', 'missing-bot'], env);
      expect(invalid.code).toBe(1);
      expect(invalid.stderr).toContain('Botmux bot IDs not found');
      const results = await Promise.all([runCli(start, env), runCli(start, env)]);
      for (const result of results) expect(result.code).toBe(0);
      const status = JSON.parse((await runCli(['status', '--json'], env)).stdout);
      expect(status.bridge.state).toBe('online');
      expect(status.bridge.online).toBe(1);
      const repeat = await runCli(start, env);
      expect(repeat.stdout).toContain(String(status.bridge.pid));
    } finally {
      expect((await runCli(['stop'], env)).code).toBe(0);
    }
    expect(JSON.parse((await runCli(['status', '--json'], env)).stdout).bridge).toBeNull();
  }, 30_000);

  test('1. CLI provisions AgentUser idempotently and joins a Channel', async () => {
    const sdk = new BubaiClient({ baseUrl: serverUrl });
    const { channel } = await sdk.createChannel({
      name: 'cli-e2e-room',
      topic: 'BubaiCLI E2E verification channel',
      userId: 'u-owner',
    });

    const cliEnv = {
      BUBAI_CONFIG_DIR: tmpConfigDir,
      BUBAI_URL: serverUrl,
      BUBAI_TOKEN: 'e2e-cli-secret-token',
    };

    // First create via CLI
    const first = await runCli(
      [
        'agent',
        'create',
        '--name',
        'CLI Standalone Bot',
        '--external-id',
        'ext-standalone-1',
        '--channel',
        channel.id,
        '--json',
      ],
      cliEnv,
    );
    if (first.code !== 0 || !first.stdout.trim()) {
      throw new Error(`CLI create failed: code=${first.code} stdout=${JSON.stringify(first.stdout)} stderr=${JSON.stringify(first.stderr)}`);
    }
    expect(first.code).toBe(0);
    const firstJson = JSON.parse(first.stdout) as {
      ok: boolean;
      created: boolean;
      agent: { id: string; name: string; status: string };
      channelId: string;
    };
    expect(firstJson.ok).toBe(true);
    expect(firstJson.created).toBe(true);
    expect(firstJson.channelId).toBe(channel.id);

    // Second create with same externalId must be idempotent (created: false, same id)
    const second = await runCli(
      [
        'agent',
        'create',
        '--name',
        'CLI Standalone Bot',
        '--external-id',
        'ext-standalone-1',
        '--channel',
        channel.id,
        '--json',
      ],
      cliEnv,
    );
    expect(second.code).toBe(0);
    const secondJson = JSON.parse(second.stdout) as {
      ok: boolean;
      created: boolean;
      agent: { id: string };
    };
    expect(secondJson.created).toBe(false);
    expect(secondJson.agent.id).toBe(firstJson.agent.id);

    // Verify CLI can send a message as this AgentUser into the joined channel
    const sent = await runCli(
      [
        'chat',
        'send',
        '--channel',
        channel.id,
        '--bot',
        firstJson.agent.id,
        '--text',
        'Hello from BubaiCLI SDK!',
      ],
      cliEnv,
    );
    expect(sent.code).toBe(0);
    const { messages } = await sdk.getChannelMessages(channel.id);
    expect(messages.some((m) => m.content === 'Hello from BubaiCLI SDK!' && m.senderId === firstJson.agent.id)).toBe(true);
  });

  test('2 & 3. bubai bridge botmux connects via /ws/bot, handles @mention and autoReply end-to-end', async () => {
    const sdk = new BubaiClient({ baseUrl: serverUrl });
    const { channel } = await sdk.createChannel({
      name: 'cli-bridge-room',
      topic: 'Live Botmux bridge test',
      userId: 'u-owner',
    });

    // Launch real `bubai bridge botmux` subprocess joining `cli-bridge-room` with autoReply
    launchBridge(channel.id);

    // Wait for AgentUser to appear online in BubAI
    const onlineAgent = await waitForBridge(sdk, 'online');
    expect(onlineAgent.name).toBe('E2E Botmux Agent');

    // Connect as Human via the SAME unified BubaiClient SDK (`/ws`)
    const receivedUpdates: ChatMessage[] = [];
    let humanWsOpen = false;
    const humanWs = sdk.connectWebSocket({
      userId: 'u-owner',
      onStateChange: (state) => {
        if (state === 'open') humanWsOpen = true;
      },
      onEvent: (evt) => {
        if (evt.type === 'message.created' || evt.type === 'message.updated') {
          receivedUpdates.push(evt.payload);
        }
      },
    });

    try {
      await waitForCondition(async () => humanWsOpen, 'Human WebSocket open');

      // Case 2: Human sends @mention message
      humanWs.send({
        type: 'message.send',
        payload: {
          channelId: channel.id,
          senderId: 'u-owner',
          content: '@E2E Botmux Agent ping via mention',
        },
      });

      const mentionReply = await waitForCondition(async () => {
        const { messages } = await sdk.getChannelMessages(channel.id);
        return messages.find(
          (m) =>
            m.senderRole === 'agent' &&
            m.senderId === 'e2e_botmux_agent_1' &&
            m.card?.status === 'completed' &&
            m.content.includes('Botmux reply to: @E2E Botmux Agent ping via mention'),
        );
      }, 'Completed Botmux reply to @mention');
      expect(mentionReply.adapterMeta?.adapter).toBe('bubai-cli-botmux');

      // Case 3: Human sends plain message (no @mention) -> autoReply triggers without loop
      const triggerCountBefore = triggerRecords.length;
      humanWs.send({
        type: 'message.send',
        payload: {
          channelId: channel.id,
          senderId: 'u-owner',
          content: 'plain auto-reply message',
        },
      });

      const autoReplyMsg = await waitForCondition(async () => {
        const { messages } = await sdk.getChannelMessages(channel.id);
        return messages.find(
          (m) =>
            m.senderRole === 'agent' &&
            m.senderId === 'e2e_botmux_agent_1' &&
            m.card?.status === 'completed' &&
            m.content.includes('Botmux reply to: plain auto-reply message'),
        );
      }, 'Completed Botmux autoReply');
      expect(autoReplyMsg.content).toBe('Botmux reply to: plain auto-reply message');

      // Wait briefly and verify no bot-to-bot self-loop occurred
      await new Promise((r) => setTimeout(r, 300));
      expect(triggerRecords.length).toBe(triggerCountBefore + 1);
      expect(receivedUpdates.length).toBeGreaterThan(0);

      // Case 4: Kill BubaiCLI bridge -> AgentUser stays in BubAI as offline (does NOT vanish)
      await stopBridge();
      const offlineAgent = await waitForBridge(sdk, 'offline');
      expect(offlineAgent.name).toBe('E2E Botmux Agent');

      // Sending @mention while offline produces a clean dispatch_failed card instead of hanging
      humanWs.send({
        type: 'message.send',
        payload: {
          channelId: channel.id,
          senderId: 'u-owner',
          content: '@E2E Botmux Agent are you there?',
        },
      });

      const failedCard = await waitForCondition(async () => {
        const { messages } = await sdk.getChannelMessages(channel.id);
        return messages.find(
          (m) =>
            m.senderRole === 'agent' &&
            m.senderId === 'e2e_botmux_agent_1' &&
            m.card?.status === 'dispatch_failed',
        );
      }, 'Clean dispatch_failed card when offline');
      expect(failedCard.content).toContain('离线');
    } finally {
      humanWs.close();
    }
  });

  test('a retry in a failed reply thread includes the exact original request', async () => {
    await withRecoveryBridge('thread-retry-origin', async ({ sdk, channelId, send, relaunch }) => {
      await stopBridge();
      await waitForBridge(sdk, 'offline');
      const original = '@E2E Botmux Agent compare both mobile scroll views';
      send(original);
      const failedCard = await waitForCondition(async () => {
        const { messages } = await sdk.getChannelMessages(channelId);
        return messages.find(m => m.card?.status === 'dispatch_failed');
      }, 'failed root card for the original request');

      const unrelated = '@E2E Botmux Agent rename the unrelated workspace';
      send(unrelated);
      await waitForCondition(async () => {
        const { messages } = await sdk.getChannelMessages(channelId);
        return messages.filter(m => m.card?.status === 'dispatch_failed').length === 2;
      }, 'second failed root card');
      relaunch();
      await waitForBridge(sdk, 'online');
      const retry = '@E2E Botmux Agent retry that request';
      send(retry, failedCard.id);
      const record = await waitForCondition(async () => triggerRecords.find(turn => turn.prompt === retry), 'retry received by Botmux');
      const { conversation } = record.request.envelope.payload as {
        conversation: { messages: Array<{ role: string; content: string }> };
      };
      expect(conversation.messages.map(({ role, content }) => ({ role, content }))).toEqual([
        { role: 'human', content: original },
        { role: 'agent', content: failedCard.content },
      ]);
    });
  });

  test('a bare mention carries the preceding request and its recording into a retry thread', async () => {
    await withRecoveryBridge('thread-retry-recording', async ({ sdk, channelId, send, relaunch }) => {
      await sdk.upsertChannelMember(channelId, { agentId: BOT_ID, autoReply: false });
      await stopBridge();
      await waitForBridge(sdk, 'offline');
      const data = new FormData();
      const bytes = new Uint8Array([0, 1, 2, 3]);
      data.append('file', new Blob([bytes], { type: 'video/mp4' }), 'scroll.mp4');
      data.append('channelId', channelId);
      const file = await sdk.uploadFile(data);
      const request = '请根据录屏复现 H5 滚动问题';
      send(request, undefined, [file]);
      await waitForCondition(async () => (await sdk.getChannelMessages(channelId)).messages.some(m => m.content === request), 'request saved');
      send('@E2E Botmux Agent');
      const failedCard = await waitForCondition(async () =>
        (await sdk.getChannelMessages(channelId)).messages.find(m => m.card?.status === 'dispatch_failed'), 'bare mention failed');
      relaunch();
      await waitForBridge(sdk, 'online');
      const retry = '@E2E Botmux Agent 重试一下';
      send(retry, failedCard.id);
      const record = await waitForCondition(async () => triggerRecords.find(turn => turn.prompt === retry), 'retry with recording');
      const { conversation } = record.request.envelope.payload as {
        conversation: {
          messages: Array<{
            role: string;
            content: string;
            attachments?: Array<{ id: string; name: string; mimeType: string; url: string }>;
          }>;
        };
      };
      const sourceMsg = conversation.messages.find(m => m.role === 'human');
      expect(sourceMsg?.content).toContain(request);
      expect(sourceMsg?.content).not.toContain('/api/uploads/');
      expect(sourceMsg?.attachments).toEqual([
        expect.objectContaining({ id: file.id, name: 'scroll.mp4', mimeType: 'video/mp4', url: file.url }),
      ]);
      const download = await fetch(new URL(file.url, serverUrl));
      expect(download.status).toBe(200);
      expect(new Uint8Array(await download.arrayBuffer())).toEqual(bytes);
    });
  });

  test('restarts the bridge and fills the original reply without reposting an accepted turn', async () => {
    await withRecoveryBridge('cli-bridge-recover-accepted', async ({ sdk, channelId, homeDir, send, relaunch }) => {
      const prompt = 'finish this running turn while the bridge is offline';
      runningPrompts.add(prompt);
      try {
        send(prompt);
        const workingTurn = await waitForWorkingTurn(sdk, channelId);
        const turn = await waitForCondition(
          async () => triggerRecords.find((record) => record.prompt === prompt),
          'Botmux accepted the turn',
        );
        await waitForCondition(async () => polledTriggerIds.has(turn.triggerId), 'Botmux replied running');

        await stopBridge('SIGINT');
        await waitForBridge(sdk, 'offline');
        const journalDir = path.join(homeDir, 'bridge-turns');
        const [scope] = fs.readdirSync(journalDir);
        const [entry] = fs.readdirSync(path.join(journalDir, scope!));
        const file = path.join(journalDir, scope!, entry!);
        const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
        expect(saved.deadline).toBeUndefined();
        // Simulate an upgraded bridge recovering a still-running, hour-old turn.
        saved.acceptedAt = saved.createdAt = Date.now() - 60 * 60_000;
        saved.deadline = saved.createdAt + 30 * 60_000;
        fs.writeFileSync(file, JSON.stringify(saved));
        polledTriggerIds.delete(turn.triggerId);
        relaunch();
        await waitForCondition(async () => polledTriggerIds.has(turn.triggerId), 'resumed polling');
        await new Promise((resolve) => setTimeout(resolve, 600));
        runningPrompts.delete(prompt);

        const completed = await waitForReply(sdk, channelId, 'completed', workingTurn.turnId);
        expect(completed.content).toBe(`Botmux reply to: ${prompt}`);
        expect(completed.adapterMeta?.triggerId).toBe(turn.triggerId);
        expect(triggerRequests.filter((attempt) => attempt.prompt === prompt)).toHaveLength(1);
      } finally {
        runningPrompts.delete(prompt);
      }
    });
  });

  test('fills the original Antigravity reply from its local transcript while Botmux still reports running', async () => {
    await withRecoveryBridge('cli-bridge-antigravity-result', async ({ sdk, channelId, homeDir, send }) => {
      const prompt = 'return an answer through the local Antigravity transcript';
      const answer = 'Verified local Antigravity answer';
      runningPrompts.add(prompt);
      try {
        send(prompt);
        const workingTurn = await waitForWorkingTurn(sdk, channelId);
        expect(workingTurn.botId).toBe(ANTIGRAVITY_BOT_ID);
        const turn = await waitForCondition(
          async () => triggerRecords.find((record) => record.prompt === prompt),
          'Botmux accepted the Antigravity turn',
        );
        await waitForCondition(async () => polledTriggerIds.has(turn.triggerId), 'Botmux still reports running');

        const createdAt = new Date().toISOString();
        function transcriptTurn(messageId: string, content: string) {
          const event = {
            triggerId: turn.triggerId,
            source: turn.request.source,
            envelope: {
              format: 'json',
              trusted: false,
              payload: {
                conversation: {
                  channel: { id: channelId },
                  outboundApi: {
                    botId: ANTIGRAVITY_BOT_ID,
                    channelId,
                    placeholderMessageId: messageId,
                  },
                },
              },
            },
            options: { asyncReturnSessionId: true },
          };
          return [{
            type: 'USER_INPUT',
            source: 'USER_EXPLICIT',
            status: 'DONE',
            created_at: createdAt,
            content: [
              '<USER_REQUEST>',
              '<user_message>',
              '<botmux_headless_request>',
              '```json',
              JSON.stringify(event),
              '```',
              '</botmux_headless_request>',
              '</user_message>',
              '</USER_REQUEST>',
            ].join('\n'),
          }, {
            type: 'PLANNER_RESPONSE',
            source: 'MODEL',
            status: 'DONE',
            created_at: createdAt,
            content,
          }];
        }

        const logDir = path.join(
          homeDir, '.gemini', 'antigravity-cli', 'brain',
          '706093e6-0317-4b9f-9905-7dccf5b73141', '.system_generated', 'logs',
        );
        fs.mkdirSync(logDir, { recursive: true });
        const steps = [
          ...transcriptTurn('46bc1534-83aa-48be-a4ca-81cd3f1cc8ca', 'Different reply card'),
          ...transcriptTurn(workingTurn.turnId, answer),
        ];
        fs.writeFileSync(
          path.join(logDir, 'transcript_full.jsonl'),
          `${steps.map((step) => JSON.stringify(step)).join('\n')}\n`,
        );

        const completed = await waitForReply(sdk, channelId, 'completed', workingTurn.turnId);
        expect(completed.content).toBe(answer);
        expect(completed.adapterMeta?.sessionId).toBe(turn.sessionId);
        expect(completed.adapterMeta?.triggerId).toBe(turn.triggerId);
        expect(triggerRequests.filter((attempt) => attempt.prompt === prompt)).toHaveLength(1);
      } finally {
        runningPrompts.delete(prompt);
      }
    }, ANTIGRAVITY_BOT_ID);
  }, 30_000);

  test('streams live local tool progress through CLI bridge and preserves finalized steps on completion', async () => {
    await withRecoveryBridge('cli-bridge-live-progress', async ({ sdk, channelId, homeDir, send }) => {
      const prompt = 'stream tool progress while running through CLI bridge';
      runningPrompts.add(prompt);
      try {
        send(prompt);
        const workingTurn = await waitForWorkingTurn(sdk, channelId);
        expect(workingTurn.botId).toBe(ANTIGRAVITY_BOT_ID);
        const turn = await waitForCondition(
          async () => triggerRecords.find((record) => record.prompt === prompt),
          'Botmux accepted the progress turn',
        );
        await waitForCondition(async () => polledTriggerIds.has(turn.triggerId), 'Botmux replied running');

        const createdAt = new Date().toISOString();
        const event = {
          triggerId: turn.triggerId,
          source: turn.request.source,
          envelope: {
            format: 'json',
            trusted: false,
            payload: {
              conversation: {
                channel: { id: channelId },
                outboundApi: {
                  botId: ANTIGRAVITY_BOT_ID,
                  channelId,
                  placeholderMessageId: workingTurn.turnId,
                },
              },
            },
          },
          options: { asyncReturnSessionId: true },
        };
        const userInputStep = {
          type: 'USER_INPUT',
          source: 'USER_EXPLICIT',
          status: 'DONE',
          created_at: createdAt,
          content: [
            '<USER_REQUEST>',
            '<user_message>',
            '<botmux_headless_request>',
            '```json',
            JSON.stringify(event),
            '```',
            '</botmux_headless_request>',
            '</user_message>',
            '</USER_REQUEST>',
          ].join('\n'),
        };
        const firstToolStep = {
          type: 'PLANNER_RESPONSE',
          source: 'MODEL',
          status: 'RUNNING',
          created_at: createdAt,
          tool_calls: [
            {
              id: 'call-1',
              name: 'default_api:run_command',
              arguments: JSON.stringify({ toolSummary: 'Check bridge status', CommandLine: 'git status' }),
            },
          ],
        };

        const logDir = path.join(
          homeDir, '.gemini', 'antigravity-cli', 'brain',
          '817194f7-1428-4c0a-aa16-8eddf6c84252', '.system_generated', 'logs',
        );
        fs.mkdirSync(logDir, { recursive: true });
        const logPath = path.join(logDir, 'transcript_full.jsonl');
        fs.writeFileSync(
          logPath,
          `${[userInputStep, firstToolStep].map((step) => JSON.stringify(step)).join('\n')}\n`,
        );

        const liveProgress = await waitForCondition(async () => {
          const snapshot = await sdk.bootstrap('u-owner');
          const turn = snapshot.activeWorkingTurns?.find(t => t.turnId === workingTurn.turnId);
          if ((turn?.progress?.toolCount ?? 0) >= 1) return turn?.progress;
          const { messages } = await sdk.getChannelMessages(channelId);
          const msg = messages.find(m => m.id === workingTurn.turnId);
          return (msg?.card?.progress?.toolCount ?? 0) >= 1 ? msg?.card?.progress : undefined;
        }, 'Live tool progress pushed to the working turn');
        expect(liveProgress.activeLabel).toBe('Check bridge status');
        expect(liveProgress.steps).toHaveLength(1);
        expect(liveProgress.steps[0]?.kind).toBe('shell');
        expect(liveProgress.steps[0]?.status).toBe('running');

        const secondToolStep = {
          type: 'PLANNER_RESPONSE',
          source: 'MODEL',
          status: 'DONE',
          created_at: createdAt,
          tool_calls: [
            {
              id: 'call-2',
              name: 'default_api:read_file',
              arguments: JSON.stringify({ Path: '/repo/apps/cli/src/bridge-botmux.ts' }),
            },
          ],
        };
        fs.writeFileSync(
          logPath,
          `${[userInputStep, { ...firstToolStep, status: 'DONE' }, secondToolStep].map((step) => JSON.stringify(step)).join('\n')}\n`,
        );

        runningPrompts.delete(prompt);
        const completed = await waitForReply(sdk, channelId, 'completed', workingTurn.turnId);
        expect(completed.content).toBe(`Botmux reply to: ${prompt}`);
        expect(completed.card?.progress?.toolCount).toBe(2);
        expect(completed.card?.progress?.activeLabel).toBeUndefined();
        expect(completed.card?.progress?.steps.map((s) => [s.kind, s.label, s.status])).toEqual([
          ['shell', 'Check bridge status', 'done'],
          ['read', '读取 bridge-botmux.ts', 'done'],
        ]);
      } finally {
        runningPrompts.delete(prompt);
      }
    }, ANTIGRAVITY_BOT_ID);
  }, 30_000);

  test('recovers a rejected durable-owner follow-up without forking ambiguous or temporarily blocked turns', async () => {
    await withRecoveryBridge('cli-bridge-rejected-follow-up', async ({ sdk, channelId, send }) => {
      send('establish a session for the dispatch recovery test');
      const first = await waitForReply(sdk, channelId, 'completed');
      const originalSessionId = first.adapterMeta?.sessionId;
      expect(typeof originalSessionId).toBe('string');

      for (const [state, errorCode] of [
        ['pending_repo', 'session_not_runnable'],
        ['queued_backlog', 'session_not_runnable'],
        ['durable_owner', 'trigger_failed'],
        ['durable_owner', 'session_not_runnable'],
      ]) {
        const prompt = `follow up after ${errorCode} for ${state}`;
        nextTriggerError.set(prompt, {
          errorCode,
          error: `target session ${originalSessionId} is not runnable (${state}); preserving its opening prompt`,
        });
        send(prompt);
        const completed = await waitForCondition(async () => {
          const { messages } = await sdk.getChannelMessages(channelId);
          return messages.find(m => m.card?.status === 'completed' && m.content === `Botmux reply to: ${prompt}`);
        }, prompt);
        const attempts = triggerRequests.filter(entry => entry.prompt === prompt).map(entry => entry.request);
        expect(attempts).toHaveLength(2);
        const [followUp, retry] = attempts;
        expect(followUp.target.sessionId).toBe(originalSessionId);
        expect(followUp.options?.turnIdempotencyKey).toBe('bubai:' + completed.id);
        expect(triggerRecords.filter(record => record.prompt === prompt)).toHaveLength(1);
        if (errorCode === 'session_not_runnable' && state === 'durable_owner') {
          expect(retry.target.sessionId).toBeUndefined();
          expect(retry.options?.turnIdempotencyKey).toBeUndefined();
          expect(retry.options?.idempotencyKey).toBe(followUp.options?.turnIdempotencyKey);
          expect(retry.envelope).toEqual(followUp.envelope);
          expect(completed.adapterMeta?.sessionId).not.toBe(originalSessionId);

          const nextPrompt = 'continue on the replacement session';
          send(nextPrompt);
          const next = await waitForCondition(async () => triggerRecords.find(r => r.prompt === nextPrompt), nextPrompt);
          expect(next.request.target.sessionId).toBe(completed.adapterMeta?.sessionId);
        } else {
          expect(retry).toEqual(followUp);
          expect(completed.adapterMeta?.sessionId).toBe(originalSessionId);
        }
      }
    });
  }, 30_000);

  for (const mode of ['fresh', 'follow-up', 'legacy'] as const) {
    const testName = mode === 'legacy'
      ? 'does not repeat a turn accepted by legacy Botmux after losing the response'
      : `recovers a ${mode} turn whose Botmux acceptance response was lost`;
    test(testName, async () => {
      await withRecoveryBridge(`cli-bridge-lost-ack-${mode}`, async ({ sdk, channelId, send, relaunch }) => {
        let existingSessionId: unknown;
        if (mode === 'follow-up') {
          send('open a session for the follow-up test');
          const first = await waitForReply(sdk, channelId, 'completed');
          existingSessionId = first.adapterMeta?.sessionId;
          expect(existingSessionId).toBeString();
        }

        const prompt = `keep the original ${mode} turn across a lost response`;
        const ack = Promise.withResolvers<void>();
        heldTriggerAcks.set(prompt, ack.promise);
        legacyBotmux = mode === 'legacy';
        try {
          send(prompt);
          const workingTurn = await waitForWorkingTurn(sdk, channelId);
          const turn = await waitForCondition(
            async () => triggerRecords.find((record) => record.prompt === prompt),
            'Botmux accepted the turn before sending its HTTP response',
          );
          expect(polledTriggerIds.has(turn.triggerId)).toBe(false);
          expect(turn.request.target.sessionId).toBe(existingSessionId);
          if (mode === 'follow-up') {
            expect(turn.request.options?.turnIdempotencyKey).toBeString();
          } else if (mode === 'fresh') {
            expect(turn.request.options?.idempotencyKey).toBeString();
          }

          await stopBridge('SIGKILL');
          await waitForBridge(sdk, 'offline');
          ack.resolve();
          relaunch();

          if (mode === 'legacy') {
            const failed = await waitForReply(sdk, channelId, 'failed', workingTurn.turnId);
            expect(failed.content).toContain('无法确认');
            expect(triggerRequests.filter((attempt) => attempt.prompt === prompt)).toHaveLength(1);
            expect(triggerRecords.filter((record) => record.prompt === prompt)).toHaveLength(1);
            return;
          }

          const completed = await waitForReply(sdk, channelId, 'completed', workingTurn.turnId);
          expect(completed.content).toBe(`Botmux reply to: ${prompt}`);
          expect(completed.adapterMeta?.triggerId).toBe(turn.triggerId);
          expect(triggerRecords.filter((record) => record.prompt === prompt)).toHaveLength(1);
          const retries = triggerRequests.filter((attempt) => attempt.prompt === prompt);
          expect(retries.map((retry) => retry.request)).toEqual([turn.request, turn.request]);
        } finally {
          ack.resolve();
          heldTriggerAcks.delete(prompt);
          legacyBotmux = false;
        }
      });
    });
  }
});
