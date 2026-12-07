import { expect, test } from 'bun:test';
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { saveCliConfig } from './config';
import { desktopDaemonArgs, shouldReplaceDaemonVersion } from './desktop';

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
});
