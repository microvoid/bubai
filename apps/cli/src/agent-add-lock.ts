import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isPidAlive } from '@bubx/bot-adapters/process';
import { getConfigPath } from './config';

interface LockRecord {
  pid: number;
  token: string;
  createdAt: number;
}

const inProcessQueues = new Map<string, Promise<void>>();

function tryAcquireFileLock(lockPath: string, token: string): boolean {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  const payload: LockRecord = { pid: process.pid, token, createdAt: Date.now() };
  try {
    fs.writeFileSync(lockPath, JSON.stringify(payload), { flag: 'wx', mode: 0o600 });
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw err;
  }
}

function tryReclaimDeadHolder(lockPath: string): void {
  const stat = fs.lstatSync(lockPath, { throwIfNoEntry: false });
  if (!stat) return;
  let holder: Partial<LockRecord> | undefined;
  try {
    holder = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as Partial<LockRecord>;
  } catch {
    // Another process may still be writing the lock payload; allow a brief grace period.
    if (Date.now() - stat.mtimeMs < 2_000) return;
  }
  if (typeof holder?.pid === 'number' && isPidAlive(holder.pid)) {
    return;
  }

  const reclaimPath = `${lockPath}.reclaim`;
  const reclaimStat = fs.lstatSync(reclaimPath, { throwIfNoEntry: false });
  if (reclaimStat && Date.now() - reclaimStat.mtimeMs > 5_000) {
    try {
      const rec = JSON.parse(fs.readFileSync(reclaimPath, 'utf8')) as { pid?: number };
      if (!rec.pid || !isPidAlive(rec.pid)) {
        fs.rmSync(reclaimPath, { force: true });
      }
    } catch {
      fs.rmSync(reclaimPath, { force: true });
    }
  }

  const reclaimToken = randomUUID();
  try {
    fs.writeFileSync(
      reclaimPath,
      JSON.stringify({ pid: process.pid, token: reclaimToken }),
      { flag: 'wx', mode: 0o600 },
    );
  } catch {
    return;
  }
  try {
    const currentStat = fs.lstatSync(lockPath, { throwIfNoEntry: false });
    if (!currentStat || currentStat.ino !== stat.ino) return;
    try {
      const currentHolder = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as Partial<LockRecord>;
      if (typeof currentHolder?.pid === 'number' && isPidAlive(currentHolder.pid)) return;
    } catch {
      if (Date.now() - currentStat.mtimeMs < 2_000) return;
    }
    fs.rmSync(lockPath, { force: true });
  } finally {
    try {
      const owned = JSON.parse(fs.readFileSync(reclaimPath, 'utf8')) as { token?: string };
      if (owned.token === reclaimToken) {
        fs.rmSync(reclaimPath, { force: true });
      }
    } catch {
      /* already cleaned */
    }
  }
}

function releaseFileLock(lockPath: string, token: string): void {
  try {
    const holder = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as Partial<LockRecord>;
    if (holder.token === token) {
      fs.rmSync(lockPath, { force: true });
    }
  } catch {
    /* lock already removed */
  }
}

export async function withAgentAddLock<T>(action: () => Promise<T>): Promise<T> {
  const lockPath = `${path.resolve(getConfigPath())}.lock`;
  const previous = inProcessQueues.get(lockPath) ?? Promise.resolve();
  let releaseInProcess!: () => void;
  const currentGate = new Promise<void>((resolve) => {
    releaseInProcess = resolve;
  });
  const chained = previous.then(() => currentGate);
  inProcessQueues.set(lockPath, chained);

  await previous;
  const token = randomUUID();
  const deadline = Date.now() + 180_000;
  try {
    while (Date.now() < deadline) {
      if (tryAcquireFileLock(lockPath, token)) {
        try {
          return await action();
        } finally {
          releaseFileLock(lockPath, token);
        }
      }
      tryReclaimDeadHolder(lockPath);
      await delay(20 + Math.random() * 40);
    }
    throw new Error(`Timed out waiting for config lock (${lockPath}).`);
  } finally {
    releaseInProcess();
    if (inProcessQueues.get(lockPath) === chained) {
      inProcessQueues.delete(lockPath);
    }
  }
}
