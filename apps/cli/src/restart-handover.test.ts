import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir, userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import { getConfigPath, saveCliConfig } from './config';
import { daemonSpawnArgs } from './daemon';

function daemonSocketPath(configDir: string): string {
  const scope = createHash('sha256').update(resolve(getConfigPath(configDir))).digest('hex').slice(0, 24);
  if (process.platform === 'win32') return '\\\\.\\pipe\\bub-' + scope;
  return join('/tmp', `bub-${userInfo().uid}-${scope}`, 'bridge.sock');
}

function sendRawIpc(configDir: string, command: string, timeoutMs = 5_000): Promise<Record<string, unknown> | null> {
  const sock = daemonSocketPath(configDir);
  return new Promise((resolvePromise, rejectPromise) => {
    const req = net.createConnection(sock, () => req.write(command + '\n'));
    let body = '';
    req.setEncoding('utf8').on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      if (!body.trim()) {
        resolvePromise(null);
        return;
      }
      try {
        resolvePromise(JSON.parse(body) as Record<string, unknown>);
      } catch (err) {
        rejectPromise(err);
      }
    });
    req.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT' || err.code === 'ECONNREFUSED' || err.code === 'ECONNRESET' || err.code === 'EPIPE') {
        resolvePromise(null);
      } else {
        rejectPromise(err);
      }
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error('IPC timeout')));
  });
}

