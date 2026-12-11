import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

function createHandoverFixture(opts?: { fakeCliSleepSec?: number; envOverrides?: Record<string, string> }) {
  const dir = mkdtempSync(join(tmpdir(), 'bub-handover-'));
  const fakeCli = join(dir, 'fake-claude.sh');
  const sleepSec = opts?.fakeCliSleepSec ?? 1.5;
  writeFileSync(
    fakeCli,
    `#!/bin/sh
sleep ${sleepSec}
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
