import { test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { saveCliConfig, loadCliConfig } from './config';
import { configureAgents, configureHydratedAgent, configuredAgents } from './direct-config';
import { openSessions } from '@bubx/bot-adapters/runtimes/cli';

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

    // Builtin hydrated profile without --timeout-ms leaves timeoutMs undefined (no implicit 25m hard cap)
    const fakeDreamina = path.join(binDir, 'dreamina-canvas');
    fs.writeFileSync(fakeDreamina, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const dreaminaSaved = configureHydratedAgent({
      adapter: 'codex',
      profile: 'dreamina',
      name: 'Dreamina No Cap',
      cwd: dir,
    });
    expect(dreaminaSaved.timeoutMs).toBeUndefined();

    // Empty or whitespace --timeout-ms is rejected
    expect(() =>
      configureHydratedAgent({
        adapter: 'codex',
        bin: 'my-tool',
        name: 'Bad Timeout Bot',
        'timeout-ms': '   ',
      }),
    ).toThrow('Invalid --timeout-ms');
  } finally {
    if (prevConfigDir === undefined) delete process.env.BUBAI_CONFIG_DIR;
    else process.env.BUBAI_CONFIG_DIR = prevConfigDir;
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('configureAgents supports --turn-mode serial|parallel, warns on writable parallel, and rejects invalid values', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'turn-mode-config-'));
  const binDir = path.join(dir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, 'codex'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });

  const prevConfigDir = process.env.BUBAI_CONFIG_DIR;
  const prevPath = process.env.PATH;
  process.env.BUBAI_CONFIG_DIR = dir;
  process.env.PATH = `${binDir}:${prevPath ?? ''}`;
  try {
    const defaultWarnings: string[] = [];
    const [defaultBot] = configureAgents({ cli: 'codex', cwd: dir, name: 'Default Mode' }, defaultWarnings);
    expect(defaultBot?.turnMode).toBe('parallel');
    expect(defaultWarnings).toHaveLength(0);

    const warnings: string[] = [];
    const [parallelWritable] = configureAgents(
      { cli: 'codex', cwd: dir, name: 'Parallel Dev', permission: 'workspace-write', 'turn-mode': 'parallel', concurrency: '5' },
      warnings,
    );
    expect(parallelWritable?.turnMode).toBe('parallel');
    expect(parallelWritable?.concurrency).toBe(5);
    expect(warnings.some((w) => w.includes('--turn-mode parallel'))).toBe(true);

    const readOnlyWarnings: string[] = [];
    const [parallelReadOnly] = configureAgents(
      { cli: 'codex', cwd: dir, name: 'Parallel Review', permission: 'read-only', 'turn-mode': 'parallel' },
      readOnlyWarnings,
    );
    expect(parallelReadOnly?.turnMode).toBe('parallel');
    expect(parallelReadOnly?.concurrency).toBeUndefined();
    expect(readOnlyWarnings).toHaveLength(0);

    const loaded = configuredAgents();
    expect(loaded.find((a) => a.name === 'Parallel Dev')?.turnMode).toBe('parallel');
    expect(loaded.find((a) => a.name === 'Parallel Dev')?.concurrency).toBe(5);
    expect(loaded.find((a) => a.name === 'Parallel Review')?.turnMode).toBe('parallel');

    // Updating without --turn-mode / --concurrency preserves existing values; explicit overrides update them.
    const [preserved] = configureAgents({ cli: 'codex', cwd: dir, name: 'Parallel Dev' });
    expect(preserved?.turnMode).toBe('parallel');
    expect(preserved?.concurrency).toBe(5);

    const [switched] = configureAgents({ cli: 'codex', cwd: dir, name: 'Parallel Dev', 'turn-mode': 'serial', concurrency: '2' });
    expect(switched?.turnMode).toBe('serial');
    expect(switched?.concurrency).toBe(2);

    expect(() =>
      configureAgents({ cli: 'codex', cwd: dir, name: 'Bad Mode', 'turn-mode': 'bogus' }),
    ).toThrow('Expected --turn-mode serial|parallel');
    expect(() =>
      configureAgents({ cli: 'codex', cwd: dir, name: 'Bad Concurrency', concurrency: '0' }),
    ).toThrow('Expected --concurrency <positive integer>');
  } finally {
    if (prevConfigDir === undefined) delete process.env.BUBAI_CONFIG_DIR;
    else process.env.BUBAI_CONFIG_DIR = prevConfigDir;
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
