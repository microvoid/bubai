import { expect, test } from 'bun:test';
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { saveCliConfig } from './config';
import { desktopDaemonArgs, shouldReplaceDaemonVersion } from './desktop';
import { isOlderSemver } from './semver';

test('desktop protocol provisions real gateway agents in isolated state and preserves per-agent channels', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'bub-desktop-protocol-'));
  const bin = join(directory, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'codex'), '#!/bin/sh\ncat >/dev/null\necho \'{"type":"thread.started","thread_id":"fixture-session"}\'\necho \'{"type":"item.completed","item":{"type":"agent_message","text":"desktop fixture reply"}}\'\n', { mode: 0o755 });
  const provisions: Array<Record<string, unknown>> = [];
  const sockets = new Map<string, Bun.ServerWebSocket<undefined>>();
  let completion: Record<string, unknown> | undefined;
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(request, server) {
      if (new URL(request.url).pathname === '/ws/bot') {
        if (server.upgrade(request)) return;
      }
      if (new URL(request.url).pathname === '/api/agents/provision') {
        const agent = await request.json() as Record<string, unknown>;
        provisions.push(agent);
        return Response.json({ agent: { id: agent.externalId }, apiKey: 'bot_fixture' });
      }
      if (new URL(request.url).pathname.endsWith('/complete')) {
        completion = await request.json() as Record<string, unknown>;
        return Response.json({ ok: true, settled: true });
      }
      return Response.json({});
    },
    websocket: {
      message(socket, raw) {
        const event = JSON.parse(String(raw));
        if (event.type === 'bot.hello') {
          for (const agent of event.payload.agents) sockets.set(agent.id, socket);
          socket.send(JSON.stringify({ type: 'bot.welcome', payload: {
            connectionId: 'fixture', agentIds: event.payload.agents.map((agent: { id: string }) => agent.id),
          } }));
        }
      },
    },
  });
  saveCliConfig({ serverUrl: server.url.origin, token: 'private-test-token' }, directory);
  const env = { ...process.env, BUBAI_CONFIG_DIR: directory, PATH: `${bin}:${process.env.PATH}` };
  const cli = process.env.BUBAI_TEST_SIDECAR
    ? [process.env.BUBAI_TEST_SIDECAR] : [process.execPath, resolve(import.meta.dir, 'index.ts')];
  async function command(...args: string[]) {
    const proc = Bun.spawn([...cli, '_desktop', ...args], { env, stdout: 'pipe', stderr: 'pipe' });
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    expect(code, stderr).toBe(0);
    expect(stdout).not.toContain('private-test-token');
    return JSON.parse(stdout);
  }
  let daemon: ReturnType<typeof Bun.spawn> | undefined;
  try {
    expect(await command('status')).toBeNull();
    expect(await command('list')).toEqual([]);
    daemon = Bun.spawn([...cli, '_desktop', 'run'], { env, stdout: 'ignore', stderr: 'pipe' });
    const deadline = Date.now() + 10_000;
    while (!await command('status')) {
      if (Date.now() > deadline) throw new Error('Desktop daemon did not start');
      await Bun.sleep(50);
    }
    // An unclean native host exit must not strand the next foreground launch.
    daemon.kill('SIGKILL');
    await daemon.exited;
    expect(await command('status')).toBeNull();
    daemon = Bun.spawn([...cli, '_desktop', 'run'], { env, stdout: 'ignore', stderr: 'pipe' });
    const restartDeadline = Date.now() + 10_000;
    while (!await command('status')) {
      if (daemon.exitCode !== null || Date.now() > restartDeadline) throw new Error('Desktop daemon failed to recover from a stale socket');
      await Bun.sleep(50);
    }
    const first = await command('add', '--cli', 'codex', '--name', 'Desktop one', '--cwd', directory, '--channel', 'first', '--auto-reply');
    const second = await command('add', '--cli', 'codex', '--name', 'Desktop two', '--cwd', directory, '--channel', 'second');
    expect(first).toMatchObject({ name: 'Desktop one', cli: 'codex', channel: 'first', autoReply: true });
    expect(second).toMatchObject({ channel: 'second', autoReply: false });
    expect(provisions.map(agent => [agent.channelName, agent.autoReply])).toEqual([['first', true], ['second', false]]);
    expect((await command('status')).online).toBe(2);
    sockets.get(first.id)!.send(JSON.stringify({
      type: 'turn.requested', eventId: 'desktop-event', turnId: 'desktop-turn', botId: first.id, externalId: first.id,
      channel: { id: 'first', name: 'first', kind: 'channel', topic: '', replyMode: 'follow_source' },
      triggerMessage: { id: 'input', senderId: 'user', senderName: 'User', content: 'hello', attachments: [] },
      replyTarget: { channelId: 'first', messageId: 'desktop-turn' }, history: [],
      outboundApi: { endpoint: `${server.url.origin}/api/bot/messages`, botId: first.id, channelId: 'first', placeholderMessageId: 'desktop-turn' },
    }));
    const replyDeadline = Date.now() + 10_000;
    while (!completion && Date.now() < replyDeadline) await Bun.sleep(50);
    expect(completion).toMatchObject({ content: 'desktop fixture reply', status: 'completed' });
    expect(await command('list')).toHaveLength(2);
    expect(await command('remove', first.id)).toBe(true);
    expect(await command('remove', 'missing')).toBe(false);
    expect(await command('list')).toEqual([second]);
    expect(await command('stop')).toEqual({ stopped: true });
    await daemon.exited;
    expect(await command('status')).toBeNull();
  } finally {
    if (daemon && daemon.exitCode === null) { daemon.kill('SIGTERM'); await daemon.exited; }
    server.stop(true);
    rmSync(directory, { recursive: true, force: true });
  }
}, 30000);

