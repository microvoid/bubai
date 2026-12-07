import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

/** Resolve existing symlinks and preserve any missing suffix without creating it. */
export function physicalPath(input: string): string {
  // Bun and Node may fold ".." before following links. Resolve its parent first.
  if (input.split(path.sep === '\\' ? /[\\/]/ : '/').includes('..')) {
    input = path.join(physicalPath(path.dirname(input)), path.basename(input));
  }
  try {
    return fs.realpathSync(input);
  } catch (error) {
    const parent = path.dirname(input);
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === input) throw error;
    return path.join(physicalPath(parent), path.basename(input));
  }
}

export function findExecutable(bin: string): string | undefined {
  const names = process.platform === 'win32' && !path.extname(bin) ? [bin + '.exe', bin] : [bin];
  const dirs = path.isAbsolute(bin)
    ? ['']
    : path.basename(bin) === bin
      ? (process.env.PATH || '').split(path.delimiter).filter(Boolean)
      : [];
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = path.resolve(dir, name);
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        if (fs.statSync(candidate).isFile()) return fs.realpathSync(candidate);
      } catch {
        /* Continue through PATH. */
      }
    }
  }
}

const STOPPING_KEY = Symbol.for('bubai.process.stopping');

function getStoppingSet(): Set<Promise<void>> {
  const host = globalThis as Record<symbol, Set<Promise<void>> | undefined>;
  host[STOPPING_KEY] ??= new Set<Promise<void>>();
  return host[STOPPING_KEY]!;
}

export function waitForProcessGroups() {
  return Promise.allSettled([...getStoppingSet()]);
}

export function stopProcessGroup(pid: number) {
  const stopping = getStoppingSet();
  const pending = terminate(pid);
  stopping.add(pending);
  pending.then(
    () => stopping.delete(pending),
    () => stopping.delete(pending),
  );
  return pending;
}

async function terminate(pid: number) {
  const windows = process.platform === 'win32';
  const target = windows ? pid : -pid;
  const send = (force: boolean) => {
    if (windows) {
      spawnSync('taskkill', ['/pid', String(pid), '/t', ...(force ? ['/f'] : [])], { stdio: 'ignore' });
    } else {
      process.kill(target, force ? 'SIGKILL' : 'SIGTERM');
    }
  };
  try {
    send(false);
    const deadline = performance.now() + 500;
    while (performance.now() < deadline) {
      process.kill(target, 0);
      await delay(20);
    }
    send(true);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export { TurnLimiter, type TurnLimiterHooks } from './turn-limiter.js';
