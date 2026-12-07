import { expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { saveCliConfig } from './config';

test('graceful restart hands over socket and WS to new daemon before draining active turn', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bub-handover-'));
  const fakeCli = join(dir, 'fake-claude.sh');
  writeFileSync(
    fakeCli,
    `#!/bin/sh
sleep 1.5
printf '{"type":"result","subtype":"success","session_id":"sess-1","result":"turn-finished-ok"}\\n'
`,
  );
  chmodSync(fakeCli, 0o755);

  const agentId = 'agent-handover-1';
  const externalId = 'direct-claude-handover-1';
  const events: string[] = [];
  const openSockets = new Map<string, { send(data: string): void; close(): void }>();
  const completions: Array<{ messageId: string; body: Record<string, unknown> }> = [];
  let connSeq = 0;
  let onlineDroppedToZeroAfterReady = false;
  let everReady = false;

  const server = Bun.serve<{ connId: string }>({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname === '/ws/bot') {
        const connId = `conn-${++connSeq}`;
        if (srv.upgrade(req, { data: { connId } })) return;
      }
      if (url.pathname === '/api/agents/provision' && req.method === 'POST') {
        return Response.json({
          agent: { id: agentId, externalId, name: 'Handover Bot' },
          gatewayToken: 'bot_test_token',
        });
      }
      if (url.pathname === '/api/agents' && req.method === 'GET') {
        return Response.json({
          agents: [{ id: agentId, externalId, name: 'Handover Bot', status: openSockets.size > 0 ? 'online' : 'offline' }],
        });
      }
      if (url.pathname === '/api/instance') {
        return Response.json({ name: 'test' });
      }
      if (url.pathname.endsWith('/progress') || url.pathname.endsWith('/heartbeat')) {
        return Response.json({ ok: true });
      }
      const completeMatch = url.pathname.match(/^\/api\/bot\/messages\/([^/]+)\/complete$/);
      if (completeMatch && req.method === 'POST') {
        const body = (await req.json()) as Record<string, unknown>;
        completions.push({ messageId: completeMatch[1]!, body });
        return Response.json({ ok: true });
      }
      return Response.json({ ok: true });
    },
    websocket: {
      open(ws) {
        openSockets.set(ws.data.connId, ws);
        events.push(`open:${ws.data.connId}`);
      },
      message(ws, raw) {
        const msg = JSON.parse(String(raw)) as { type?: string };
        if (msg.type === 'bot.hello') {
          events.push(`hello:${ws.data.connId}`);
          everReady = true;
          ws.send(
            JSON.stringify({
              type: 'bot.welcome',
              payload: { connectionId: ws.data.connId, agentIds: [agentId] },
            }),
          );
        } else if (msg.type === 'bot.ping') {
          ws.send(JSON.stringify({ type: 'bot.pong', payload: { ts: Date.now() } }));
        }
      },
      close(ws) {
        openSockets.delete(ws.data.connId);
        events.push(`close:${ws.data.connId}`);
        if (everReady && openSockets.size === 0) {
          onlineDroppedToZeroAfterReady = true;
        }
      },
    },
  });

  saveCliConfig(
    {
      serverUrl: server.url.origin,
      token: 'human-test-token',
      localAgents: [
        {
          externalId,
          cliId: 'claude',
          executable: fakeCli,
          workingDir: dir,
          name: 'Handover Bot',
          permissionMode: 'full-access',
          concurrency: 2,
        },
      ],
    },
    dir,
  );

  const env = { ...process.env, BUBAI_CONFIG_DIR: dir };
  const cli = [process.execPath, resolve(import.meta.dir, 'index.ts')];

  async function runCli(...args: string[]) {
    const proc = Bun.spawn([...cli, ...args], { env, stdout: 'pipe', stderr: 'pipe' });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { stdout, stderr, code };
  }

  try {
    const startRes = await runCli('start', '--mode', 'direct');
    expect(startRes.code, startRes.stderr).toBe(0);

    const statusBefore = JSON.parse((await runCli('status', '--json')).stdout);
    const oldPid = statusBefore.bridge.pid as number;
    expect(statusBefore.bridge.state).toBe('online');

    // Dispatch a slow turn onto the old daemon's WebSocket.
    const firstWs = openSockets.get('conn-1');
    expect(firstWs).toBeDefined();
    firstWs!.send(
      JSON.stringify({
        type: 'turn.requested',
        eventId: 'evt-handover-1',
        botId: agentId,
        externalId,
        turnId: 'turn-handover-1',
        channel: {
          id: 'ch-1',
          name: 'general',
          kind: 'channel',
          topic: '',
          replyMode: 'mentions',
        },
        triggerMessage: {
          id: 'trigger-1',
          senderId: 'user-1',
          senderName: 'alice',
          content: 'hello slow turn',
          attachments: [],
        },
        replyTarget: { messageId: 'msg-handover-1' },
        history: [],
      }),
    );

    // Wait briefly so the old daemon registers the active turn.
    const activeDeadline = Date.now() + 5_000;
    let sawActive = false;
    while (Date.now() < activeDeadline) {
      const st = JSON.parse((await runCli('status', '--json')).stdout);
      if (st.bridge?.activeTurns >= 1) {
        sawActive = true;
        break;
      }
      await Bun.sleep(50);
    }
    expect(sawActive).toBe(true);

    // Trigger graceful restart while the slow turn is still running.
    const restartRes = await runCli('restart', '--mode', 'direct', '--json');
    expect(restartRes.code, restartRes.stderr).toBe(0);
    const restartJson = JSON.parse(restartRes.stdout);
    expect(restartJson.previousPid).toBe(oldPid);
    expect(restartJson.activeTurns).toBe(1);

    // Poll until the NEW daemon owns bridge.sock and is online — BEFORE the 1.5s turn finishes!
    const handoverDeadline = Date.now() + 10_000;
    let newPid = oldPid;
    while (Date.now() < handoverDeadline) {
      const stRes = await runCli('status', '--json');
      if (stRes.code === 0) {
        const st = JSON.parse(stRes.stdout);
        if (st.bridge?.pid && st.bridge.pid !== oldPid && st.bridge.state === 'online') {
          newPid = st.bridge.pid;
          break;
        }
      }
      await Bun.sleep(80);
    }
    expect(newPid).not.toBe(oldPid);

    // Wait for the in-flight turn in the old daemon to complete and POST its reply.
    const completeDeadline = Date.now() + 10_000;
    while (Date.now() < completeDeadline && completions.length === 0) {
      await Bun.sleep(100);
    }
    expect(completions.length).toBe(1);
    expect(completions[0]!.messageId).toBe('msg-handover-1');
    expect(completions[0]!.body.status).toBe('completed');
    expect(completions[0]!.body.content).toBe('turn-finished-ok');

    // New daemon's WS said hello BEFORE old daemon closed conn-1 -> zero offline window!
    expect(onlineDroppedToZeroAfterReady).toBe(false);
    const hello2Idx = events.indexOf('hello:conn-2');
    const close1Idx = events.indexOf('close:conn-1');
    expect(hello2Idx).toBeGreaterThan(-1);
    expect(close1Idx).toBeGreaterThan(hello2Idx);

    // Verify bridge.log recorded draining + handover lifecycle events.
    const logText = readFileSync(join(dir, 'bridge.log'), 'utf8');
    expect(logText).toContain('"event":"bridge.draining"');
    expect(logText).toContain('"event":"bridge.handover_start"');
    expect(logText).toContain('"event":"bridge.handover_ready"');
    expect(logText).toContain('"event":"bridge.drain_complete"');
  } finally {
    await runCli('stop').catch(() => {});
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