test('desktop start/restart/stop delegates to detached CLI daemon and writes bridge.log', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'bub-desktop-daemon-'));
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch(request, server) {
      if (new URL(request.url).pathname === '/ws/bot') {
        if (server.upgrade(request)) return;
      }
      return Response.json({});
    },
    websocket: { message() {} },
  });
  saveCliConfig({ serverUrl: server.url.origin, token: 'private-test-token' }, directory);
  const env = { ...process.env, BUBAI_CONFIG_DIR: directory };
  const cli = process.env.BUBAI_TEST_SIDECAR
    ? [process.env.BUBAI_TEST_SIDECAR] : [process.execPath, resolve(import.meta.dir, 'index.ts')];
  async function command(...args: string[]) {
    const proc = Bun.spawn([...cli, '_desktop', ...args], { env, stdout: 'pipe', stderr: 'pipe' });
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    expect(code, stderr).toBe(0);
    return JSON.parse(stdout);
  }
  try {
    expect(await command('status')).toBeNull();
    const started = await command('start');
    expect(started).toMatchObject({ state: 'online', online: 0 });
    expect(typeof started.pid).toBe('number');
    expect(existsSync(join(directory, 'bridge.log'))).toBe(true);

    // Calling start again reuses the running CLI daemon without respawning.
    const reused = await command('start');
    expect(reused.pid).toBe(started.pid);
    expect(typeof reused.version).toBe('string');

    // Calling start with a newer CLI version automatically upgrades the running daemon.
    const upgradedProc = Bun.spawn([...cli, '_desktop', 'start'], {
      env: { ...env, BUBAI_TEST_CLI_VERSION: '99.99.99-test' },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [upOut, upErr, upCode] = await Promise.all([
      new Response(upgradedProc.stdout).text(),
      new Response(upgradedProc.stderr).text(),
      upgradedProc.exited,
    ]);
    expect(upCode, upErr).toBe(0);
    const upgraded = JSON.parse(upOut);
    expect(upgraded.version).toBe('99.99.99-test');
    expect(upgraded.pid).not.toBe(started.pid);

    // Calling start with an OLDER bundled CLI version must NOT downgrade or kill the newer running daemon.
    const olderProc = Bun.spawn([...cli, '_desktop', 'start'], {
      env: { ...env, BUBAI_TEST_CLI_VERSION: '0.0.1' },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [oldOut, oldErr, oldCode] = await Promise.all([
      new Response(olderProc.stdout).text(),
      new Response(olderProc.stderr).text(),
      olderProc.exited,
    ]);
    expect(oldCode, oldErr).toBe(0);
    const notDowngraded = JSON.parse(oldOut);
    expect(notDowngraded.pid).toBe(upgraded.pid);
    expect(notDowngraded.version).toBe('99.99.99-test');

    // Calling restart replaces the detached daemon with a fresh PID.
    const restarted = await command('restart');
    expect(restarted).toMatchObject({ state: 'online', online: 0 });
    expect(restarted.pid).not.toBe(upgraded.pid);

    expect(await command('stop')).toEqual({ stopped: true });
    expect(await command('status')).toBeNull();
  } finally {
    await command('stop').catch(() => {});
    server.stop(true);
    rmSync(directory, { recursive: true, force: true });
  }
}, 30000);

test('desktopDaemonArgs preserves piAgents and shouldReplaceDaemonVersion prevents semver downgrades', () => {
  expect(desktopDaemonArgs({})).toEqual(['--runtime', 'direct', '--include-desktop-botmux', '--selected-agents']);
  expect(
    desktopDaemonArgs({
      piAgents: [{ externalId: 'pi-1', name: 'Pi Bot', profile: 'default' }],
      localAgents: [
        { externalId: 'dir-1', name: 'Dir', cliId: 'codex', workingDir: '/tmp', permissionMode: 'read-only' },
      ],
    }),
  ).toEqual(['--runtime', 'direct', '--include-desktop-botmux', '--include-pi', '--selected-agents', 'dir-1']);

  expect(shouldReplaceDaemonVersion(undefined, '0.1.20')).toBe(true);
  expect(shouldReplaceDaemonVersion('0.1.20', '0.1.20')).toBe(false);
  expect(shouldReplaceDaemonVersion('0.1.20', '0.1.18')).toBe(false);
  expect(shouldReplaceDaemonVersion('0.1.18', '0.1.20')).toBe(true);
  expect(shouldReplaceDaemonVersion('0.1.20-rc.1', '0.1.20')).toBe(true);
  expect(shouldReplaceDaemonVersion('0.1.20', '0.1.20-rc.1')).toBe(false);
  expect(shouldReplaceDaemonVersion('0.1.20', '99.99.99-test')).toBe(true);
  expect(shouldReplaceDaemonVersion('99.99.99-test', '0.1.20')).toBe(false);

  expect(isOlderSemver('0.1.17', '0.1.29')).toBe(true);
  expect(isOlderSemver('0.1.29', '0.1.29')).toBe(false);
  expect(isOlderSemver('0.1.30', '0.1.29')).toBe(false);
  expect(isOlderSemver('0.1.29-rc.1', '0.1.29')).toBe(true);
  expect(isOlderSemver('0.1.29', '0.1.29-rc.1')).toBe(false);
  expect(isOlderSemver('not-a-semver', '0.1.29')).toBe(false);
  expect(isOlderSemver('0.1.17', 'not-a-semver')).toBe(false);
});

test('desktop restart from older sidecar self-restarts newer daemon without downgrading', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'bub-desktop-nodowngrade-'));
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request, srv) {
      if (new URL(request.url).pathname === '/ws/bot') {
        if (srv.upgrade(request)) return;
      }
      return Response.json({});
    },
    websocket: { message() {} },
  });
  saveCliConfig({ serverUrl: server.url.origin, token: 'private-test-token' }, directory);
  const env = { ...process.env, BUBAI_CONFIG_DIR: directory };
  const realIndex = resolve(import.meta.dir, 'index.ts');
  const oldSidecarDaemonMarker = join(directory, 'old-sidecar-spawned-daemon.txt');
  const oldSidecarEntry = join(directory, 'old-sidecar-entry.ts');
  writeFileSync(
    oldSidecarEntry,
    `import { writeFileSync } from 'node:fs';
process.env.BUBAI_TEST_CLI_VERSION = '0.1.17';
if (process.argv.includes('_bridge-daemon')) {
  writeFileSync(${JSON.stringify(oldSidecarDaemonMarker)}, process.argv.join(' '));
}
await import(${JSON.stringify(realIndex)});
`,
  );

  async function runEntry(entryPath: string, extraEnv: Record<string, string>, ...args: string[]) {
    const proc = Bun.spawn([process.execPath, entryPath, '_desktop', ...args], {
      env: { ...env, ...extraEnv },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expect(code, stderr).toBe(0);
    return JSON.parse(stdout);
  }

  try {
    // Start a newer v0.1.30 daemon using the real CLI entry.
    const started = await runEntry(realIndex, { BUBAI_TEST_CLI_VERSION: '0.1.30' }, 'start');
    expect(started).toMatchObject({ state: 'online', version: '0.1.30' });
    const oldPid = started.pid as number;

    // Invoke `_desktop restart` from an older v0.1.17 Desktop sidecar entry.
    const restarted = await runEntry(oldSidecarEntry, {}, 'restart');
    expect(restarted).toMatchObject({ state: 'online', version: '0.1.30' });
    expect(restarted.pid).not.toBe(oldPid);
    expect(existsSync(oldSidecarDaemonMarker)).toBe(false);

    expect(await runEntry(realIndex, { BUBAI_TEST_CLI_VERSION: '0.1.30' }, 'stop')).toEqual({ stopped: true });
  } finally {
    await runEntry(realIndex, {}, 'stop').catch(() => {});
    server.stop(true);
    rmSync(directory, { recursive: true, force: true });
  }
}, 30_000);