function createHandoverFixture(opts?: {
  fakeCliSleepSec?: number;
  fakeCliScript?: string;
  helperCliScript?: string;
  envOverrides?: Record<string, string>;
}) {
  const dir = mkdtempSync(join(tmpdir(), 'bub-handover-'));
  const fakeCli = join(dir, 'fake-claude.sh');
  const sleepSec = opts?.fakeCliSleepSec ?? 1.5;
  writeFileSync(
    fakeCli,
    opts?.fakeCliScript ??
      `#!/bin/sh
sleep ${sleepSec}
printf '{"type":"result","subtype":"success","session_id":"sess-1","result":"turn-finished-ok"}\\n'
`,
  );
  chmodSync(fakeCli, 0o755);

  const helperExternalId = 'direct-claude-helper-1';
  const helperAgentId = 'agent-helper-1';
  let helperCli: string | undefined;
  if (opts?.helperCliScript) {
    helperCli = join(dir, 'fake-helper.sh');
    writeFileSync(helperCli, opts.helperCliScript);
    chmodSync(helperCli, 0o755);
  }

  const agentId = 'agent-handover-1';
  const externalId = 'direct-claude-handover-1';
  const events: string[] = [];
  const openSockets = new Map<string, { send(data: string): void; close(): void }>();
  const completions: Array<{ messageId: string; body: Record<string, unknown> }> = [];
  const progressPosts: Array<{ ts: number; messageId: string; body: Record<string, unknown> }> = [];
  const wsProgressEvents: Array<{ ts: number; turnMessageId?: string }> = [];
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
        const body = (await req.json().catch(() => ({}))) as { externalId?: string; name?: string };
        if (body.externalId === helperExternalId) {
          return Response.json({
            agent: { id: helperAgentId, externalId: helperExternalId, name: body.name || 'Helper Bot' },
            gatewayToken: 'bot_test_token',
          });
        }
        return Response.json({
          agent: { id: agentId, externalId, name: body.name || 'Handover Bot' },
          gatewayToken: 'bot_test_token',
        });
      }
      if (url.pathname === '/api/agents' && req.method === 'GET') {
        const list = [
          { id: agentId, externalId, name: 'Handover Bot', status: openSockets.size > 0 ? 'online' : 'offline' },
          ...(helperCli
            ? [{ id: helperAgentId, externalId: helperExternalId, name: 'Helper Bot', status: openSockets.size > 0 ? 'online' : 'offline' }]
            : []),
        ];
        return Response.json({ agents: list });
      }
      if (url.pathname === '/api/instance') {
        return Response.json({ name: 'test' });
      }
      const progressMatch = url.pathname.match(/^\/api\/bot\/messages\/([^/]+)\/progress$/);
      if (progressMatch && req.method === 'POST') {
        const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
        progressPosts.push({ ts: Date.now(), messageId: decodeURIComponent(progressMatch[1]!), body });
        return Response.json({ ok: true, updated: true });
      }
      if (url.pathname.endsWith('/heartbeat')) {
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
              payload: {
                connectionId: ws.data.connId,
                agentIds: helperCli ? [agentId, helperAgentId] : [agentId],
              },
            }),
          );
        } else if (msg.type === 'bot.ping') {
          ws.send(JSON.stringify({ type: 'bot.pong', payload: { ts: Date.now() } }));
        } else if (msg.type === 'bot.turn.progress') {
          const payload = (msg as { payload?: { messageId?: string } }).payload;
          wsProgressEvents.push({ ts: Date.now(), turnMessageId: payload?.messageId });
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
        ...(helperCli
          ? [
              {
                externalId: helperExternalId,
                cliId: 'claude' as const,
                executable: helperCli,
                workingDir: dir,
                name: 'Helper Bot',
                permissionMode: 'full-access' as const,
                concurrency: 2,
              },
            ]
          : []),
      ],
    },
    dir,
  );

  const env = { ...process.env, BUBAI_CONFIG_DIR: dir, ...opts?.envOverrides };
  const indexEntry = resolve(import.meta.dir, 'index.ts');
  const cli = [process.execPath, indexEntry];

  async function runCli(...args: string[]) {
    const proc = Bun.spawn([...cli, ...args], { env, stdout: 'pipe', stderr: 'pipe' });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { stdout, stderr, code };
  }

  function dispatchTurn(connId: string, suffix: string) {
    const ws = openSockets.get(connId);
    expect(ws).toBeDefined();
    ws!.send(
      JSON.stringify({
        type: 'turn.requested',
        eventId: `evt-${suffix}`,
        botId: agentId,
        externalId,
        turnId: `turn-${suffix}`,
        channel: {
          id: 'ch-1',
          name: 'general',
          kind: 'channel',
          topic: '',
          replyMode: 'mentions',
        },
        triggerMessage: {
          id: `trigger-${suffix}`,
          senderId: 'user-1',
          senderName: 'alice',
          content: `hello ${suffix}`,
          attachments: [],
        },
        replyTarget: { messageId: `msg-${suffix}` },
        history: [],
      }),
    );
  }

  async function waitForActiveTurns(minTurns = 1, timeoutMs = 5_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const st = await sendRawIpc(dir, 'status');
      if (typeof st?.activeTurns === 'number' && st.activeTurns >= minTurns) {
        return st;
      }
      await Bun.sleep(50);
    }
    throw new Error(`Timed out waiting for activeTurns >= ${minTurns}`);
  }

  return {
    dir,
    agentId,
    externalId,
    indexEntry,
    env,
    events,
    openSockets,
    completions,
    progressPosts,
    wsProgressEvents,
    get onlineDroppedToZeroAfterReady() {
      return onlineDroppedToZeroAfterReady;
    },
    runCli,
    dispatchTurn,
    waitForActiveTurns,
    async cleanup() {
      await runCli('stop').catch(() => {});
      server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('daemonSpawnArgs handles Node->compiled, compiled->Node, and self-start modes', () => {
  // Node -> compiled binary: explicit empty entry must NOT splice process.argv[1].
  expect(daemonSpawnArgs('', ['--runtime', 'direct'])).toEqual(['_bridge-daemon', '--runtime', 'direct']);
  expect(daemonSpawnArgs('', ['--runtime', 'direct'], false)).toEqual(['_bridge-daemon', '--runtime', 'direct']);

  // Compiled binary -> Node CLI: explicit entry must be preserved even when current process is compiled.
  expect(daemonSpawnArgs('/path/to/main.js', ['--runtime', 'direct'], true)).toEqual([
    '/path/to/main.js',
    '_bridge-daemon',
    '--runtime',
    'direct',
  ]);
  expect(daemonSpawnArgs('/path/to/main.js', ['--runtime', 'direct'], false)).toEqual([
    '/path/to/main.js',
    '_bridge-daemon',
    '--runtime',
    'direct',
  ]);

  // Self-start (entry === undefined): follows current process mode.
  expect(daemonSpawnArgs(undefined, ['--runtime', 'direct'], false)).toEqual([
    process.argv[1]!,
    '_bridge-daemon',
    '--runtime',
    'direct',
  ]);
  expect(daemonSpawnArgs(undefined, ['--runtime', 'direct'], true)).toEqual([
    '_bridge-daemon',
    '--runtime',
    'direct',
  ]);
});

test('graceful restart hands over socket and WS to new daemon before draining active turn', async () => {
  const fixture = createHandoverFixture();
  try {
    const startRes = await fixture.runCli('start', '--mode', 'direct');
    expect(startRes.code, startRes.stderr).toBe(0);

    const statusBefore = JSON.parse((await fixture.runCli('status', '--json')).stdout);
    const oldPid = statusBefore.bridge.pid as number;
    expect(statusBefore.bridge.state).toBe('online');

    fixture.dispatchTurn('conn-1', 'handover-1');
    await fixture.waitForActiveTurns(1);

    const restartRes = await fixture.runCli('restart', '--mode', 'direct', '--json');
    expect(restartRes.code, restartRes.stderr).toBe(0);
    const restartJson = JSON.parse(restartRes.stdout);
    expect(restartJson.previousPid).toBe(oldPid);
    expect(restartJson.activeTurns).toBe(1);

    const handoverDeadline = Date.now() + 10_000;
    let newPid = oldPid;
    while (Date.now() < handoverDeadline) {
      const stRes = await fixture.runCli('status', '--json');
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

    const completeDeadline = Date.now() + 10_000;
    while (Date.now() < completeDeadline && fixture.completions.length === 0) {
      await Bun.sleep(100);
    }
    expect(fixture.completions.length).toBe(1);
    expect(fixture.completions[0]!.messageId).toBe('msg-handover-1');
    expect(fixture.completions[0]!.body.status).toBe('completed');
    expect(fixture.completions[0]!.body.content).toBe('turn-finished-ok');

    expect(fixture.onlineDroppedToZeroAfterReady).toBe(false);
    const hello2Idx = fixture.events.indexOf('hello:conn-2');
    const close1Idx = fixture.events.indexOf('close:conn-1');
    expect(hello2Idx).toBeGreaterThan(-1);
    expect(close1Idx).toBeGreaterThan(hello2Idx);

    const logDeadline = Date.now() + 5_000;
    let logText = '';
    while (Date.now() < logDeadline) {
      logText = readFileSync(join(fixture.dir, 'bridge.log'), 'utf8');
      if (logText.includes('"event":"bridge.drain_complete"')) break;
      await Bun.sleep(50);
    }
    expect(logText).toContain('"event":"bridge.draining"');
    expect(logText).toContain('"event":"bridge.handover_start"');
    expect(logText).toContain('"event":"bridge.handover_ready"');
    expect(logText).toContain('"event":"bridge.drain_complete"');
  } finally {
    await fixture.cleanup();
  }
}, 30_000);

test('cross-mode handover to standalone binary passes _bridge-daemon without splicing Node entry', async () => {
  const fixture = createHandoverFixture();
  try {
    const startRes = await fixture.runCli('start', '--mode', 'direct');
    expect(startRes.code, startRes.stderr).toBe(0);

    const statusBefore = JSON.parse((await fixture.runCli('status', '--json')).stdout);
    const oldPid = statusBefore.bridge.pid as number;
    expect(statusBefore.bridge.state).toBe('online');

    const argsRecordPath = join(fixture.dir, 'standalone-spawn-args.txt');
    const standaloneWrapper = join(fixture.dir, 'fake-compiled-bub.sh');
    writeFileSync(
      standaloneWrapper,
      `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "99.0.0"
  exit 0
fi
printf '%s\\n' "$@" > ${JSON.stringify(argsRecordPath)}
if [ "$1" != "_bridge-daemon" ]; then
  echo "Unknown command: $1" >&2
  exit 1
fi
exec ${JSON.stringify(process.execPath)} ${JSON.stringify(fixture.indexEntry)} "$@"
`,
    );
    chmodSync(standaloneWrapper, 0o755);

    fixture.dispatchTurn('conn-1', 'crossmode-1');
    await fixture.waitForActiveTurns(1);

    const restartResp = await sendRawIpc(
      fixture.dir,
      'restart ' + JSON.stringify({
        execPath: standaloneWrapper,
        entry: '',
        args: ['--runtime', 'direct', '--selected-agents', fixture.externalId],
      }),
    );
    expect(restartResp?.restartScheduled).toBe(true);

    const handoverDeadline = Date.now() + 10_000;
    let newPid = oldPid;
    while (Date.now() < handoverDeadline) {
      const st = await sendRawIpc(fixture.dir, 'status');
      if (st && typeof st.pid === 'number' && st.pid !== oldPid && st.state === 'online') {
        newPid = st.pid;
        break;
      }
      await Bun.sleep(80);
    }
    expect(newPid).not.toBe(oldPid);

    expect(existsSync(argsRecordPath)).toBe(true);
    const spawnedArgs = readFileSync(argsRecordPath, 'utf8').trim().split('\n');
    expect(spawnedArgs[0]).toBe('_bridge-daemon');
    expect(spawnedArgs).not.toContain(fixture.indexEntry);

    const completeDeadline = Date.now() + 10_000;
    while (Date.now() < completeDeadline && fixture.completions.length === 0) {
      await Bun.sleep(100);
    }
    expect(fixture.completions.length).toBe(1);
    expect(fixture.completions[0]!.messageId).toBe('msg-crossmode-1');
    expect(fixture.completions[0]!.body.content).toBe('turn-finished-ok');
    expect(fixture.onlineDroppedToZeroAfterReady).toBe(false);
  } finally {
    await fixture.cleanup();
  }
}, 30_000);

test('daemon blocks downgrade restart from legacy sidecar without version field and preserves active turn', async () => {
  const fixture = createHandoverFixture({ envOverrides: { BUBAI_TEST_CLI_VERSION: '0.1.30' } });
  try {
    const startRes = await fixture.runCli('start', '--mode', 'direct');
    expect(startRes.code, startRes.stderr).toBe(0);

    const statusBefore = JSON.parse((await fixture.runCli('status', '--json')).stdout);
    const oldPid = statusBefore.bridge.pid as number;
    expect(statusBefore.bridge.version).toBe('0.1.30');
    expect(statusBefore.bridge.state).toBe('online');

    const legacySpawnMarker = join(fixture.dir, 'legacy-spawned.txt');
    const legacySidecar = join(fixture.dir, 'legacy-sidecar-0.1.17.sh');
    writeFileSync(
      legacySidecar,
      `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "0.1.17"
  exit 0
fi
echo "spawned:$*" > ${JSON.stringify(legacySpawnMarker)}
exit 1
`,
    );
    chmodSync(legacySidecar, 0o755);

    fixture.dispatchTurn('conn-1', 'downgrade-1');
    await fixture.waitForActiveTurns(1);

    // Simulate legacy v0.1.17 Desktop sidecar: sends execPath + entry:"" without version/allowDowngrade.
    const blocked = await sendRawIpc(
      fixture.dir,
      'restart ' + JSON.stringify({
        execPath: legacySidecar,
        entry: '',
        args: ['--runtime', 'direct', '--selected-agents', fixture.externalId],
      }),
    );
    expect(blocked).toMatchObject({
      pid: oldPid,
      restartScheduled: false,
      downgradeBlocked: true,
      targetVersion: '0.1.17',
    });
    expect(existsSync(legacySpawnMarker)).toBe(false);

    // Also verify invalid/nonexistent target returns an error without disturbing socket or WS.
    const invalidResp = await sendRawIpc(
      fixture.dir,
      'restart ' + JSON.stringify({
        execPath: join(fixture.dir, 'does-not-exist-bub'),
        entry: '',
        args: ['--runtime', 'direct'],
      }),
    );
    expect(typeof invalidResp?.error).toBe('string');

    const statusAfter = await sendRawIpc(fixture.dir, 'status');
    expect(statusAfter?.pid).toBe(oldPid);
    expect(statusAfter?.state).toBe('online');
    expect(statusAfter?.online).toBe(1);
    expect(statusAfter?.draining).toBeUndefined();

    const completeDeadline = Date.now() + 10_000;
    while (Date.now() < completeDeadline && fixture.completions.length === 0) {
      await Bun.sleep(100);
    }
    expect(fixture.completions.length).toBe(1);
    expect(fixture.completions[0]!.messageId).toBe('msg-downgrade-1');
    expect(fixture.completions[0]!.body.content).toBe('turn-finished-ok');
    expect(fixture.onlineDroppedToZeroAfterReady).toBe(false);

    const logText = readFileSync(join(fixture.dir, 'bridge.log'), 'utf8');
    expect(logText).toContain('"event":"bridge.restart_downgrade_blocked"');
    expect(logText).toContain('"runningVersion":"0.1.30"');
    expect(logText).toContain('"targetVersion":"0.1.17"');
    expect(logText).toContain('"event":"bridge.restart_invalid_target"');
  } finally {
    await fixture.cleanup();
  }
}, 30_000);

test('handover failure aborts shutdown, restores bridge.sock, preserves WS and active/subsequent turns', async () => {
  const fixture = createHandoverFixture({ fakeCliSleepSec: 1.5 });
  try {
    const startRes = await fixture.runCli('start', '--mode', 'direct');
    expect(startRes.code, startRes.stderr).toBe(0);

    const statusBefore = JSON.parse((await fixture.runCli('status', '--json')).stdout);
    const oldPid = statusBefore.bridge.pid as number;
    expect(statusBefore.bridge.state).toBe('online');

    const crashingTarget = join(fixture.dir, 'crashing-replacement.sh');
    writeFileSync(
      crashingTarget,
      `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "99.0.0"
  exit 0
fi
echo "boom on startup" >&2
exit 1
`,
    );
    chmodSync(crashingTarget, 0o755);

    fixture.dispatchTurn('conn-1', 'rollback-1');
    await fixture.waitForActiveTurns(1);

    const restartResp = await sendRawIpc(
      fixture.dir,
      'restart ' + JSON.stringify({
        execPath: crashingTarget,
        entry: '',
        args: ['--runtime', 'direct', '--selected-agents', fixture.externalId],
      }),
    );
    expect(restartResp?.restartScheduled).toBe(true);

    // Wait for bridge.handover_aborted to be recorded and IPC socket restored on the original PID.
    const recoverDeadline = Date.now() + 10_000;
    let recoveredStatus: Record<string, unknown> | null = null;
    while (Date.now() < recoverDeadline) {
      const logText = readFileSync(join(fixture.dir, 'bridge.log'), 'utf8');
      if (logText.includes('"event":"bridge.handover_aborted"')) {
        const st = await sendRawIpc(fixture.dir, 'status');
        if (st && st.pid === oldPid && st.state === 'online' && !st.draining && !st.restartScheduled) {
          recoveredStatus = st;
          break;
        }
      }
      await Bun.sleep(80);
    }
    expect(recoveredStatus).not.toBeNull();
    expect(recoveredStatus?.pid).toBe(oldPid);
    expect(recoveredStatus?.state).toBe('online');
    expect(recoveredStatus?.online).toBe(1);

    // Verify CLI `bub status --json` also works via the restored bridge.sock.
    const cliStatus = JSON.parse((await fixture.runCli('status', '--json')).stdout);
    expect(cliStatus.bridge.pid).toBe(oldPid);
    expect(cliStatus.bridge.state).toBe('online');

    // In-flight turn must finish normally.
    const firstDeadline = Date.now() + 10_000;
    while (Date.now() < firstDeadline && fixture.completions.length < 1) {
      await Bun.sleep(100);
    }
    expect(fixture.completions.length).toBe(1);
    expect(fixture.completions[0]!.messageId).toBe('msg-rollback-1');
    expect(fixture.completions[0]!.body.content).toBe('turn-finished-ok');

    // Subsequent new turn on the existing WS must also succeed after recovery.
    fixture.dispatchTurn('conn-1', 'rollback-2');
    const secondDeadline = Date.now() + 10_000;
    while (Date.now() < secondDeadline && fixture.completions.length < 2) {
      await Bun.sleep(100);
    }
    expect(fixture.completions.length).toBe(2);
    expect(fixture.completions[1]!.messageId).toBe('msg-rollback-2');
    expect(fixture.completions[1]!.body.content).toBe('turn-finished-ok');

    // WebSocket was never dropped and daemon never drained/stopped.
    expect(fixture.onlineDroppedToZeroAfterReady).toBe(false);
    const logText = readFileSync(join(fixture.dir, 'bridge.log'), 'utf8');
    expect(logText).toContain('"event":"bridge.handover_failed"');
    expect(logText).toContain('"event":"bridge.handover_aborted"');
    expect(logText).not.toContain('"event":"bridge.drain_complete"');
    expect(logText).not.toContain('"event":"bridge.stopped"');
  } finally {
    await fixture.cleanup();
  }
}, 30_000);

test('handover timeout terminates hung replacement with SIGTERM, aborts shutdown, and restores socket', async () => {
  const fixture = createHandoverFixture({
    fakeCliSleepSec: 1.5,
    envOverrides: { BUBAI_HANDOVER_WAIT_MS: '400' },
  });
  try {
    const startRes = await fixture.runCli('start', '--mode', 'direct');
    expect(startRes.code, startRes.stderr).toBe(0);

    const statusBefore = JSON.parse((await fixture.runCli('status', '--json')).stdout);
    const oldPid = statusBefore.bridge.pid as number;

    const childPidFile = join(fixture.dir, 'hung-child.pid');
    const hungTarget = join(fixture.dir, 'hung-replacement.sh');
    writeFileSync(
      hungTarget,
      `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "99.0.0"
  exit 0
fi
echo "$$" > ${JSON.stringify(childPidFile)}
exec sleep 30
`,
    );
    chmodSync(hungTarget, 0o755);

    fixture.dispatchTurn('conn-1', 'timeout-1');
    await fixture.waitForActiveTurns(1);

    const restartResp = await sendRawIpc(
      fixture.dir,
      'restart ' + JSON.stringify({
        execPath: hungTarget,
        entry: '',
        args: ['--runtime', 'direct', '--selected-agents', fixture.externalId],
      }),
    );
    expect(restartResp?.restartScheduled).toBe(true);

    const recoverDeadline = Date.now() + 10_000;
    let recovered = false;
    while (Date.now() < recoverDeadline) {
      const logText = readFileSync(join(fixture.dir, 'bridge.log'), 'utf8');
      if (logText.includes('"event":"bridge.handover_aborted"')) {
        const st = await sendRawIpc(fixture.dir, 'status');
        if (st && st.pid === oldPid && st.state === 'online' && !st.draining) {
          recovered = true;
          break;
        }
      }
      await Bun.sleep(80);
    }
    expect(recovered).toBe(true);

    // Hung child should have been terminated via SIGTERM to prevent split-brain.
    expect(existsSync(childPidFile)).toBe(true);
    const hungPid = Number(readFileSync(childPidFile, 'utf8').trim());
    const killCheckDeadline = Date.now() + 3_000;
    let hungAlive = true;
    while (Date.now() < killCheckDeadline) {
      try {
        process.kill(hungPid, 0);
        await Bun.sleep(50);
      } catch {
        hungAlive = false;
        break;
      }
    }
    expect(hungAlive).toBe(false);

    const completeDeadline = Date.now() + 10_000;
    while (Date.now() < completeDeadline && fixture.completions.length === 0) {
      await Bun.sleep(100);
    }
    expect(fixture.completions.length).toBe(1);
    expect(fixture.completions[0]!.messageId).toBe('msg-timeout-1');
    expect(fixture.onlineDroppedToZeroAfterReady).toBe(false);

    const logText = readFileSync(join(fixture.dir, 'bridge.log'), 'utf8');
    expect(logText).toContain('"event":"bridge.handover_timeout"');
    expect(logText).toContain('"event":"bridge.handover_aborted"');
    expect(logText).not.toContain('"event":"bridge.drain_complete"');
  } finally {
    await fixture.cleanup();
  }
}, 30_000);

test('handover timeout waits for delayed-exit connecting replacement instead of mistaking it for live takeover', async () => {
  const fixture = createHandoverFixture({
    fakeCliSleepSec: 2.0,
    envOverrides: { BUBAI_HANDOVER_WAIT_MS: '400' },
  });
  const sockPath = daemonSocketPath(fixture.dir);
  const childPidFile = join(fixture.dir, 'delayed-connecting.pid');
  const fakeConnectingScript = join(fixture.dir, 'delayed-connecting-daemon.ts');
  writeFileSync(
    fakeConnectingScript,
    `import { writeFileSync } from 'node:fs';
import net from 'node:net';

if (process.argv.includes('--version')) {
  console.log('99.0.0');
  process.exit(0);
}
writeFileSync(${JSON.stringify(childPidFile)}, String(process.pid));
const srv = net.createServer((client) => {
  client.on('data', () => {
    client.end(JSON.stringify({
      pid: process.pid,
      state: 'connecting',
      online: 0,
      mode: 'direct',
      directAgents: [],
    }));
  });
});
srv.listen(${JSON.stringify(sockPath)});
process.on('SIGTERM', () => {
  // Keep bridge.sock bound for 500ms after SIGTERM to reproduce the race window.
  setTimeout(() => {
    process.exit(0);
  }, 500);
});
`,
  );
  const wrapper = join(fixture.dir, 'delayed-connecting-wrapper.sh');
  writeFileSync(
    wrapper,
    `#!/bin/sh
exec ${JSON.stringify(process.execPath)} ${JSON.stringify(fakeConnectingScript)} "$@"
`,
  );
  chmodSync(wrapper, 0o755);

  try {
    const startRes = await fixture.runCli('start', '--mode', 'direct');
    expect(startRes.code, startRes.stderr).toBe(0);

    const statusBefore = JSON.parse((await fixture.runCli('status', '--json')).stdout);
    const oldPid = statusBefore.bridge.pid as number;

    fixture.dispatchTurn('conn-1', 'delayed-exit-1');
    await fixture.waitForActiveTurns(1);

    const restartResp = await sendRawIpc(
      fixture.dir,
      'restart ' + JSON.stringify({
        execPath: wrapper,
        entry: '',
        args: ['--runtime', 'direct', '--selected-agents', fixture.externalId],
      }),
    );
    expect(restartResp?.restartScheduled).toBe(true);

    // Wait for old daemon to abort handover, rebind bridge.sock, and return online on oldPid.
    const recoverDeadline = Date.now() + 10_000;
    let recovered = false;
    while (Date.now() < recoverDeadline) {
      const logText = readFileSync(join(fixture.dir, 'bridge.log'), 'utf8');
      if (logText.includes('"event":"bridge.handover_aborted"')) {
        const st = await sendRawIpc(fixture.dir, 'status');
        if (st && st.pid === oldPid && st.state === 'online' && !st.draining && !st.restartScheduled) {
          recovered = true;
          break;
        }
      }
      await Bun.sleep(80);
    }
    expect(recovered).toBe(true);

    // Delayed-exit replacement must already be gone.
    expect(existsSync(childPidFile)).toBe(true);
    const failedPid = Number(readFileSync(childPidFile, 'utf8').trim());
    let failedPidAlive = true;
    try {
      process.kill(failedPid, 0);
    } catch (err) {
      failedPidAlive = (err as NodeJS.ErrnoException).code !== 'ESRCH';
    }
    expect(failedPidAlive).toBe(false);

    // In-flight active turn completes and WS never dropped.
    const completeDeadline = Date.now() + 10_000;
    while (Date.now() < completeDeadline && fixture.completions.length === 0) {
      await Bun.sleep(100);
    }
    expect(fixture.completions.length).toBe(1);
    expect(fixture.completions[0]!.messageId).toBe('msg-delayed-exit-1');
    expect(fixture.completions[0]!.body.content).toBe('turn-finished-ok');
    expect(fixture.onlineDroppedToZeroAfterReady).toBe(false);

    const logText = readFileSync(join(fixture.dir, 'bridge.log'), 'utf8');
    expect(logText).toContain('"event":"bridge.handover_timeout"');
    expect(logText).toContain('"event":"bridge.handover_aborted"');
    expect(logText).not.toContain('"event":"bridge.drain_complete"');
    expect(logText).not.toContain('"event":"bridge.stopped"');
  } finally {
    if (existsSync(childPidFile)) {
      const pid = Number(readFileSync(childPidFile, 'utf8').trim());
      if (Number.isFinite(pid) && pid > 0) {
        try { process.kill(-pid, 'SIGKILL'); } catch { /* already dead */ }
        try { process.kill(pid, 'SIGKILL'); } catch { /* already dead */ }
      }
    }
    await fixture.cleanup();
  }
}, 30_000);

test('handover timeout escalates to SIGKILL when replacement ignores SIGTERM and leaves no orphan', async () => {
  const fixture = createHandoverFixture({
    fakeCliSleepSec: 2.0,
    envOverrides: {
      BUBAI_HANDOVER_WAIT_MS: '400',
      BUBAI_HANDOVER_KILL_GRACE_MS: '300',
    },
  });
  const childPidFile = join(fixture.dir, 'ignore-sigterm.pid');
  const ignoreTermTarget = join(fixture.dir, 'ignore-sigterm-replacement.sh');
  writeFileSync(
    ignoreTermTarget,
    `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "99.0.0"
  exit 0
fi
trap '' TERM
echo "$$" > ${JSON.stringify(childPidFile)}
while true; do
  sleep 1
done
`,
  );
  chmodSync(ignoreTermTarget, 0o755);

  try {
    const startRes = await fixture.runCli('start', '--mode', 'direct');
    expect(startRes.code, startRes.stderr).toBe(0);

    const statusBefore = JSON.parse((await fixture.runCli('status', '--json')).stdout);
    const oldPid = statusBefore.bridge.pid as number;

    fixture.dispatchTurn('conn-1', 'sigkill-1');
    await fixture.waitForActiveTurns(1);

    const restartResp = await sendRawIpc(
      fixture.dir,
      'restart ' + JSON.stringify({
        execPath: ignoreTermTarget,
        entry: '',
        args: ['--runtime', 'direct', '--selected-agents', fixture.externalId],
      }),
    );
    expect(restartResp?.restartScheduled).toBe(true);

    const recoverDeadline = Date.now() + 10_000;
    let recovered = false;
    while (Date.now() < recoverDeadline) {
      const logText = readFileSync(join(fixture.dir, 'bridge.log'), 'utf8');
      if (logText.includes('"event":"bridge.handover_aborted"')) {
        const st = await sendRawIpc(fixture.dir, 'status');
        if (st && st.pid === oldPid && st.state === 'online' && !st.draining && !st.restartScheduled) {
          recovered = true;
          break;
        }
      }
      await Bun.sleep(80);
    }
    expect(recovered).toBe(true);

    // Replacement ignoring SIGTERM must have been force-killed via SIGKILL (ESRCH).
    expect(existsSync(childPidFile)).toBe(true);
    const ignoredPid = Number(readFileSync(childPidFile, 'utf8').trim());
    let killErrCode: string | undefined;
    try {
      process.kill(ignoredPid, 0);
    } catch (err) {
      killErrCode = (err as NodeJS.ErrnoException).code;
    }
    expect(killErrCode).toBe('ESRCH');

    const completeDeadline = Date.now() + 10_000;
    while (Date.now() < completeDeadline && fixture.completions.length === 0) {
      await Bun.sleep(100);
    }
    expect(fixture.completions.length).toBe(1);
    expect(fixture.completions[0]!.messageId).toBe('msg-sigkill-1');
    expect(fixture.completions[0]!.body.content).toBe('turn-finished-ok');
    expect(fixture.onlineDroppedToZeroAfterReady).toBe(false);

    const logText = readFileSync(join(fixture.dir, 'bridge.log'), 'utf8');
    expect(logText).toContain('"event":"bridge.handover_timeout"');
    expect(logText).toContain('"event":"bridge.handover_aborted"');
    expect(logText).not.toContain('"event":"bridge.drain_complete"');
    expect(logText).not.toContain('"event":"bridge.stopped"');
  } finally {
    if (existsSync(childPidFile)) {
      const pid = Number(readFileSync(childPidFile, 'utf8').trim());
      if (Number.isFinite(pid) && pid > 0) {
        try { process.kill(-pid, 'SIGKILL'); } catch { /* already dead */ }
        try { process.kill(pid, 'SIGKILL'); } catch { /* already dead */ }
      }
    }
    await fixture.cleanup();
  }
}, 30_000);

test('handover timeout force-kills entire process group when main exits on SIGTERM but child still holds bridge.sock', async () => {
  const fixture = createHandoverFixture({
    fakeCliSleepSec: 3.0,
    envOverrides: {
      BUBAI_HANDOVER_WAIT_MS: '1200',
      BUBAI_HANDOVER_KILL_GRACE_MS: '300',
    },
  });
  const sockPath = daemonSocketPath(fixture.dir);
  const leaderPidFile = join(fixture.dir, 'pgrp-leader.pid');
  const holderPidFile = join(fixture.dir, 'pgrp-holder.pid');
  const holderScript = join(fixture.dir, 'pgrp-socket-holder.ts');
  writeFileSync(
    holderScript,
    `import { writeFileSync } from 'node:fs';
import net from 'node:net';

process.on('SIGTERM', () => {
  // Intentionally ignore SIGTERM to verify SIGKILL escalation on the whole process group.
});
writeFileSync(${JSON.stringify(holderPidFile)}, String(process.pid));
const srv = net.createServer((client) => {
  client.on('data', () => {
    client.end(JSON.stringify({
      pid: process.pid,
      state: 'connecting',
      online: 0,
      mode: 'direct',
      directAgents: [],
    }));
  });
});
srv.listen(${JSON.stringify(sockPath)});
setInterval(() => {}, 10_000);
`,
  );

  const leaderScript = join(fixture.dir, 'pgrp-leader.ts');
  writeFileSync(
    leaderScript,
    `import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';

if (process.argv.includes('--version')) {
  console.log('99.0.0');
  process.exit(0);
}
writeFileSync(${JSON.stringify(leaderPidFile)}, String(process.pid));
// Spawn child in the SAME detached process group (detached: false).
spawn(${JSON.stringify(process.execPath)}, [${JSON.stringify(holderScript)}], {
  detached: false,
  stdio: 'ignore',
});
process.on('SIGTERM', () => {
  // Leader exits immediately on SIGTERM while the same-group child remains alive holding bridge.sock.
  process.exit(0);
});
setInterval(() => {}, 10_000);
`,
  );

  const leaderWrapper = join(fixture.dir, 'pgrp-leader-wrapper.sh');
  writeFileSync(
    leaderWrapper,
    `#!/bin/sh
exec ${JSON.stringify(process.execPath)} ${JSON.stringify(leaderScript)} "$@"
`,
  );
  chmodSync(leaderWrapper, 0o755);

  try {
    const startRes = await fixture.runCli('start', '--mode', 'direct');
    expect(startRes.code, startRes.stderr).toBe(0);

    const statusBefore = JSON.parse((await fixture.runCli('status', '--json')).stdout);
    const oldPid = statusBefore.bridge.pid as number;

    fixture.dispatchTurn('conn-1', 'pgrp-holder-1');
    await fixture.waitForActiveTurns(1);

    const restartResp = await sendRawIpc(
      fixture.dir,
      'restart ' + JSON.stringify({
        execPath: leaderWrapper,
        entry: '',
        args: ['--runtime', 'direct', '--selected-agents', fixture.externalId],
      }),
    );
    expect(restartResp?.restartScheduled).toBe(true);

    const recoverDeadline = Date.now() + 10_000;
    let recovered = false;
    while (Date.now() < recoverDeadline) {
      const logText = readFileSync(join(fixture.dir, 'bridge.log'), 'utf8');
      if (logText.includes('"event":"bridge.handover_aborted"')) {
        const st = await sendRawIpc(fixture.dir, 'status');
        if (st && st.pid === oldPid && st.state === 'online' && !st.draining && !st.restartScheduled) {
          recovered = true;
          break;
        }
      }
      await Bun.sleep(80);
    }
    expect(recovered).toBe(true);

    // Same-group socket-holding child must have been SIGKILLed (ESRCH).
    expect(existsSync(holderPidFile)).toBe(true);
    const holderPid = Number(readFileSync(holderPidFile, 'utf8').trim());
    let holderErrCode: string | undefined;
    try {
      process.kill(holderPid, 0);
    } catch (err) {
      holderErrCode = (err as NodeJS.ErrnoException).code;
    }
    expect(holderErrCode).toBe('ESRCH');

    const completeDeadline = Date.now() + 10_000;
    while (Date.now() < completeDeadline && fixture.completions.length === 0) {
      await Bun.sleep(100);
    }
    expect(fixture.completions.length).toBe(1);
    expect(fixture.completions[0]!.messageId).toBe('msg-pgrp-holder-1');
    expect(fixture.completions[0]!.body.content).toBe('turn-finished-ok');
    expect(fixture.onlineDroppedToZeroAfterReady).toBe(false);

    const logText = readFileSync(join(fixture.dir, 'bridge.log'), 'utf8');
    expect(logText).toContain('"event":"bridge.handover_timeout"');
    expect(logText).toContain('"event":"bridge.handover_force_kill"');
    expect(logText).toContain('"event":"bridge.handover_aborted"');
    expect(logText).not.toContain('"event":"bridge.handover_recovery_failed"');
    expect(logText).not.toContain('"event":"bridge.drain_complete"');
    expect(logText).not.toContain('"event":"bridge.stopped"');
  } finally {
    for (const file of [leaderPidFile, holderPidFile]) {
      if (existsSync(file)) {
        const pid = Number(readFileSync(file, 'utf8').trim());
        if (Number.isFinite(pid) && pid > 0) {
          try { process.kill(-pid, 'SIGKILL'); } catch { /* already dead */ }
          try { process.kill(pid, 'SIGKILL'); } catch { /* already dead */ }
        }
      }
    }
    await fixture.cleanup();
  }
}, 30_000);

test('activity-aware default drain keeps actively-progressing long turn alive past drain idle window', async () => {
  const handoverFlag = 'active-handover-ready.flag';
  const fixture = createHandoverFixture({
    fakeCliScript: `#!/bin/sh
# Emit live progress while waiting for handover to finish, then continue emitting for >3x drain idle window.
w=0
while [ ! -f "$PWD/${handoverFlag}" ] && [ "$w" -lt 80 ]; do
  printf '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"pre-%d","name":"Bash","input":{"command":"echo pre-%d"}}]}}\\n' "$w" "$w"
  sleep 0.2
  w=$((w + 1))
done
i=1
while [ "$i" -le 10 ]; do
  printf '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"tool-%d","name":"Bash","input":{"command":"echo step-%d"}}]}}\\n' "$i" "$i"
  sleep 0.3
  i=$((i + 1))
done
printf '{"type":"result","subtype":"success","session_id":"sess-active","result":"turn-survived-drain-ok"}\\n'
`,
    envOverrides: {
      BUBAI_TURN_IDLE_TIMEOUT_MS: '6000',
      BUBAI_DRAIN_IDLE_TIMEOUT_MS: '1000',
      BUBAI_TURN_HEARTBEAT_MS: '250',
      BUBAI_DRAIN_MAX_TIMEOUT_MS: '25000',
    },
  });
  try {
    const startRes = await fixture.runCli('start', '--mode', 'direct');
    expect(startRes.code, startRes.stderr).toBe(0);
    const oldPid = JSON.parse((await fixture.runCli('status', '--json')).stdout).bridge.pid as number;

    fixture.dispatchTurn('conn-1', 'active-drain-1');
    await fixture.waitForActiveTurns(1);
    const startedDeadline = Date.now() + 10_000;
    while (Date.now() < startedDeadline && fixture.wsProgressEvents.length === 0) {
      await Bun.sleep(50);
    }
    expect(fixture.wsProgressEvents.length).toBeGreaterThanOrEqual(1);

    // Default `bub restart` without --timeout-ms uses activity-aware drain
    const restartRes = await fixture.runCli('restart', '--mode', 'direct', '--json');
    expect(restartRes.code, restartRes.stderr).toBe(0);

    const handoverDeadline = Date.now() + 10_000;
    let newPid = oldPid;
    while (Date.now() < handoverDeadline) {
      const st = await sendRawIpc(fixture.dir, 'status');
      if (st && typeof st.pid === 'number' && st.pid !== oldPid && st.state === 'online') {
        newPid = st.pid;
        break;
      }
      await Bun.sleep(60);
    }
    expect(newPid).not.toBe(oldPid);
    writeFileSync(join(fixture.dir, handoverFlag), 'ready');

    const completeDeadline = Date.now() + 15_000;
    while (Date.now() < completeDeadline && fixture.completions.length === 0) {
      await Bun.sleep(80);
    }
    expect(fixture.completions.length).toBe(1);
    expect(
      fixture.completions[0]!.body.status,
      JSON.stringify({
        completion: fixture.completions[0],
        progressPosts: fixture.progressPosts.map((p) => ({ ts: new Date(p.ts).toISOString(), merge: p.body.merge, activeLabel: (p.body.progress as any)?.activeLabel })),
        log: readFileSync(join(fixture.dir, 'bridge.log'), 'utf8'),
      }),
    ).toBe('completed');
    expect(fixture.completions[0]!.body.content).toBe('turn-survived-drain-ok');
    expect(fixture.onlineDroppedToZeroAfterReady).toBe(false);

    const logDeadline = Date.now() + 5_000;
    let logText = '';
    while (Date.now() < logDeadline) {
      logText = readFileSync(join(fixture.dir, 'bridge.log'), 'utf8');
      if (logText.includes('"event":"bridge.drain_complete"')) break;
      await Bun.sleep(50);
    }
    expect(logText).toContain('"drainMode":"activity"');
    expect(logText).toContain('"timeoutMs":null');
    expect(logText).toContain('"event":"bridge.drain_complete"');
    expect(logText).toContain('"drained":true,"remaining":0');
  } finally {
    await fixture.cleanup();
  }
}, 40_000);

test('post-handover cross-daemon delegate keeps draining parent turn alive and merges progress', async () => {
  const indexEntry = resolve(import.meta.dir, 'index.ts');
  const flagName = 'handover-ready.flag';
  const fixture = createHandoverFixture({
    fakeCliScript: `#!/bin/sh
# Wait until handover to replacement daemon completes, emitting periodic stdout while waiting.
w=0
while [ ! -f "$PWD/${flagName}" ] && [ "$w" -lt 80 ]; do
  printf '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"wait-%d","name":"Bash","input":{"command":"echo waiting-%d"}}]}}\\n' "$w" "$w"
  sleep 0.25
  w=$((w + 1))
done
# Now produce ZERO stdout while delegating to Helper Bot via the replacement daemon for >1.8x parent idle & drain idle windows.
${JSON.stringify(process.execPath)} ${JSON.stringify(indexEntry)} agent delegate --agent "Helper Bot" --prompt "sub work" --silent >/dev/null
rc=$?
if [ "$rc" -ne 0 ]; then
  printf '{"type":"result","subtype":"error","session_id":"sess-xd","result":"delegate-failed-%d"}\\n' "$rc"
  exit 0
fi
printf '{"type":"result","subtype":"success","session_id":"sess-xd","result":"parent-finished-after-cross-daemon-delegate"}\\n'
`,
    helperCliScript: `#!/bin/sh
i=1
while [ "$i" -le 20 ]; do
  printf '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"sub-%d","name":"Bash","input":{"command":"echo sub-%d"}}]}}\\n' "$i" "$i"
  sleep 0.5
  i=$((i + 1))
done
printf '{"type":"result","subtype":"success","session_id":"sess-helper","result":"helper-finished-ok"}\\n'
`,
    envOverrides: {
      BUBAI_TURN_IDLE_TIMEOUT_MS: '6500',
      BUBAI_DRAIN_IDLE_TIMEOUT_MS: '6800',
      BUBAI_TURN_HEARTBEAT_MS: '400',
      BUBAI_DRAIN_MAX_TIMEOUT_MS: '60000',
    },
  });
  try {
    const startRes = await fixture.runCli('start', '--mode', 'direct');
    expect(startRes.code, startRes.stderr).toBe(0);
    const oldPid = JSON.parse((await fixture.runCli('status', '--json')).stdout).bridge.pid as number;

    fixture.dispatchTurn('conn-1', 'xdaemon-1');
    await fixture.waitForActiveTurns(1);
    const startedDeadline = Date.now() + 10_000;
    while (Date.now() < startedDeadline && fixture.wsProgressEvents.length === 0) {
      await Bun.sleep(50);
    }
    expect(fixture.wsProgressEvents.length).toBeGreaterThanOrEqual(1);

    const restartRes = await fixture.runCli('restart', '--mode', 'direct', '--json');
    expect(restartRes.code, restartRes.stderr).toBe(0);

    const handoverDeadline = Date.now() + 10_000;
    let newPid = oldPid;
    while (Date.now() < handoverDeadline) {
      const st = await sendRawIpc(fixture.dir, 'status');
      if (st && typeof st.pid === 'number' && st.pid !== oldPid && st.state === 'online') {
        newPid = st.pid;
        break;
      }
      await Bun.sleep(60);
    }
    expect(newPid).not.toBe(oldPid);

    // Signal parent CLI (still running in old draining daemon) to invoke `bub agent delegate` against new daemon.
    writeFileSync(join(fixture.dir, flagName), 'ready');

    const completeDeadline = Date.now() + 30_000;
    while (Date.now() < completeDeadline && fixture.completions.length === 0) {
      await Bun.sleep(100);
    }
    expect(fixture.completions.length).toBe(1);
    expect(
      fixture.completions[0]!.body.status,
      JSON.stringify({
        completion: fixture.completions[0],
        progressPosts: fixture.progressPosts.map((p) => ({ ts: new Date(p.ts).toISOString(), merge: p.body.merge, activeLabel: (p.body.progress as any)?.activeLabel })),
        log: readFileSync(join(fixture.dir, 'bridge.log'), 'utf8'),
      }),
    ).toBe('completed');
    expect(fixture.completions[0]!.body.content).toBe('parent-finished-after-cross-daemon-delegate');

    // Cross-daemon progress fallback must use { merge: true } to avoid clobbering parent steps.
    const mergedProgress = fixture.progressPosts.filter(
      (p) => p.messageId === 'msg-xdaemon-1' && p.body.merge === true,
    );
    expect(mergedProgress.length).toBeGreaterThanOrEqual(1);

    const logDeadline = Date.now() + 5_000;
    let logText = '';
    while (Date.now() < logDeadline) {
      logText = readFileSync(join(fixture.dir, 'bridge.log'), 'utf8');
      if (logText.includes('"event":"bridge.drain_complete"')) break;
      await Bun.sleep(50);
    }
    expect(logText).toContain('"event":"bridge.drain_complete"');
    expect(logText).toContain('"drained":true,"remaining":0');
    // Marker file must be cleaned up when the turn finishes.
    expect(existsSync(join(fixture.dir, 'turn-activity', 'msg-xdaemon-1.ts'))).toBe(false);
  } finally {
    await fixture.cleanup();
  }
}, 50_000);

test('counterexample: truly silent hung turn during activity-aware drain times out and exits cleanly', async () => {
  const fixture = createHandoverFixture({
    fakeCliScript: `#!/bin/sh
sleep 30
`,
    envOverrides: {
      BUBAI_TURN_IDLE_TIMEOUT_MS: '0',
      BUBAI_DRAIN_IDLE_TIMEOUT_MS: '500',
      BUBAI_DRAIN_MAX_TIMEOUT_MS: '15000',
    },
  });
  try {
    const startRes = await fixture.runCli('start', '--mode', 'direct');
    expect(startRes.code, startRes.stderr).toBe(0);
    const oldPid = JSON.parse((await fixture.runCli('status', '--json')).stdout).bridge.pid as number;

    fixture.dispatchTurn('conn-1', 'hung-drain-1');
    await fixture.waitForActiveTurns(1);

    const restartRes = await fixture.runCli('restart', '--mode', 'direct', '--json');
    expect(restartRes.code, restartRes.stderr).toBe(0);

    const completeDeadline = Date.now() + 10_000;
    while (Date.now() < completeDeadline && fixture.completions.length === 0) {
      await Bun.sleep(80);
    }
    expect(fixture.completions.length).toBe(1);
    expect(fixture.completions[0]!.messageId).toBe('msg-hung-drain-1');
    expect(fixture.completions[0]!.body.status).toBe('interrupted');
    expect(fixture.completions[0]!.body.content).toBe('本地 bub 排空超时已重启，本次回复已中断');

    const logDeadline = Date.now() + 5_000;
    let logText = '';
    while (Date.now() < logDeadline) {
      logText = readFileSync(join(fixture.dir, 'bridge.log'), 'utf8');
      if (logText.includes('"event":"bridge.stopped"')) break;
      await Bun.sleep(50);
    }
    expect(logText).toContain(`"pid":${oldPid}`);
    expect(logText).toContain('"event":"bridge.drain_complete"');
    expect(logText).toContain('"drained":false,"remaining":1');
    expect(logText).toContain('"event":"bridge.stopped"');
  } finally {
    await fixture.cleanup();
  }
}, 30_000);

test('counterexample: explicit --timeout-ms and --timeout-ms 0 enforce strict wall-clock cutover even on active turns', async () => {
  const activeLoopScript = `#!/bin/sh
i=1
while [ "$i" -le 120 ]; do
  printf '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"loop-%d","name":"Bash","input":{"command":"echo loop-%d"}}]}}\\n' "$i" "$i"
  sleep 0.1
  i=$((i + 1))
done
`;

  // 1) Explicit --timeout-ms 450 cuts off actively outputting turn at ~450ms
  const fixtureFixed = createHandoverFixture({ fakeCliScript: activeLoopScript });
  try {
    const startRes = await fixtureFixed.runCli('start', '--mode', 'direct');
    expect(startRes.code, startRes.stderr).toBe(0);

    fixtureFixed.dispatchTurn('conn-1', 'fixed-cap-1');
    await fixtureFixed.waitForActiveTurns(1);

    const restartRes = await fixtureFixed.runCli('restart', '--mode', 'direct', '--timeout-ms', '450', '--json');
    expect(restartRes.code, restartRes.stderr).toBe(0);

    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline && fixtureFixed.completions.length === 0) {
      await Bun.sleep(80);
    }
    expect(fixtureFixed.completions.length).toBe(1);
    expect(fixtureFixed.completions[0]!.body.status).toBe('interrupted');
    expect(fixtureFixed.completions[0]!.body.content).toBe('本地 bub 排空超时已重启，本次回复已中断');

    const logText = readFileSync(join(fixtureFixed.dir, 'bridge.log'), 'utf8');
    expect(logText).toContain('"drainMode":"fixed"');
    expect(logText).toContain('"timeoutMs":450');
    expect(logText).toContain('"drained":false,"remaining":1');
  } finally {
    await fixtureFixed.cleanup();
  }

  // 2) Explicit --timeout-ms 0 cuts over immediately without hanging indefinitely
  const fixtureZero = createHandoverFixture({ fakeCliScript: activeLoopScript });
  try {
    const startRes = await fixtureZero.runCli('start', '--mode', 'direct');
    expect(startRes.code, startRes.stderr).toBe(0);

    fixtureZero.dispatchTurn('conn-1', 'zero-cap-1');
    await fixtureZero.waitForActiveTurns(1);

    const restartRes = await fixtureZero.runCli('restart', '--mode', 'direct', '--timeout-ms', '0', '--json');
    expect(restartRes.code, restartRes.stderr).toBe(0);

    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline && fixtureZero.completions.length === 0) {
      await Bun.sleep(80);
    }
    expect(fixtureZero.completions.length).toBe(1);
    expect(fixtureZero.completions[0]!.body.status).toBe('interrupted');

    const logText = readFileSync(join(fixtureZero.dir, 'bridge.log'), 'utf8');
    expect(logText).toContain('"drainMode":"fixed"');
    expect(logText).toContain('"timeoutMs":0');
    expect(logText).toContain('"drained":false,"remaining":1');
  } finally {
    await fixtureZero.cleanup();
  }
}, 30_000);

test('counterexample: runaway active loop hits BUBAI_DRAIN_MAX_TIMEOUT_MS safety ceiling and CLI rejects invalid --timeout-ms', async () => {
  const fixture = createHandoverFixture({
    fakeCliScript: `#!/bin/sh
i=1
while [ "$i" -le 120 ]; do
  printf '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"spin-%d","name":"Bash","input":{"command":"echo spin-%d"}}]}}\\n' "$i" "$i"
  sleep 0.1
  i=$((i + 1))
done
`,
    envOverrides: {
      BUBAI_DRAIN_IDLE_TIMEOUT_MS: '5000',
      BUBAI_DRAIN_MAX_TIMEOUT_MS: '650',
    },
  });
  try {
    // Reject malformed --timeout-ms values instead of silently coercing to 0 or NaN
    for (const badArgs of [
      ['restart', '--timeout-ms', 'abc'],
      ['restart', '--timeout-ms', ''],
      ['restart', '--timeout-ms', '-1'],
      ['stop', '--drain', '--timeout-ms', 'nope'],
    ]) {
      const bad = await fixture.runCli(...badArgs);
      expect(bad.code).not.toBe(0);
      expect(bad.stderr + bad.stdout).toContain('Invalid --timeout-ms');
    }

    const startRes = await fixture.runCli('start', '--mode', 'direct');
    expect(startRes.code, startRes.stderr).toBe(0);

    fixture.dispatchTurn('conn-1', 'max-cap-1');
    await fixture.waitForActiveTurns(1);

    const restartRes = await fixture.runCli('restart', '--mode', 'direct', '--json');
    expect(restartRes.code, restartRes.stderr).toBe(0);

    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline && fixture.completions.length === 0) {
      await Bun.sleep(80);
    }
    expect(fixture.completions.length).toBe(1);
    expect(fixture.completions[0]!.messageId).toBe('msg-max-cap-1');
    expect(fixture.completions[0]!.body.status).toBe('interrupted');
    expect(fixture.completions[0]!.body.content).toBe('本地 bub 排空超时已重启，本次回复已中断');

    const logText = readFileSync(join(fixture.dir, 'bridge.log'), 'utf8');
    expect(logText).toContain('"drainMode":"activity"');
    expect(logText).toContain('"drained":false,"remaining":1');
  } finally {
    await fixture.cleanup();
  }
}, 30_000);

