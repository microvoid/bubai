import { test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { saveCliConfig, loadCliConfig } from './config';
import { openSessions } from '@bubx/bot-adapters/direct';

test('old profiles keep login and new agents and bindings survive reload', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'direct-config-'));
  try {
    saveCliConfig({ token: 'fixture' }, dir);
    expect(loadCliConfig(dir).localAgents).toBeUndefined();
    saveCliConfig(
      {
        localAgents: [
          {
            cliId: 'codex',
            externalId: 'stable',
            name: 'Dev',
            workingDir: dir,
            permissionMode: 'workspace-write',
          },
        ],
      },
      dir,
    );
    expect(loadCliConfig(dir).token).toBe('fixture');
    expect(loadCliConfig(dir).localAgents?.[0].externalId).toBe('stable');
    fs.writeFileSync(path.join(dir, 'sessions.json'), JSON.stringify({ 'thread-one': 'legacy' }));
    const sessions = openSessions(dir);
    expect(sessions.get('thread-one')).toBe('legacy');
    sessions.set('thread-one', 'one');
    sessions.set('thread-two', 'two');
    expect(openSessions(dir).get('thread-one')).toBe('one');
    sessions.set('thread-one');
    expect(openSessions(dir).get('thread-one')).toBeUndefined();
    expect(openSessions(dir).get('thread-two')).toBe('two');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
