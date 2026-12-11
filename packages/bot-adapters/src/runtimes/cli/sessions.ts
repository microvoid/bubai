import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writeJson } from '../../transports/gateway/state-file.js';

export const MAX_SEEN_MESSAGE_IDS = 256;

export interface SessionBindingEntry {
  session: string;
  revision?: string;
  lastMessageId?: string;
  seenMessageIds?: string[];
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

  function getEntry(key: string, revision?: string, acceptLegacy = true): SessionBindingEntry | undefined {
    const binding = read<
      string | { session: string; revision: string; lastMessageId?: string; seenMessageIds?: unknown } | null
    >(fileFor(key));
    if (binding === null) return undefined;
    if (binding && typeof binding === 'object') {
      if (revision === undefined || binding.revision === revision) {
        const seenMessageIds = Array.isArray(binding.seenMessageIds)
          ? mergeSeenMessageIds(
              undefined,
              binding.seenMessageIds.filter((id): id is string => typeof id === 'string'),
            )
          : undefined;
        return {
          session: binding.session,
          revision: binding.revision,
          ...(binding.lastMessageId ? { lastMessageId: binding.lastMessageId } : {}),
          ...(seenMessageIds && seenMessageIds.length > 0 ? { seenMessageIds } : {}),
        };
      }
      return undefined;
    }
    if (!acceptLegacy) return undefined;
    const legacy = binding ?? read<Record<string, string>>(path.join(stateDir, 'sessions.json'))?.[key];
    return legacy ? { session: legacy } : undefined;
  }

  return {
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
    ) {
      // Each conversation updates its own file, including while an older daemon
      // writes sessions.json. A cleared entry must mask any legacy binding.
      const normalizedSeen = seenMessageIds ? mergeSeenMessageIds(undefined, seenMessageIds) : undefined;
      writeJson(
        fileFor(key),
        session && revision
          ? {
              session,
              revision,
              ...(lastMessageId ? { lastMessageId } : {}),
              ...(normalizedSeen && normalizedSeen.length > 0 ? { seenMessageIds: normalizedSeen } : {}),
            }
          : session ?? null,
      );
    },
    recordSeen(
      key: string,
      revision: string,
      additions: readonly (string | undefined | null)[],
      lastMessageId?: string,
    ) {
      const current = getEntry(key, revision, false);
      if (!current?.session) return;
      const merged = mergeSeenMessageIds(current.seenMessageIds, additions);
      writeJson(fileFor(key), {
        session: current.session,
        revision,
        ...(lastMessageId ?? current.lastMessageId ? { lastMessageId: lastMessageId ?? current.lastMessageId } : {}),
        ...(merged.length > 0 ? { seenMessageIds: merged } : {}),
      });
    },
  };
}