test('default restart drain waits for silent live turn without killing it on idle when watchdogs are unset', async () => {
  const fixture = createHandoverFixture({
    fakeCliScript: `#!/bin/sh
# Emit one initial step, then stay completely silent for 2.2s while draining before completing.
printf '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"silent-1","name":"Bash","input":{"command":"echo start"}}]}}\\n'
sleep 2.2
printf '{"type":"result","subtype":"success","session_id":"sess-silent-drain","result":"silent-turn-survived-default-drain"}\\n'
`,
    envOverrides: {
      BUBAI_TURN_IDLE_TIMEOUT_MS: '',
      BUBAI_DRAIN_IDLE_TIMEOUT_MS: '',
      BUBAI_DRAIN_MAX_TIMEOUT_MS: '25000',
    },
  });
  try {
    const startRes = await fixture.runCli('start', '--mode', 'direct');
    expect(startRes.code, startRes.stderr).toBe(0);

    fixture.dispatchTurn('conn-1', 'silent-default-drain-1');
    await fixture.waitForActiveTurns(1);

    const restartRes = await fixture.runCli('restart', '--mode', 'direct', '--json');
    expect(restartRes.code, restartRes.stderr).toBe(0);

    const completeDeadline = Date.now() + 15_000;
    while (Date.now() < completeDeadline && fixture.completions.length === 0) {
      await Bun.sleep(80);
    }
    expect(fixture.completions.length).toBe(1);
    expect(fixture.completions[0]!.messageId).toBe('msg-silent-default-drain-1');
    expect(fixture.completions[0]!.body.status).toBe('completed');
    expect(fixture.completions[0]!.body.content).toBe('silent-turn-survived-default-drain');

    const logDeadline = Date.now() + 5_000;
    let logText = '';
    while (Date.now() < logDeadline) {
      logText = readFileSync(join(fixture.dir, 'bridge.log'), 'utf8');
      if (logText.includes('"event":"bridge.drain_complete"')) break;
      await Bun.sleep(50);
    }
    expect(logText).toContain('"drainMode":"activity"');
    expect(logText).toContain('"drained":true,"remaining":0');
  } finally {
    await fixture.cleanup();
  }
}, 30_000);

