import { waitForProcessGroups } from '@bubx/agent/process';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { getConfigPath, loadCliConfig } from './config';
import { startRuntime } from './runtime';
import type { RuntimeMode } from './direct-config';
import { type BotmuxBridgeOptions } from '@bubx/bot-adapters/runtimes/botmux';

export type Status = { supportsActivation?: boolean; supportsDirectPresets?: boolean; supportsToolHydration?: boolean; legacyOwnerPid?: number; mode: RuntimeMode; piAgents?: string[]; directAgents: string[]; state: 'connecting' | 'online'; pid: number; online: number };

export type DaemonScope = 'main' | 'companion';

function socketPath(namespace: DaemonScope = 'main') {
  const scope = createHash('sha256').update(path.resolve(getConfigPath())).digest('hex').slice(0, 24);
  if (process.platform === 'win32') return '\\\\.\\pipe\\bub-' + scope + (namespace === 'companion' ? '-companion' : '');
  // Unix socket paths have a small platform limit, even for deeply nested configs.
  const dir = path.join('/tmp', `bub-${os.userInfo().uid}-${scope}`);
  fs.mkdirSync(dir, { mode: 0o700, recursive: true });
  const st = fs.lstatSync(dir);
  if (!st.isDirectory() || st.uid !== os.userInfo().uid || (st.mode & 0o077)) {
    throw new Error(`Unsafe bridge runtime directory: ${dir}`);
  }
  return path.join(dir, namespace === 'companion' ? 'companion.sock' : 'bridge.sock');
}

const activationTimeoutMs = 60_000;

function sendDaemonCommand(command: string, scope: DaemonScope, timeoutMs: number): Promise<Status | null> {
  return new Promise((resolve, reject) => {
    const req = net.createConnection(socketPath(scope), () => req.write(command + '\n'));
    let body = '';
    req.setEncoding('utf8').on('data', part => { body += part; });
    req.on('end', () => {
      try {
        const response = JSON.parse(body);
        if (response.error) throw new Error(response.error);
        resolve(response);
      } catch (err) { reject(err); }
    });
    req.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT' || err.code === 'ECONNREFUSED') resolve(null);
      else reject(err);
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error('Local bridge did not respond')));
  });
}

export function daemonRequest(stop = false, scope: DaemonScope = 'main') {
  return sendDaemonCommand(stop ? 'stop' : 'status', scope, 3000);
}

export async function activateOnDaemon(ids: string[], scope: DaemonScope = 'main') {
  const response = await sendDaemonCommand('activate ' + JSON.stringify(ids), scope, activationTimeoutMs + 5000);
  if (!response?.supportsActivation) throw new Error('The bridge changed during activation. Retry the add command.');
}

async function clearStaleSocket(scope: DaemonScope) {
  if (process.platform === 'win32') return;
  const socket = socketPath(scope);
  const stale = fs.lstatSync(socket, { throwIfNoEntry: false });
  if (stale?.isSocket() && !await daemonRequest(false, scope)) {
    const current = fs.lstatSync(socket, { throwIfNoEntry: false });
    if (current?.ino === stale.ino) fs.rmSync(socket, { force: true });
  }
}