test('desktop start upgrade does not hard-kill active turn when handover fails and recovers', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'bub-desktop-start-active-'));
  const fakeCli = join(directory, 'fake-claude.sh');
  writeFileSync(
    fakeCli,
    `#!/bin/sh
sleep 2
printf '{"type":"result","subtype":"success","session_id":"sess-1","result":"desktop-active-ok"}\\n'
`,
    { mode: 0o755 },
  );

  const agentId = 'agent-desktop-active-1';
  const externalId = 'direct-claude-desktop-active-1';
  const sockets = new Map<string, Bun.ServerWebSocket<undefined>>();
  let completion: Record<string, unknown> | undefined;

  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request, srv) {
      const url = new URL(request.url);
      if (url.pathname === '/ws/bot') {
        if (srv.upgrade(request)) return;
      }
      if (url.pathname === '/api/agents/provision') {
        return Response.json({ agent: { id: agentId, externalId }, apiKey: 'bot_fixture' });
      }
      if (url.pathname.endsWith('/progress') || url.pathname.endsWith('/heartbeat')) {
        return Response.json({ ok: true });
      }
      if (url.pathname.endsWith('/complete')) {
        completion = (await request.json()) as Record<string, unknown>;
        return Response.json({ ok: true, settled: true });
      }
      return Response.json({});
    },
    websocket: {
      message(socket, raw) {
        const event = JSON.parse(String(raw));
        if (event.type === 'bot.hello') {
          for (const agent of event.payload.agents) sockets.set(agent.id, socket);
          socket.send(
            JSON.stringify({
              type: 'bot.welcome',
              payload: {
                connectionId: 'fixture',
                agentIds: event.payload.agents.map((agent: { id: string }) => agent.id),
              },
            }),
          );
        }
      },
    },
  });

  saveCliConfig(
    {
      serverUrl: server.url.origin,
      token: 'private-test-token',
      localAgents: [
        {
          externalId,
          cliId: 'claude',
          executable: fakeCli,
          workingDir: directory,
          name: 'Desktop Active Bot',
          permissionMode: 'full-access',
          concurrency: 2,
        },
      ],
    },
    directory,
  );

  const env = { ...process.env, BUBAI_CONFIG_DIR: directory };
  const realIndex = resolve(import.meta.dir, 'index.ts');
  const crashingUpgradeEntry = join(directory, 'crashing-upgrade-entry.ts');
  writeFileSync(
    crashingUpgradeEntry,
    `process.env.BUBAI_TEST_CLI_VERSION = '0.1.35';
if (process.argv.includes('_bridge-daemon')) {
  process.exit(1);
}
await import(${JSON.stringify(realIndex)});
`,
  );

  async function runEntry(entryPath: string, extraEnv: Record<string, string>, ...args: string[]) {
    const proc = Bun.spawn([process.execPath, entryPath, '_desktop', ...args], {
      env: { ...env, ...extraEnv },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expect(code, stderr).toBe(0);
    return JSON.parse(stdout);
  }

  try {
    const started = await runEntry(realIndex, { BUBAI_TEST_CLI_VERSION: '0.1.30' }, 'start');
    expect(started).toMatchObject({ state: 'online', version: '0.1.30', online: 1 });
    const oldPid = started.pid as number;

    sockets.get(agentId)!.send(
      JSON.stringify({
        type: 'turn.requested',
        eventId: 'desktop-active-evt',
        turnId: 'desktop-active-turn',
        botId: agentId,
        externalId,
        channel: { id: 'ch-1', name: 'general', kind: 'channel', topic: '', replyMode: 'mentions' },
        triggerMessage: { id: 'input-1', senderId: 'user', senderName: 'User', content: 'slow task', attachments: [] },
        replyTarget: { channelId: 'ch-1', messageId: 'desktop-active-turn' },
        history: [],
      }),
    );

    const activeDeadline = Date.now() + 5_000;
    while (Date.now() < activeDeadline) {
      const st = await runEntry(realIndex, {}, 'status');
      if (st?.activeTurns >= 1) break;
      await Bun.sleep(50);
    }

    // Attempt upgrade via `_desktop start` using an entry whose `_bridge-daemon` crashes on startup.
    // Must NOT fall through to stopDaemonAndWait() and kill the active turn.
    const startResult = await runEntry(crashingUpgradeEntry, {}, 'start');
    expect(startResult).toMatchObject({ pid: oldPid, state: 'online', version: '0.1.30' });

    const replyDeadline = Date.now() + 10_000;
    while (!completion && Date.now() < replyDeadline) await Bun.sleep(80);
    expect(completion).toMatchObject({ content: 'desktop-active-ok', status: 'completed' });

    expect(await runEntry(realIndex, {}, 'stop')).toEqual({ stopped: true });
  } finally {
    await runEntry(realIndex, {}, 'stop').catch(() => {});
    server.stop(true);
    rmSync(directory, { recursive: true, force: true });
  }
}, 30_000);