test('in-place retry with stale 100m cross-daemon turn-activity marker completes without false timeout (and genuine silence still stalls accurately)', async () => {
  // 1) Positive path: stale 100m marker exists on disk (and is even re-written mid-turn)
  // while a retried turn with the same messageId runs across multiple heartbeat ticks.
  const fixture = createHandoverFixture({
    fakeCliScript: `#!/bin/sh
printf '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"retry-1","name":"Bash","input":{"command":"echo retry-step-1"}}]}}\\n'
sleep 0.4
printf '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"retry-2","name":"Bash","input":{"command":"echo retry-step-2"}}]}}\\n'
sleep 0.4
printf '{"type":"result","subtype":"success","session_id":"sess-retry","result":"retry-completed-ok"}\\n'
`,
    envOverrides: {
      BUBAI_TURN_IDLE_TIMEOUT_MS: '6000',
      BUBAI_TURN_HEARTBEAT_MS: '120',
    },
  });
  try {
    const startRes = await fixture.runCli('start', '--mode', 'direct');
    expect(startRes.code, startRes.stderr).toBe(0);

    const activityDir = join(fixture.dir, 'turn-activity');
    const markerFile = join(activityDir, 'msg-retry-stale-1.ts');
    mkdirSync(activityDir, { recursive: true });
    const staleTs = String(Date.now() - 100 * 60_000);
    writeFileSync(markerFile, staleTs);

    fixture.dispatchTurn('conn-1', 'retry-stale-1');
    await fixture.waitForActiveTurns(1);

    // Wait until the turn actually produces progress, then simulate a racing stale write
    // arriving mid-turn after the initial onTurnRequested clear.
    const progressDeadline = Date.now() + 8_000;
    while (Date.now() < progressDeadline && fixture.wsProgressEvents.length === 0) {
      await Bun.sleep(40);
    }
    expect(fixture.wsProgressEvents.length).toBeGreaterThanOrEqual(1);
    mkdirSync(activityDir, { recursive: true });
    writeFileSync(markerFile, staleTs);

    const completeDeadline = Date.now() + 12_000;
    while (Date.now() < completeDeadline && fixture.completions.length === 0) {
      await Bun.sleep(60);
    }
    expect(fixture.completions.length).toBe(1);
    expect(fixture.completions[0]!.messageId).toBe('msg-retry-stale-1');
    expect(fixture.completions[0]!.body.status, JSON.stringify(fixture.completions[0]!.body)).toBe('completed');
    expect(fixture.completions[0]!.body.content).toBe('retry-completed-ok');
    expect(existsSync(markerFile)).toBe(false);
  } finally {
    await fixture.cleanup();
  }

  // 2) Counterexample: genuine silence after turn start still times out cleanly
  // without inheriting the 100m stale timestamp from disk.
  const silentFixture = createHandoverFixture({
    fakeCliScript: `#!/bin/sh
sleep 30
`,
    envOverrides: {
      BUBAI_TURN_IDLE_TIMEOUT_MS: '1200',
      BUBAI_TURN_HEARTBEAT_MS: '120',
    },
  });
  try {
    const startRes = await silentFixture.runCli('start', '--mode', 'direct');
    expect(startRes.code, startRes.stderr).toBe(0);

    const activityDir = join(silentFixture.dir, 'turn-activity');
    const markerFile = join(activityDir, 'msg-retry-silent-1.ts');
    mkdirSync(activityDir, { recursive: true });
    writeFileSync(markerFile, String(Date.now() - 100 * 60_000));

    const dispatchedAt = Date.now();
    silentFixture.dispatchTurn('conn-1', 'retry-silent-1');

    const completeDeadline = Date.now() + 10_000;
    while (Date.now() < completeDeadline && silentFixture.completions.length === 0) {
      await Bun.sleep(60);
    }
    const elapsedMs = Date.now() - dispatchedAt;
    expect(silentFixture.completions.length).toBe(1);
    expect(silentFixture.completions[0]!.messageId).toBe('msg-retry-silent-1');
    expect(silentFixture.completions[0]!.body.status).toBe('timeout');
    expect(silentFixture.completions[0]!.body.content).toBe('Turn timed out: no agent activity for 1m');
    expect(elapsedMs).toBeGreaterThanOrEqual(1000);
    expect(existsSync(markerFile)).toBe(false);
  } finally {
    await silentFixture.cleanup();
  }
}, 30_000);
