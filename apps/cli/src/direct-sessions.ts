import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getConfigPath, writeJson } from './config';

export function openSessions(dir?: string) {
  const root = path.dirname(getConfigPath(dir));
  const fileFor = (key: string) => path.join(root, 'direct-sessions', createHash('sha256').update(key).digest('hex') + '.json');

  function read<T>(file: string): T | undefined {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw err;
    }
  }
  return {
    get(key: string) {
      const session = read<string | null>(fileFor(key));
      if (session !== undefined) return session ?? undefined;
      return read<Record<string, string>>(path.join(root, 'sessions.json'))?.[key];
    },
    set(key: string, session?: string) {
      // Each conversation updates its own file, including while an older daemon
      // writes sessions.json. A cleared entry must mask any legacy binding.
      writeJson(fileFor(key), session ?? null);
    },
  };
}
