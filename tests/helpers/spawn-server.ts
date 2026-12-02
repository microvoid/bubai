import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';

export type ServerTarget = 'api';

export interface SpawnServerOptions {
  target?: ServerTarget;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  stdio?: ['ignore' | 'pipe', 'pipe', 'pipe'];
}

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');

export function resolveServerTarget(): ServerTarget {
  return 'api';
}

export function resolveServerCommand(): {
  target: ServerTarget;
  command: string;
  args: string[];
} {
  return {
    target: 'api',
    command: 'node',
    args: [path.join(REPO_ROOT, 'apps/api/dist/main.js')],
  };
}

export function spawnServerProcess(options: SpawnServerOptions = {}): ChildProcess {
  const { command, args } = resolveServerCommand();
  return spawn(command, args, {
    cwd: options.cwd ?? REPO_ROOT,
    env: options.env ?? process.env,
    stdio: options.stdio ?? ['ignore', 'pipe', 'pipe'],
  });
}

export async function waitForServerHealth(
  baseUrl: string,
  timeoutMs = 20_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl.replace(/\/+$/, '')}/healthz`);
      if (res.ok) return;
      lastError = new Error(`HTTP ${res.status}`);
    } catch (err) {
      lastError = err;
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(
    `Server at ${baseUrl} did not become healthy within ${timeoutMs}ms: ${String(lastError)}`,
  );
}
