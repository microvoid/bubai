import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';

export const DEFAULT_TURN_ACTIVITY_TTL_MS = 24 * 3600 * 1000;
const SAFE_TURN_ID_RE = /^[a-zA-Z0-9._-]{1,128}$/;

function safeTurnActivityFilename(turnId: string): string {
  const trimmed = turnId.trim();
  if (SAFE_TURN_ID_RE.test(trimmed) && trimmed !== '.' && trimmed !== '..') {
    return `${trimmed}.ts`;
  }
  return `${createHash('sha256').update(trimmed).digest('hex')}.ts`;
}

export function turnActivityFilePath(stateDir: string, turnId: string): string {
  return path.join(stateDir, 'turn-activity', safeTurnActivityFilename(turnId));
}

/**
 * Records cross-daemon turn activity on disk so a draining legacy daemon can observe
 * liveness from post-handover `bub chat post` / `bub agent delegate` calls routed to
 * the replacement daemon.
 */
export function touchCrossDaemonTurnActivity(
  stateDir: string | undefined,
  turnId: string | undefined,
  now = Date.now(),
): void {
  if (!stateDir || !turnId?.trim()) return;
  try {
    const dir = path.join(stateDir, 'turn-activity');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = turnActivityFilePath(stateDir, turnId);
    const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
    fs.writeFileSync(tmp, String(Math.floor(now)), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch {
    /* Best-effort cross-daemon liveness marker; never fail the caller. */
  }
}

export function readCrossDaemonTurnActivity(
  stateDir: string | undefined,
  turnId: string | undefined,
  now = Date.now(),
): number | undefined {
  if (!stateDir || !turnId?.trim()) return undefined;
  const file = turnActivityFilePath(stateDir, turnId);
  try {
    const raw = fs.readFileSync(file, 'utf8').trim();
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.min(parsed, now);
    }
    const st = fs.statSync(file);
    return Math.min(st.mtimeMs, now);
  } catch {
    return undefined;
  }
}

export function clearCrossDaemonTurnActivity(
  stateDir: string | undefined,
  turnId: string | undefined,
): void {
  if (!stateDir || !turnId?.trim()) return;
  try {
    fs.rmSync(turnActivityFilePath(stateDir, turnId), { force: true });
  } catch {
    /* Ignore cleanup errors. */
  }
}

export async function pruneCrossDaemonTurnActivity(
  stateDir: string | undefined,
  maxAgeMs = DEFAULT_TURN_ACTIVITY_TTL_MS,
  now = Date.now(),
): Promise<number> {
  if (!stateDir) return 0;
  const dir = path.join(stateDir, 'turn-activity');
  let removed = 0;
  try {
    const entries = await readdir(dir);
    for (const entry of entries) {
      const full = path.join(dir, entry);
      try {
        const st = await stat(full);
        if (now - st.mtimeMs >= maxAgeMs) {
          await rm(full, { force: true });
          removed += 1;
        }
      } catch {
        /* Skip racing deletions. */
      }
    }
  } catch {
    /* Directory may not exist yet. */
  }
  return removed;
}
