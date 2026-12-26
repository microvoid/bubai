import { describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startDirectBridge } from './provider.js';

async function until<T>(
  fn: () => Promise<T | undefined | false> | T | undefined | false,
  label: string,
  timeout = 10_000,
) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await Bun.sleep(25);
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('Direct CLI idle-stall regression (reproduces a69fdd2c hung turn blocking 4d9ed0f0)', () => {
  it('stops heartbeats, aborts a hung silent CLI after turnIdleTimeoutMs, kills child process, and unblocks queued serial turn', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-idle-stall-repro-'));
    const stateDir = path.join(dir, 'state');
    const workDir = path.join(dir, 'work');
    const hungPidFile = path.join(dir, 'hung.pid');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });

    // Fake `antigravity` CLI reproducing the exact `a69fdd2c` (step 690..694 -> silent hang)
    // and `4d9ed0f0` (follow-up "怎么样了？" queued in the same serial channel) scenario.
    const fakeAgy = `#!/usr/bin/env node
if (process.argv[2] === 'models') process.exit(0);
const fs = require('node:fs');
const promptArg = process.argv.find((a) => a.startsWith('-p=')) || '';
const isFollowUp = promptArg.includes('怎么样了');

if (!isFollowUp) {
  fs.writeFileSync(${JSON.stringify(hungPidFile)}, String(process.pid));
  // Emit exact AGY stream-json wire format (mirroring a69fdd2c steps 690-694)
  console.log(JSON.stringify({ event: 'init', conversation_id: 'agy-session-repro-1' }));
  console.log(JSON.stringify({ event: 'step_update', step_update: { step_index: 690, step_type: 'read_file', tool_name: 'read_file', state: 'DONE', conversation_id: 'agy-session-repro-1' } }));
  console.log(JSON.stringify({ event: 'step_update', step_update: { step_index: 694, step_type: 'run_command', tool_name: 'run_command', state: 'RUNNING', conversation_id: 'agy-session-repro-1' } }));
  // Hang silently with zero stdout/stderr (simulating unclosed child pipe in task-694)
  setTimeout(() => {}, 60_000);
} else {
  console.log(JSON.stringify({ event: 'init', conversation_id: 'agy-session-repro-1' }));
  console.log(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: '队列已解堵，状态正常。', conversation_id: 'agy-session-repro-1' } }));
  process.exit(0);
}
`;
    const agyBin = path.join(dir, 'agy');
    fs.writeFileSync(agyBin, fakeAgy, { mode: 0o700 });
    const workerEntry = path.join(dir, 'worker-entry.ts');
    fs.writeFileSync(
      workerEntry,
      `import { superviseDirectCli } from ${JSON.stringify(fileURLToPath(new URL('./worker.ts', import.meta.url)))};\nsuperviseDirectCli(process.argv.slice(2));\n`,
    );

    const progressEvents: Array<{ messageId: string; stepCount: number }> = [];
    const heartbeatEvents: Array<{ messageId: string; ts: number }> = [];
    const completions = new Map<string, { status: string; content: string }>();
    let gatewayWs: any;
    let readyResolve!: () => void;
    const readyPromise = new Promise<void>((r) => { readyResolve = r; });

    const server = Bun.serve({
      port: 0,
      fetch(req, srv) {
        const url = new URL(req.url);
        if (url.pathname === '/ws/bot') {
          if (srv.upgrade(req)) return;
          return new Response('upgrade failed', { status: 400 });
        }
        if (url.pathname === '/api/agents/provision' && req.method === 'POST') {
          return req.json().then((body: any) =>
            Response.json({
              agent: { id: 'direct-agy-repro', name: body.name, externalId: body.externalId },
              apiKey: 'bot_repro_key',
            }),
          );
        }
        const progressMatch = url.pathname.match(/^\/api\/bot\/messages\/([^/]+)\/progress$/);
        if (progressMatch && req.method === 'POST') {
          return req.json().then((body: any) => {
            if (body?.heartbeat) {
              heartbeatEvents.push({ messageId: progressMatch[1]!, ts: Date.now() });
            } else {
              progressEvents.push({
                messageId: progressMatch[1]!,
                stepCount: Array.isArray(body?.progress?.steps) ? body.progress.steps.length : 0,
              });
            }
            return Response.json({ ok: true, updated: true });
          });
        }
        const completeMatch = url.pathname.match(/^\/api\/bot\/messages\/([^/]+)\/complete$/);
        if (completeMatch && req.method === 'POST') {
          return req.json().then((body: any) => {
            completions.set(completeMatch[1]!, {
              status: String(body?.status || ''),
              content: String(body?.content || ''),
            });
            return Response.json({ ok: true });
          });
        }
        return Response.json({ ok: true });
      },
      websocket: {
        open(ws) {
          gatewayWs = ws;
        },
        message(ws, raw) {
          const msg = JSON.parse(String(raw));
          if (msg.type === 'bot.hello') {
            ws.send(JSON.stringify({
              type: 'bot.welcome',
              payload: {
                connectionId: 'conn-repro',
                agentIds: (msg.payload?.agents ?? []).map((a: any) => a.id),
              },
            }));
            readyResolve();
          } else if (msg.type === 'ping') {
            ws.send(JSON.stringify({ type: 'pong' }));
          } else if (msg.type === 'bot.turn.progress') {
            const payload = msg.payload ?? {};
            progressEvents.push({
              messageId: String(payload.messageId || ''),
              stepCount: Array.isArray(payload.progress?.steps) ? payload.progress.steps.length : 0,
            });
          }
        },
      },
    });

    const serverUrl = `http://127.0.0.1:${server.port}`;
    const bridge = await startDirectBridge(
      {
        stateDir,
        serverUrl,
        botToken: 'bot_repro_key',
        turnHeartbeatIntervalMs: 200,
        turnIdleTimeoutMs: 3_500,
        workerCommand: [workerEntry],
      },
      [
        {
          cliId: 'antigravity',
          externalId: 'direct-agy-repro',
          name: 'AGY Repro',
          executable: agyBin,
          workingDir: workDir,
          permissionMode: 'full-access',
          turnMode: 'serial',
        },
      ],
      1,
    );

    try {
      await readyPromise;

      const makeTurn = (messageId: string, content: string) => ({
        eventId: `evt-${messageId}`,
        type: 'turn.requested',
        botId: 'direct-agy-repro',
        externalId: 'direct-agy-repro',
        turnId: messageId,
        channel: { id: 'cf0f8323-d71f-4719-b41a-1d1170aeece3', name: 'bubai-web', kind: 'channel', topic: '', replyMode: 'channel' },
        triggerMessage: { id: `trigger-${messageId}`, senderId: 'user-1', senderName: 'whistleryz', content, attachments: [] },
        replyTarget: { channelId: 'cf0f8323-d71f-4719-b41a-1d1170aeece3', messageId },
        history: [],
        outboundApi: {
          endpoint: `${serverUrl}/api/bot/messages`,
          progressEndpoint: `${serverUrl}/api/bot/messages/${messageId}/progress`,
          botId: 'direct-agy-repro',
          channelId: 'cf0f8323-d71f-4719-b41a-1d1170aeece3',
          placeholderMessageId: messageId,
        },
      });

      // Dispatch Turn 1 (hangs silently after emitting initial tool steps)
      gatewayWs.send(JSON.stringify(makeTurn('a69fdd2c-repro', '跑一遍 E2E 截图')));

      // Wait until Turn 1 has actually started and emitted progress
      await until(() => fs.existsSync(hungPidFile) && progressEvents.some((p) => p.messageId === 'a69fdd2c-repro'), 'Turn 1 started & reported progress');
      const hungPid = Number(fs.readFileSync(hungPidFile, 'utf8').trim());
      expect(hungPid).toBeGreaterThan(0);

      // Dispatch Turn 2 into the same serial channel while Turn 1 is hung
      gatewayWs.send(JSON.stringify(makeTurn('4d9ed0f0-repro', '怎么样了？')));

      // Turn 1 must auto-timeout due to no agent activity (instead of heartbeating forever)
      const turn1Result = await until(() => completions.get('a69fdd2c-repro'), 'Turn 1 idle timeout settlement', 10_000);
      expect(turn1Result.status).toBe('timeout');
      expect(turn1Result.content).toContain('no agent activity');

      // Turn 2 must immediately unblock and complete normally
      const turn2Result = await until(() => completions.get('4d9ed0f0-repro'), 'Turn 2 unblocked completion', 8_000);
      expect(turn2Result.status).toBe('completed');
      expect(turn2Result.content).toContain('队列已解堵');

      // Hung child process must be terminated (not leaked)
      await until(() => !isPidAlive(hungPid), 'Hung child process terminated', 4_000);
      expect(isPidAlive(hungPid)).toBe(false);

      // Heartbeats for Turn 1 must have fired while within idle window, then completely stopped once stalled
      const beatsAtSettle = heartbeatEvents.filter((b) => b.messageId === 'a69fdd2c-repro').length;
      expect(beatsAtSettle).toBeGreaterThanOrEqual(1);
      await Bun.sleep(450);
      expect(heartbeatEvents.filter((b) => b.messageId === 'a69fdd2c-repro').length).toBe(beatsAtSettle);
    } finally {
      bridge.stop();
      server.stop(true);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 25_000);

  it('keeps silent live CLI turns alive and heartbeating by default (no 15m idle kill) and stops heartbeats once settled', async () => {
    const prevIdleEnv = process.env.BUBAI_TURN_IDLE_TIMEOUT_MS;
    delete process.env.BUBAI_TURN_IDLE_TIMEOUT_MS;

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-default-no-idle-kill-'));
    const stateDir = path.join(dir, 'state');
    const workDir = path.join(dir, 'work');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });

    // Fake `agy` process that produces zero stdout/stderr/disk writes for 2.2s (simulating a long
    // background subagent or schedule wait) before emitting its final response.
    const fakeAgy = `#!/usr/bin/env node
if (process.argv[2] === 'models') process.exit(0);
console.log(JSON.stringify({ event: 'init', conversation_id: 'agy-silent-long-1' }));
console.log(JSON.stringify({ event: 'step_update', step_update: { step_index: 1, step_type: 'invoke_subagent', tool_name: 'invoke_subagent', state: 'DONE', conversation_id: 'agy-silent-long-1' } }));
setTimeout(() => {
  console.log(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'SILENT_LONG_TURN_COMPLETED_OK', conversation_id: 'agy-silent-long-1' } }));
  process.exit(0);
}, 2200);
`;
    const agyBin = path.join(dir, 'agy');
    fs.writeFileSync(agyBin, fakeAgy, { mode: 0o700 });
    const workerEntry = path.join(dir, 'worker-entry.ts');
    fs.writeFileSync(
      workerEntry,
      `import { superviseDirectCli } from ${JSON.stringify(fileURLToPath(new URL('./worker.ts', import.meta.url)))};\nsuperviseDirectCli(process.argv.slice(2));\n`,
    );

    const heartbeatEvents: Array<{ messageId: string; ts: number }> = [];
    const completions = new Map<string, { status: string; content: string }>();
    let gatewayWs: any;
    let readyResolve!: () => void;
    const readyPromise = new Promise<void>((r) => { readyResolve = r; });

    const server = Bun.serve({
      port: 0,
      fetch(req, srv) {
        const url = new URL(req.url);
        if (url.pathname === '/ws/bot') {
          if (srv.upgrade(req)) return;
          return new Response('upgrade failed', { status: 400 });
        }
        if (url.pathname === '/api/agents/provision' && req.method === 'POST') {
          return req.json().then((body: any) =>
            Response.json({
              agent: { id: 'direct-agy-default', name: body.name, externalId: body.externalId },
              apiKey: 'bot_default_key',
            }),
          );
        }
        const progressMatch = url.pathname.match(/^\/api\/bot\/messages\/([^/]+)\/progress$/);
        if (progressMatch && req.method === 'POST') {
          return req.json().then((body: any) => {
            if (body?.heartbeat) {
              heartbeatEvents.push({ messageId: progressMatch[1]!, ts: Date.now() });
            }
            return Response.json({ ok: true, updated: true });
          });
        }
        const completeMatch = url.pathname.match(/^\/api\/bot\/messages\/([^/]+)\/complete$/);
        if (completeMatch && req.method === 'POST') {
          return req.json().then((body: any) => {
            completions.set(completeMatch[1]!, {
              status: String(body?.status || ''),
              content: String(body?.content || ''),
            });
            return Response.json({ ok: true });
          });
        }
        return Response.json({ ok: true });
      },
      websocket: {
        open(ws) {
          gatewayWs = ws;
        },
        message(ws, raw) {
          const msg = JSON.parse(String(raw));
          if (msg.type === 'bot.hello') {
            ws.send(JSON.stringify({
              type: 'bot.welcome',
              payload: {
                connectionId: 'conn-default',
                agentIds: (msg.payload?.agents ?? []).map((a: any) => a.id),
              },
            }));
            readyResolve();
          } else if (msg.type === 'ping') {
            ws.send(JSON.stringify({ type: 'pong' }));
          }
        },
      },
    });

    const serverUrl = `http://127.0.0.1:${server.port}`;
    // Omit turnIdleTimeoutMs so DEFAULT_TURN_IDLE_TIMEOUT_MS (0 = disabled) is exercised end-to-end.
    const bridge = await startDirectBridge(
      {
        stateDir,
        serverUrl,
        botToken: 'bot_default_key',
        turnHeartbeatIntervalMs: 150,
        workerCommand: [workerEntry],
      },
      [
        {
          cliId: 'antigravity',
          externalId: 'direct-agy-default',
          name: 'AGY Default No Idle Kill',
          executable: agyBin,
          workingDir: workDir,
          permissionMode: 'full-access',
          turnMode: 'parallel',
        },
      ],
      2,
    );

    try {
      await readyPromise;

      gatewayWs.send(JSON.stringify({
        eventId: 'evt-silent-default',
        type: 'turn.requested',
        botId: 'direct-agy-default',
        externalId: 'direct-agy-default',
        turnId: 'msg-silent-default',
        channel: { id: 'ch-default-1', name: 'dreamina-novel-agent-stream', kind: 'channel', topic: '', replyMode: 'channel' },
        triggerMessage: { id: 'trigger-silent-default', senderId: 'user-1', senderName: 'whistleryz', content: 'mr', attachments: [] },
        replyTarget: { channelId: 'ch-default-1', messageId: 'msg-silent-default' },
        history: [],
        outboundApi: {
          endpoint: `${serverUrl}/api/bot/messages`,
          progressEndpoint: `${serverUrl}/api/bot/messages/msg-silent-default/progress`,
          botId: 'direct-agy-default',
          channelId: 'ch-default-1',
          placeholderMessageId: 'msg-silent-default',
        },
      }));

      const result = await until(() => completions.get('msg-silent-default'), 'Silent live turn completion', 12_000);
      expect(result.status).toBe('completed');
      expect(result.content).toContain('SILENT_LONG_TURN_COMPLETED_OK');

      // Heartbeats kept flowing throughout the silent period, then stopped immediately on settlement.
      const beatsAtSettle = heartbeatEvents.filter((b) => b.messageId === 'msg-silent-default').length;
      expect(beatsAtSettle).toBeGreaterThanOrEqual(4);
      await Bun.sleep(450);
      expect(heartbeatEvents.filter((b) => b.messageId === 'msg-silent-default').length).toBe(beatsAtSettle);
    } finally {
      bridge.stop();
      server.stop(true);
      if (prevIdleEnv === undefined) delete process.env.BUBAI_TURN_IDLE_TIMEOUT_MS;
      else process.env.BUBAI_TURN_IDLE_TIMEOUT_MS = prevIdleEnv;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);
});
