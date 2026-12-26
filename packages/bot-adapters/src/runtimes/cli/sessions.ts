import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writeJson } from '../../transports/gateway/state-file.js';

export const MAX_SEEN_MESSAGE_IDS = 256;

export type SessionHandoffReason =
  | 'model_or_config_change'
  | 'quota_failover'
  | 'missing_session'
  | 'manual_handoff';

export interface SessionHandoffCheckpoint {
  goal?: string;
  summary?: string;
  recentOutputs?: string[];
  workspace?: string;
  branch?: string;
  cliId?: string;
  model?: string;
  reason?: SessionHandoffReason;
  updatedAt: number;
}

export interface PendingSessionHandoff {
  summary?: string;
  reason?: SessionHandoffReason;
  requestedAt: number;
}

export interface SessionBindingMeta {
  softRevision?: string;
  canvasRevision?: number;
  handoff?: SessionHandoffCheckpoint;
  pendingHandoff?: PendingSessionHandoff | null;
}

export interface SessionBindingEntry {
  session: string;
  revision?: string;
  softRevision?: string;
  canvasRevision?: number;
  lastMessageId?: string;
  seenMessageIds?: string[];
  handoff?: SessionHandoffCheckpoint;
  pendingHandoff?: PendingSessionHandoff;
}

interface StoredSessionBindingRecord {
  session?: string;
  revision?: string;
  softRevision?: string;
  canvasRevision?: number;
  lastMessageId?: string;
  seenMessageIds?: unknown;
  handoff?: SessionHandoffCheckpoint;
  pendingHandoff?: PendingSessionHandoff;
}

export function mergeSeenMessageIds(
  existing: readonly string[] | undefined,
  additions: readonly (string | undefined | null)[],
  maxLen = MAX_SEEN_MESSAGE_IDS,
): string[] {
  const merged: string[] = [];
  const pushUnique = (raw: string | undefined | null) => {
    const id = typeof raw === 'string' ? raw.trim() : '';
    if (!id) return;
    const idx = merged.indexOf(id);
    if (idx >= 0) merged.splice(idx, 1);
    merged.push(id);
  };
  for (const id of existing ?? []) pushUnique(id);
  for (const id of additions) pushUnique(id);
  return merged.length > maxLen ? merged.slice(-maxLen) : merged;
}

function normalizeHandoff(raw: unknown): SessionHandoffCheckpoint | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Partial<SessionHandoffCheckpoint>;
  const updatedAt = typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt) ? obj.updatedAt : Date.now();
  const recentOutputs = Array.isArray(obj.recentOutputs)
    ? obj.recentOutputs.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).slice(0, 8)
    : undefined;
  const normalized: SessionHandoffCheckpoint = {
    ...(typeof obj.goal === 'string' && obj.goal.trim() ? { goal: obj.goal.trim() } : {}),
    ...(typeof obj.summary === 'string' && obj.summary.trim() ? { summary: obj.summary.trim() } : {}),
    ...(recentOutputs && recentOutputs.length > 0 ? { recentOutputs } : {}),
    ...(typeof obj.workspace === 'string' && obj.workspace.trim() ? { workspace: obj.workspace.trim() } : {}),
    ...(typeof obj.branch === 'string' && obj.branch.trim() ? { branch: obj.branch.trim() } : {}),
    ...(typeof obj.cliId === 'string' && obj.cliId.trim() ? { cliId: obj.cliId.trim() } : {}),
    ...(typeof obj.model === 'string' && obj.model.trim() ? { model: obj.model.trim() } : {}),
    ...(obj.reason ? { reason: obj.reason } : {}),
    updatedAt,
  };
  return Object.keys(normalized).length > 1 ? normalized : undefined;
}

function normalizePendingHandoff(raw: unknown): PendingSessionHandoff | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Partial<PendingSessionHandoff>;
  const requestedAt =
    typeof obj.requestedAt === 'number' && Number.isFinite(obj.requestedAt) ? obj.requestedAt : Date.now();
  return {
    ...(typeof obj.summary === 'string' && obj.summary.trim() ? { summary: obj.summary.trim() } : {}),
    ...(obj.reason ? { reason: obj.reason } : {}),
    requestedAt,
  };
}

function parseBindingRecord(binding: StoredSessionBindingRecord): SessionBindingEntry {
  const seenMessageIds = Array.isArray(binding.seenMessageIds)
    ? mergeSeenMessageIds(
        undefined,
        binding.seenMessageIds.filter((id): id is string => typeof id === 'string'),
      )
    : undefined;
  const handoff = normalizeHandoff(binding.handoff);
  const pendingHandoff = normalizePendingHandoff(binding.pendingHandoff);
  return {
    session: typeof binding.session === 'string' ? binding.session : '',
    ...(typeof binding.revision === 'string' ? { revision: binding.revision } : {}),
    ...(typeof binding.softRevision === 'string' ? { softRevision: binding.softRevision } : {}),
    ...(typeof binding.canvasRevision === 'number' && Number.isFinite(binding.canvasRevision)
      ? { canvasRevision: binding.canvasRevision }
      : {}),
    ...(binding.lastMessageId ? { lastMessageId: binding.lastMessageId } : {}),
    ...(seenMessageIds && seenMessageIds.length > 0 ? { seenMessageIds } : {}),
    ...(handoff ? { handoff } : {}),
    ...(pendingHandoff ? { pendingHandoff } : {}),
  };
}