export async function runDaemon(
  options: BotmuxBridgeOptions & { includeDesktopBotmux?: boolean }, mode: RuntimeMode, concurrency?: number, selectedAgents?: string[],
  scope: DaemonScope = 'main', legacyOwnerPid?: number,
) {
  const online = new Set<string>();
  let bridge: Awaited<ReturnType<typeof startRuntime>> | undefined;
  function status(): Status {
    return {
      supportsActivation: true,
      supportsDirectPresets: true,
      supportsToolHydration: true,
      ...(legacyOwnerPid ? { legacyOwnerPid } : {}),
      state: bridge && bridge.agentIds.every(id => online.has(id)) ? 'online' : 'connecting',
      mode: bridge?.mode ?? mode,
      pid: process.pid,
      online: online.size,
      directAgents: bridge?.directIds.filter(id => online.has(id)) ?? [],
      piAgents: bridge?.piIds.filter(id => online.has(id)) ?? [],
    };
  }

  async function activate(command: string) {
    const ids: unknown = JSON.parse(command.slice('activate '.length));
    if (!Array.isArray(ids) || !ids.length || ids.some(id => typeof id !== 'string' || !id)) {
      throw new Error('Expected a list of configured agent IDs');
    }
    const deadline = Date.now() + activationTimeoutMs;
    while (!closing && !bridge && Date.now() < deadline) await delay(100);
    if (!bridge || closing) throw new Error('Bridge unavailable during agent activation');
    await bridge.activateAgents(ids);
    while (!closing && Date.now() < deadline) {
      if (ids.every(id => online.has(bridge!.agentIdFor(id) ?? ''))) return;
      await delay(100);
    }
    throw new Error('The gateway did not confirm the added agents online. Check bridge.log and retry.');
  }

  const server = net.createServer(client => {
    client.on('error', () => client.destroy());
    client.setTimeout(3000, () => client.destroy());
    let input = '';
    function read(chunk: string) {
      input += chunk;
      if (input.length > 65536) { client.destroy(); return; }
      const end = input.indexOf('\n');
      if (end < 0) return;
      client.off('data', read);
      const command = input.slice(0, end).trim();
      if (command.startsWith('activate ')) {
        client.setTimeout(activationTimeoutMs + 5000);
        void activate(command).then(
          () => client.end(JSON.stringify(status())),
          error => client.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) })),
        );
        return;
      }
      client.end(JSON.stringify(status()));
      if (command === 'stop') shutdown();
    }
    client.setEncoding('utf8').on('data', read);
  });
  let ownerWatch: NodeJS.Timeout | undefined;
  let configWatcher: fs.FSWatcher | undefined;
  let configReloadTimer: NodeJS.Timeout | undefined;
  let closing = false;
  function shutdown() {
    if (closing) return;
    closing = true;
    clearInterval(ownerWatch);
    clearTimeout(configReloadTimer);
    configWatcher?.close();
    bridge?.stop();
    server.close(() => { void waitForProcessGroups().then(() => process.exit(0)); });
  }
  const socket = socketPath(scope);
  await clearStaleSocket(scope);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socket, resolve);
  });
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
  try {
    if (scope === 'companion') {
      const isOwnerRunning = async () => (await daemonRequest())?.pid === legacyOwnerPid;
      if (!legacyOwnerPid || !await isOwnerRunning()) throw new Error('The previous bridge is no longer running.');
      // The replacement daemon takes over registrations on the next full start.
      ownerWatch = setInterval(() => {
        void isOwnerRunning().then(running => { if (!running) shutdown(); }).catch(() => {});
      }, 2_000);
      ownerWatch.unref();
    } else {
      await stopDaemonAndWait('companion');
    }
    bridge = await startRuntime({
      ...options,
      onReady: info => info.agentIds.forEach(id => online.add(id)),
      onDisconnect: ids => ids.forEach(id => online.delete(id)),
    }, mode, concurrency, selectedAgents);

    // Hot-reload Direct agent config changes (model, reasoningEffort, name, etc.) for subsequent turns.
    const configPath = path.resolve(getConfigPath());
    const configDir = path.dirname(configPath);
    const configBase = path.basename(configPath);
    if (fs.existsSync(configDir)) {
      const scheduleConfigReload = () => {
        if (closing || !bridge) return;
        clearTimeout(configReloadTimer);
        configReloadTimer = setTimeout(() => {
          if (closing || !bridge) return;
          try {
            const hosted = new Set(bridge.directExternalIds);
            const configured = (loadCliConfig().localAgents ?? [])
              .map(agent => agent.externalId)
              .filter(id => hosted.has(id));
            if (!configured.length) return;
            void bridge.activateAgents(configured).catch((err) => {
              if (!closing) {
                console.error(JSON.stringify({
                  ts: new Date().toISOString(),
                  event: 'bridge.config_reload_failed',
                  error: err instanceof Error ? err.message : String(err),
                }));
              }
            });
          } catch (err) {
            if (!closing) {
              console.error(JSON.stringify({
                ts: new Date().toISOString(),
                event: 'bridge.config_reload_failed',
                error: err instanceof Error ? err.message : String(err),
              }));
            }
          }
        }, 250);
        configReloadTimer.unref();
      };
      try {
        configWatcher = fs.watch(configDir, (_eventType, filename) => {
          if (!filename || String(filename) === configBase) scheduleConfigReload();
        });
        configWatcher.on('error', () => {});
        configWatcher.unref();
      } catch {
        // Ignore watch errors on unsupported filesystems; explicit `bub reload` still works.
      }
    }
  } catch (err) {
    clearInterval(ownerWatch);
    clearTimeout(configReloadTimer);
    configWatcher?.close();
    server.close();
    throw err;
  }
}

export async function stopDaemonAndWait(scope: DaemonScope) {
  const stopped = await daemonRequest(true, scope);
  if (!stopped) return null;
  const deadline = Date.now() + 10_000;
  while ((await daemonRequest(false, scope))?.pid === stopped.pid) {
    if (Date.now() >= deadline) throw new Error('The local bridge did not stop in time.');
    await delay(50);
  }
  return stopped;
}

export async function startDaemon(prepareArgs: () => Promise<string[]>, scope: DaemonScope = 'main', quiet = false) {
  let status = await daemonRequest(false, scope);
  if (status) {
    const deadline = Date.now() + 10_000;
    while (status?.state === 'connecting' && Date.now() < deadline) {
      await delay(150);
      status = await daemonRequest(false, scope);
    }
    if (status?.state === 'online') {
      if (!quiet) console.log(`Bridge already running (${status.state}, PID ${status.pid}).`);
      return;
    }
    if (status) {
      await stopDaemonAndWait(scope);
    }
  }
  const args = await prepareArgs();
  const dir = path.dirname(getConfigPath());
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const log = path.join(dir, scope === 'companion' ? 'bridge-companion.log' : 'bridge.log');
  const fd = fs.openSync(log, 'a', 0o600);
  const child = (() => {
    try {
      return spawn(process.execPath, [process.argv[1]!, '_bridge-daemon', ...args], {
        detached: true, stdio: ['ignore', fd, fd, 'ipc'],
      });
    } finally { fs.closeSync(fd); }
  })();
  let failure: string | undefined;
  child.on('error', err => { failure = err.message; });
  child.on('message', msg => { if (typeof msg === 'string') failure = msg; });
  try {
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      status = await daemonRequest(false, scope);
      if (status?.state === 'online') {
        if (!quiet) console.log(`Bridge online: ${status.online} bot(s), PID ${status.pid}.`);
        return;
      }
      if (!status && (failure || child.exitCode !== null || child.signalCode)) {
        throw new Error(failure || `Bridge exited. See ${log}`);
      }
      await delay(150);
    }
    child.kill();
    throw new Error(`Timed out waiting for gateway registration. See ${log}`);
  } finally {
    if (child.connected) child.disconnect();
    child.unref();
  }
}