test('desktop start from older sidecar does not stop or downgrade a higher-version connecting daemon', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'bub-desktop-connecting-nodowngrade-'));
  const fakeCli = join(directory, 'fake-claude.sh');
  writeFileSync(fakeCli, '#!/bin/sh\necho ok\n', { mode: 0o755 });
  const agentId = 'agent-connecting-1';
  const externalId = 'direct-claude-connecting-1';
  let helloCount = 0;

  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request, srv) {
      const url = new URL(request.url);
      if (url.pathname === '/ws/bot') {
        if (srv.upgrade(request)) return;
      }
      if (url.pathname === '/api/agents/provision') {
        return Response.json({ agent: { id: agentId, externalId }, apiKey: 'bot_fixture' });
      }
      return Response.json({});
    },
    websocket: {
      message(socket, raw) {
        const event = JSON.parse(String(raw));
        if (event.type === 'bot.hello') {
          helloCount += 1;
          // Hold the first daemon in `connecting` (do not reply bot.welcome).
          // Only welcome subsequent connections so an accidental downgrade finishes quickly in red tests.
          if (helloCount > 1) {
            socket.send(
              JSON.stringify({
                type: 'bot.welcome',
                payload: {
                  connectionId: `fixture-${helloCount}`,
                  agentIds: event.payload.agents.map((agent: { id: string }) => agent.id),
                },
              }),
            );
          }
        }
      },
    },
  });

  saveCliConfig(
    {
      serverUrl: server.url.origin,
      token: 'private-test-token',
      localAgents: [
        {
          externalId,
          cliId: 'claude',
          executable: fakeCli,
          workingDir: directory,
          name: 'Connecting Bot',
          permissionMode: 'full-access',
          concurrency: 1,
        },
      ],
    },
    directory,
  );

  const env = { ...process.env, BUBAI_CONFIG_DIR: directory };
  const realIndex = resolve(import.meta.dir, 'index.ts');
  const oldSidecarDaemonMarker = join(directory, 'old-sidecar-connecting-spawned.txt');
  const oldSidecarEntry = join(directory, 'old-sidecar-connecting.ts');
  writeFileSync(
    oldSidecarEntry,
    `import { writeFileSync } from 'node:fs';
process.env.BUBAI_TEST_CLI_VERSION = '0.1.17';
if (process.argv.includes('_bridge-daemon')) {
  writeFileSync(${JSON.stringify(oldSidecarDaemonMarker)}, process.argv.join(' '));
}
await import(${JSON.stringify(realIndex)});
`,
  );

  async function runEntry(entryPath: string, extraEnv: Record<string, string>, ...args: string[]) {
    const proc = Bun.spawn([process.execPath, entryPath, '_desktop', ...args], {
      env: { ...env, ...extraEnv },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expect(code, stderr).toBe(0);
    return JSON.parse(stdout);
  }

  let highDaemon: ReturnType<typeof Bun.spawn> | undefined;
  try {
    highDaemon = Bun.spawn([process.execPath, realIndex, '_desktop', 'run'], {
      env: { ...env, BUBAI_TEST_CLI_VERSION: '0.1.30' },
      stdout: 'ignore',
      stderr: 'pipe',
    });

    const readyDeadline = Date.now() + 10_000;
    let initialStatus: Record<string, unknown> | null = null;
    while (Date.now() < readyDeadline) {
      if (highDaemon.exitCode !== null) {
        const stderrText = await new Response(highDaemon.stderr as ReadableStream).text();
        throw new Error(`highDaemon exited early (${highDaemon.exitCode}): ${stderrText}`);
      }
      const st = await runEntry(realIndex, { BUBAI_TEST_CLI_VERSION: '0.1.30' }, 'status');
      if (st && st.version === '0.1.30' && st.state === 'connecting' && helloCount >= 1) {
        initialStatus = st;
        break;
      }
      await Bun.sleep(80);
    }
    expect(initialStatus).not.toBeNull();
    const highPid = initialStatus!.pid as number;
    expect(initialStatus!.activeTurns).toBe(0);

    // Older v0.1.17 sidecar runs `_desktop start` while v0.1.30 daemon is `connecting`.
    // Must NOT wait-out & stopDaemonAndWait() the newer daemon.
    const startResult = await runEntry(oldSidecarEntry, {}, 'start');
    expect(startResult).toMatchObject({ pid: highPid, version: '0.1.30', state: 'connecting' });
    expect(highDaemon.exitCode).toBeNull();
    expect(existsSync(oldSidecarDaemonMarker)).toBe(false);

    const statusAfter = await runEntry(realIndex, {}, 'status');
    expect(statusAfter).toMatchObject({ pid: highPid, version: '0.1.30', state: 'connecting' });
  } finally {
    await runEntry(realIndex, {}, 'stop').catch(() => {});
    if (highDaemon && highDaemon.exitCode === null) {
      highDaemon.kill('SIGTERM');
      await highDaemon.exited;
    }
    server.stop(true);
    rmSync(directory, { recursive: true, force: true });
  }
}, 30_000);
