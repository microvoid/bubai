import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writeJson } from '../../transports/gateway/state-file.js';

export interface SessionBindingEntry {
  session: string;
  revision?: string;
  lastMessageId?: string;
}

export function openSessions(stateDir: string) {
  const fileFor = (key: string) => path.join(stateDir, 'direct-sessions', createHash('sha256').update(key).digest('hex') + '.json');

  function read<T>(file: string): T | undefined {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw err;
    }
  }
  function getEntry(key: string, revision?: string, acceptLegacy = true): SessionBindingEntry | undefined {
    const binding = read<string | { session: string; revision: string; lastMessageId?: string } | null>(fileFor(key));
    if (binding === null) return undefined;
    if (binding && typeof binding === 'object') {
      if (revision === undefined || binding.revision === revision) {
        return {
          session: binding.session,
          revision: binding.revision,
          ...(binding.lastMessageId ? { lastMessageId: binding.lastMessageId } : {}),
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
    set(key: string, session?: string, revision?: string, lastMessageId?: string) {
      // Each conversation updates its own file, including while an older daemon
      // writes sessions.json. A cleared entry must mask any legacy binding.
      writeJson(
        fileFor(key),
        session && revision
          ? { session, revision, ...(lastMessageId ? { lastMessageId } : {}) }
          : session ?? null,
      );
    },
  };
}