export function openSessions(stateDir: string) {
  const fileFor = (key: string) =>
    path.join(stateDir, 'direct-sessions', createHash('sha256').update(key).digest('hex') + '.json');

  function read<T>(file: string): T | undefined {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw err;
    }
  }

  function getRawEntry(key: string): SessionBindingEntry | undefined {
    const binding = read<string | StoredSessionBindingRecord | null>(fileFor(key));
    if (binding === null) return undefined;
    if (binding && typeof binding === 'object') {
      return parseBindingRecord(binding);
    }
    if (typeof binding === 'string' && binding) {
      return { session: binding };
    }
    return undefined;
  }

  function getEntry(key: string, revision?: string, acceptLegacy = true): SessionBindingEntry | undefined {
    const binding = read<string | StoredSessionBindingRecord | null>(fileFor(key));
    if (binding === null) return undefined;
    if (binding && typeof binding === 'object') {
      const parsed = parseBindingRecord(binding);
      if (!parsed.session) return undefined;
      if (revision === undefined || parsed.revision === revision) {
        return parsed;
      }
      return undefined;
    }
    if (!acceptLegacy) return undefined;
    const legacy = binding ?? read<Record<string, string>>(path.join(stateDir, 'sessions.json'))?.[key];
    return legacy ? { session: legacy } : undefined;
  }

  return {
    getRawEntry,
    getEntry,
    get(key: string, revision?: string, acceptLegacy = true) {
      return getEntry(key, revision, acceptLegacy)?.session;
    },
    set(
      key: string,
      session?: string,
      revision?: string,
      lastMessageId?: string,
      seenMessageIds?: readonly (string | undefined | null)[],
      meta?: SessionBindingMeta,
    ) {
      // Each conversation updates its own file, including while an older daemon
      // writes sessions.json. A cleared entry must mask any legacy binding.
      const existing = getRawEntry(key);
      const normalizedSeen = seenMessageIds ? mergeSeenMessageIds(undefined, seenMessageIds) : undefined;
      const effectiveHandoff = meta?.handoff ?? existing?.handoff;
      const effectivePending =
        meta?.pendingHandoff === null
          ? undefined
          : (meta?.pendingHandoff ?? existing?.pendingHandoff);
      if (session && revision) {
        writeJson(fileFor(key), {
          session,
          revision,
          ...(meta?.softRevision ? { softRevision: meta.softRevision } : {}),
          ...(typeof meta?.canvasRevision === 'number' ? { canvasRevision: meta.canvasRevision } : {}),
          ...(lastMessageId ? { lastMessageId } : {}),
          ...(normalizedSeen && normalizedSeen.length > 0 ? { seenMessageIds: normalizedSeen } : {}),
          ...(effectiveHandoff ? { handoff: effectiveHandoff } : {}),
          ...(effectivePending ? { pendingHandoff: effectivePending } : {}),
        });
        return;
      }
      if (!session && effectiveHandoff) {
        writeJson(fileFor(key), {
          handoff: effectiveHandoff,
          ...(effectivePending ? { pendingHandoff: effectivePending } : {}),
        });
        return;
      }
      writeJson(fileFor(key), session ?? null);
    },
    recordSeen(
      key: string,
      revision: string,
      additions: readonly (string | undefined | null)[],
      lastMessageId?: string,
      meta?: SessionBindingMeta,
    ) {
      const current = getEntry(key, revision, false);
      if (!current?.session) return;
      const merged = mergeSeenMessageIds(current.seenMessageIds, additions);
      const nextSoftRevision = meta?.softRevision ?? current.softRevision;
      const nextCanvasRevision =
        typeof meta?.canvasRevision === 'number' ? meta.canvasRevision : current.canvasRevision;
      const nextHandoff = meta?.handoff ?? current.handoff;
      const nextPending =
        meta?.pendingHandoff === null
          ? undefined
          : (meta?.pendingHandoff ?? current.pendingHandoff);
      writeJson(fileFor(key), {
        session: current.session,
        revision,
        ...(nextSoftRevision ? { softRevision: nextSoftRevision } : {}),
        ...(typeof nextCanvasRevision === 'number' ? { canvasRevision: nextCanvasRevision } : {}),
        ...(lastMessageId ?? current.lastMessageId ? { lastMessageId: lastMessageId ?? current.lastMessageId } : {}),
        ...(merged.length > 0 ? { seenMessageIds: merged } : {}),
        ...(nextHandoff ? { handoff: nextHandoff } : {}),
        ...(nextPending ? { pendingHandoff: nextPending } : {}),
      });
    },
    requestHandoff(
      key: string,
      opts?: { summary?: string; reason?: SessionHandoffReason; requestedAt?: number },
    ): PendingSessionHandoff {
      const current = getRawEntry(key);
      const pendingHandoff: PendingSessionHandoff = {
        ...(opts?.summary?.trim() ? { summary: opts.summary.trim() } : {}),
        reason: opts?.reason ?? 'manual_handoff',
        requestedAt: opts?.requestedAt ?? Date.now(),
      };
      writeJson(fileFor(key), {
        ...(current?.session ? { session: current.session } : {}),
        ...(current?.revision ? { revision: current.revision } : {}),
        ...(current?.softRevision ? { softRevision: current.softRevision } : {}),
        ...(typeof current?.canvasRevision === 'number' ? { canvasRevision: current.canvasRevision } : {}),
        ...(current?.lastMessageId ? { lastMessageId: current.lastMessageId } : {}),
        ...(current?.seenMessageIds?.length ? { seenMessageIds: current.seenMessageIds } : {}),
        ...(current?.handoff ? { handoff: current.handoff } : {}),
        pendingHandoff,
      });
      return pendingHandoff;
    },
  };
}
