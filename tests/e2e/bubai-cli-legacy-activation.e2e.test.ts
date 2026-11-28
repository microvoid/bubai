import { expect, test } from 'bun:test';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execute = promisify(execFile);

test('adding a Direct agent preserves a 0.1.5 Botmux bridge and a subsequent start takes over its companion', async () => {
  const root = path.resolve(import.meta.dir, '../..');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-legacy-'));
  const entry = path.join(dir, 'cli.mjs');
  const hash = createHash('sha256').update(path.join(dir, 'config.json')).digest('hex').slice(0, 24);
  const runtimeDir = path.join('/tmp', `bub-${os.userInfo().uid}-${hash}`);
  const socket = process.platform === 'win32' ? '\\\\.\\pipe\\bub-' + hash : path.join(runtimeDir, 'bridge.sock');
  if (process.platform !== 'win32') fs.mkdirSync(runtimeDir, { mode: 0o700 });

  // Version 0.1.5 replies to unknown commands with status and only understands stop.
  const legacy = net.createServer(client => {
    client.once('data', command => {
      client.end(JSON.stringify({ mode: 'botmux', directAgents: [], piAgents: [], state: 'online', online: 5, pid: process.pid }));
      if (command.toString().trim() === 'stop') legacy.close();
    });
  });
  const registrations: string[] = [];
  const api = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch(req, server) {
      const route = new URL(req.url).pathname;
      if (route === '/ws/bot' && server.upgrade(req)) return;
      if (route === '/api/agents') return Response.json({ agents: [] });
      if (route === '/api/instance') return Response.json({});
      return new Response(null, { status: 404 });
    },
    websocket: {
      message(socket, frame) {
        const message = JSON.parse(String(frame));
        if (message.type !== 'bot.hello') return;
        const ids = message.payload.agents.map((agent: { id: string }) => agent.id);
        registrations.push(...ids);
        socket.send(JSON.stringify({ type: 'bot.welcome', payload: { connectionId: crypto.randomUUID(), agentIds: ids } }));
      },
    },
  });
  const env = {
    ...process.env, BUBAI_CONFIG_DIR: dir, BUBAI_URL: api.url.origin, BUBAI_TOKEN: 'bot_fixture',
    PATH: dir + path.delimiter + process.env.PATH,
  };
  const bub = (...args: string[]) => execute('node', [entry, ...args], { cwd: dir, env, timeout: 15_000 });
  const status = async () => JSON.parse((await bub('status', '--json')).stdout).bridge;
  try {
    await execute(path.join(root, 'apps/cli/node_modules/.bin/esbuild'), [
      path.join(root, 'apps/cli/src/index.ts'), '--bundle', '--platform=node', '--format=esm', '--target=node22', '--outfile=' + entry,
    ]);
    await new Promise<void>((resolve, reject) => legacy.once('error', reject).listen(socket, resolve));
    fs.writeFileSync(path.join(dir, 'grok'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
    const add = ['agent', 'add', '--cli', 'grok', '--cwd', dir, '--name', 'Fixture Grok'];
    await bub(...add);
    const current = await status();
    expect(current).toMatchObject({ mode: 'hybrid', online: 6, pid: process.pid });
    expect(current.directAgents).toHaveLength(1);
    const [id] = current.directAgents;
    await bub(...add);
    expect(registrations).toEqual([id]);

    // A replacement must retire the old companion before registering the same ID itself.
    await new Promise<void>(resolve => legacy.close(() => resolve()));
    await bub('start', '--mode', 'direct');
    const replacement = await status();
    expect(replacement.pid).not.toBe(process.pid);
    expect(replacement).toMatchObject({ mode: 'direct', online: 1, directAgents: [id] });
    expect(registrations).toEqual([id, id]);
    await bub('stop');
    expect(await status()).toBeNull();
  } finally {
    if (fs.existsSync(entry)) await bub('stop').catch(() => {});
    if (legacy.listening) legacy.close();
    api.stop(true);
    fs.rmSync(dir, { recursive: true, force: true });
    if (process.platform !== 'win32') fs.rmSync(runtimeDir, { recursive: true, force: true });
  }
}, 35_000);
