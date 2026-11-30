import { test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { saveCliConfig, loadCliConfig } from './config';
import { configureHydratedAgent } from './direct-config';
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

test('configureHydratedAgent wraps a standalone CLI tool with a chosen direct adapter', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hydrate-config-'));
  const binDir = path.join(dir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const fakeCodex = path.join(binDir, 'codex');
  const fakeTool = path.join(binDir, 'my-tool');
  const skillFile = path.join(dir, 'SKILL.md');
  fs.writeFileSync(fakeCodex, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  fs.writeFileSync(fakeTool, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  fs.writeFileSync(skillFile, '# My Tool Skill\nRun `my-tool gen`.\n');

  const prevConfigDir = process.env.BUBAI_CONFIG_DIR;
  const prevPath = process.env.PATH;
  process.env.BUBAI_CONFIG_DIR = dir;
  process.env.PATH = `${binDir}:${prevPath ?? ''}`;
  try {
    const saved = configureHydratedAgent({
      adapter: 'codex',
      bin: 'my-tool',
      name: 'My Tool Bot',
      skill: skillFile,
      instructions: 'Dedicated tool bot.',
      'timeout-ms': '600000',
    });
    expect(saved.cliId).toBe('codex');
    expect(saved.name).toBe('My Tool Bot');
    expect(saved.permissionMode).toBe('full-access');
    expect(saved.timeoutMs).toBe(600000);
    expect(saved.hydration?.bin).toBe(fs.realpathSync(fakeTool));
    expect(saved.hydration?.skills).toEqual([fs.realpathSync(skillFile)]);
    expect(saved.hydration?.instructions).toBe('Dedicated tool bot.');
    expect(fs.existsSync(saved.workingDir)).toBe(true);

    const reloaded = loadCliConfig(dir).localAgents ?? [];
    expect(reloaded).toHaveLength(1);
    expect(reloaded[0]?.externalId).toBe(saved.externalId);
  } finally {
    if (prevConfigDir === undefined) delete process.env.BUBAI_CONFIG_DIR;
    else process.env.BUBAI_CONFIG_DIR = prevConfigDir;
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
