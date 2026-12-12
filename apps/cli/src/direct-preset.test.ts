import { afterEach, beforeEach, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { validateDirectRuntime } from '@bubx/bot-adapters/runtimes/cli';
import { loadCliConfig, saveCliConfig } from './config';
import { configureAgents, configuredAgents } from './direct-config';
import { effectiveDirectSettings, resolveDirectPreset } from './direct-preset';

let dir: string;
let savedPath: string | undefined;
let savedConfig: string | undefined;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-direct-presets-'));
  savedPath = process.env.PATH;
  savedConfig = process.env.BUBAI_CONFIG_DIR;
  process.env.PATH = dir;
  process.env.BUBAI_CONFIG_DIR = dir;
  for (const cli of ['claude', 'codex', 'grok'])
    fs.writeFileSync(path.join(dir, cli), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
});
afterEach(() => {
  if (savedPath === undefined) delete process.env.PATH;
  else process.env.PATH = savedPath;
  if (savedConfig === undefined) delete process.env.BUBAI_CONFIG_DIR;
  else process.env.BUBAI_CONFIG_DIR = savedConfig;
  fs.rmSync(dir, { recursive: true, force: true });
});

function preset(data: unknown) {
  const file = path.join(dir, 'review.botmux-preset.json');
  fs.writeFileSync(file, JSON.stringify(data));
  return file;
}

test('preset import resolves a symlink before its parent component and rejects a missing cwd', () => {
  const physical = path.join(dir, 'physical');
  fs.mkdirSync(path.join(physical, 'child'), { recursive: true });
  const alias = path.join(dir, 'link');
  fs.symlinkSync(path.join(physical, 'child'), alias, 'dir');
  const [agent] = configureAgents({ preset: 'codex-dev', cwd: alias + path.sep + '..' });
  expect(agent.workingDir).toBe(fs.realpathSync(physical));
  expect(() => configureAgents({ preset: 'codex-dev', cwd: path.join(alias, 'missing') })).toThrow();
  expect(() => configureAgents({ preset: 'codex-dev', cwd: path.join(alias, 'missing') + path.sep + '..' })).toThrow();
  expect(configuredAgents()).toHaveLength(1);
});

test('named reviewer and developer coexist, explicit overrides update only the selected record', () => {
  const [review] = configureAgents({ preset: 'codex-review', cwd: dir });
  const [dev] = configureAgents({ preset: 'codex-dev', cwd: dir });
  const [updated] = configureAgents({ preset: 'codex-review', cwd: dir, model: 'new-model' });
  expect(updated.externalId).toBe(review.externalId);
  expect(dev.externalId).not.toBe(review.externalId);
  expect(updated.permissionMode).toBe('read-only');
  expect(dev.permissionMode).toBe('workspace-write');
  expect(configuredAgents().find((agent) => agent.name === 'codex-review')?.runtime?.model).toBe(
    'new-model',
  );
  expect(loadCliConfig(dir).localAgents).toHaveLength(2);
});

test('Botmux v1 maps role and label, creates a local ID, reports the Codex mode change', () => {
  const source = preset({
    botmuxPreset: 1,
    sourceName: 'Reviewer',
    cliId: 'codex-app',
    teamRole: 'Review changes',
    model: 'from-bot',
    capability: 'Code reviewer',
    guide: 'use a different executable',
    allowedUsers: ['private-id'],
    larkAppSecret: 'private-secret',
    workingDir: '/some/other/machine',
  });
  const warnings: string[] = [];
  const [agent] = configureAgents({ preset: source, cwd: dir, model: 'override' }, warnings);
  expect(agent).toMatchObject({
    name: 'Reviewer',
    cliId: 'codex',
    workingDir: fs.realpathSync(dir),
    permissionMode: 'read-only',
    agent: { systemPrompt: 'Review changes', description: 'Code reviewer' },
    runtime: { model: 'override' },
  });
  expect(agent.externalId).toStartWith('direct-codex-');
  expect(warnings.join(' ')).toContain('codex exec');
  expect(warnings.join(' ')).toContain('allowedUsers');
  const report = JSON.stringify([warnings, agent]);
  for (const value of [
    'private-id',
    'private-secret',
    '/some/other/machine',
    'use a different executable',
  ])
    expect(report).not.toContain(value);
});

test('v2 honors caller flags, validates portable environment and reports residual settings without values', () => {
  const source = preset({
    schemaVersion: 2,
    name: 'From file',
    cli: 'codex',
    runtime: {
      model: 'preset-model',
      reasoningEffort: 'low',
      serviceTier: 'default',
      env: {
        TZ: 'Asia/Shanghai',
        LC_TIME: 'en_US.UTF-8',
        LANG: 'example-secret',
        NODE_OPTIONS: 'example-secret',
        OPENAI_API_KEY: 'example-secret',
        API_KEY: 'example-secret',
      },
    },
    agent: {
      skills: ['code-review', 'code-review'],
      systemPrompt: 'internal role',
      description: 'review',
    },
    workspace: { permission: 'workspace-write', worktree: true, cwd: '/foreign' },
    platform: { triggers: ['example-secret'] },
  });
  const warnings: string[] = [];
  const [agent] = configureAgents(
    {
      preset: source,
      name: 'Mine',
      cwd: dir,
      permission: 'read-only',
      model: 'custom-model',
      'reasoning-effort': 'high',
      'service-tier': 'priority',
    },
    warnings,
  );
  expect(agent.runtime).toEqual({
    model: 'custom-model',
    reasoningEffort: 'high',
    serviceTier: 'priority',
    workspaceMode: 'worktree',
    env: { TZ: 'Asia/Shanghai', LC_TIME: 'en_US.UTF-8' },
  });
  expect(agent.name).toBe('Mine');
  expect(agent.permissionMode).toBe('read-only');
  expect(agent.agent?.skills).toEqual(['code-review']);
  const settings = effectiveDirectSettings(agent);
  expect(settings.runtime.workspaceMode).toBe('worktree');
  expect(settings.runtime.worktreeBase).toBe('HEAD');
  expect(warnings.some((w) => w.includes('workspace.worktree'))).toBe(false);
  const report = JSON.stringify({ settings, warnings });
  for (const value of ['workspace.cwd', 'Skills', 'platform', 'NODE_OPTIONS'])
    expect(report).toContain(value);
  for (const value of ['example-secret', 'internal role', '/foreign', 'Asia/Shanghai'])
    expect(report).not.toContain(value);
  expect(JSON.stringify(loadCliConfig(dir))).not.toContain('example-secret');
});

test('unsupported runtimes, permissions, skill paths and model options fail before a write', () => {
  const invalid = [
    { cli: 'agy' },
    { cli: 'codex', workspace: { permission: 'full-access' } },
    { cli: 'codex', runtime: { reasoningEffort: 'unsupported' } },
    { cli: 'codex', agent: { skills: ['../../file'] } },
    { cli: 'codex', runtime: { model: '--remote' } },
  ];
  for (const value of invalid) {
    expect(() =>
      configureAgents({ preset: preset({ schemaVersion: 2, name: 'bad', ...value }), cwd: dir }),
    ).toThrow();
  }
  expect(loadCliConfig(dir).localAgents).toBeUndefined();
  expect(() => resolveDirectPreset({ preset: preset({ schemaVersion: 3 }) }, [])).toThrow(
    'Unsupported preset version',
  );
  expect(() => resolveDirectPreset({ preset: true }, [])).toThrow('--preset');
});

test('recognized settings unsupported for the target are reported on import; explicitly supplied flags fail', () => {
  const source = preset({
    schemaVersion: 2,
    name: 'Claude',
    cli: 'claude-code',
    runtime: { serviceTier: 'default', reasoningEffort: 'ultra' },
  });
  const warnings: string[] = [];
  const profile = resolveDirectPreset({ preset: source }, warnings);
  expect(profile.cliId).toBe('claude');
  expect(profile.runtime).toBeUndefined();
  expect(warnings.join(' ')).toContain('Not applied: runtime.serviceTier');
  expect(warnings.join(' ')).toContain('Not applied: runtime.reasoningEffort');
  expect(() => resolveDirectPreset({ preset: source, 'service-tier': 'priority' }, [])).toThrow(
    'does not support',
  );
});

test('non-preset agents retain their existing identity and local options on re-add', () => {
  const [before] = configureAgents({
    cli: 'claude',
    cwd: dir,
    model: 'sonnet',
    'reasoning-effort': 'high',
  });
  const [after] = configureAgents({ cli: 'claude', cwd: dir });
  expect(before.externalId).toBe(after.externalId);
  expect(after.permissionMode).toBe('workspace-write');
  expect(after.runtime).toEqual({ model: 'sonnet', reasoningEffort: 'high' });
  const env = {
    MY_WORKFLOW_MODE: 'fast',
    OPENAI_API_KEY: 'local-private-key',
    ANTHROPIC_BASE_URL: 'https://private.invalid',
    CLAUDE_CODE_OAUTH_TOKEN: 'another-private-key',
  };
  expect(() => validateDirectRuntime('claude', { env })).not.toThrow();
  saveCliConfig({ localAgents: [{ ...after, runtime: { ...after.runtime, env } }] }, dir);
  const [active] = configuredAgents();
  expect(active.runtime?.env).toEqual(env);
  const report = JSON.stringify(effectiveDirectSettings(active));
  for (const [key, value] of Object.entries(env)) {
    expect(report).toContain(key);
    expect(report).not.toContain(value);
  }
  for (const key of [
    'PATH',
    'NODE_OPTIONS',
    'BUBAI_TOKEN',
    'BOTMUX_DAEMON_TOKEN',
    'LD_PRELOAD',
    'CODEX_HOME',
  ]) {
    expect(() => validateDirectRuntime('codex', { env: { [key]: 'private-value' } })).toThrow(
      'reserved',
    );
  }
});

test('reimport persists profile clears through retries and leaves never-managed server fields alone', () => {
  const base = { schemaVersion: 2, cli: 'codex', name: 'Profile' };
  const add = (agent?: object) =>
    configureAgents({ preset: preset({ ...base, agent }), cwd: dir })[0];
  expect(add().agent).toBeUndefined();
  add({ description: 'Locally managed' });
  expect(add().agent).toEqual({ description: '' });
  expect(add().agent).toEqual({ description: '' });
  add({ description: 'Restored', systemPrompt: 'Role' });
  expect(add({ description: 'Updated' }).agent).toEqual({
    description: 'Updated',
    systemPrompt: '',
  });
  expect(add().agent).toEqual({ description: '', systemPrompt: '' });
  expect(loadCliConfig(dir).localAgents?.[0].agent).toEqual({ description: '', systemPrompt: '' });
});

test('workspace mode preset fields, CLI flag overrides, and parallel warning suppression', () => {
  const autoPreset = preset({
    schemaVersion: 2,
    name: 'AutoDev',
    cli: 'codex',
    workspace: { permission: 'workspace-write', mode: 'worktree-auto', base: 'origin/main' },
  });
  const presetWarnings: string[] = [];
  const [autoAgent] = configureAgents({ preset: autoPreset, cwd: dir, 'turn-mode': 'parallel' }, presetWarnings);
  expect(autoAgent.runtime).toEqual({ workspaceMode: 'worktree-auto', worktreeBase: 'origin/main' });
  expect(effectiveDirectSettings(autoAgent).runtime).toMatchObject({
    workspaceMode: 'worktree-auto',
    worktreeBase: 'origin/main',
  });
  expect(presetWarnings.some((w) => w.includes('--turn-mode parallel'))).toBe(false);

  const falseWorktreePreset = preset({
    schemaVersion: 2,
    name: 'LocalDev',
    cli: 'codex',
    workspace: { permission: 'workspace-write', worktree: false },
  });
  const localWarnings: string[] = [];
  const [localAgent] = configureAgents(
    { preset: falseWorktreePreset, cwd: dir, 'turn-mode': 'parallel' },
    localWarnings,
  );
  expect(localAgent.runtime).toEqual({ workspaceMode: 'local' });
  expect(localWarnings.some((w) => w.includes('--turn-mode parallel'))).toBe(true);

  // CLI flags --workspace / --workspace-mode / --worktree-base override preset and suppress parallel warning
  const overrideWarnings: string[] = [];
  const [overridden] = configureAgents(
    {
      preset: falseWorktreePreset,
      cwd: dir,
      'workspace-mode': 'worktree',
      'worktree-base': 'main',
      'turn-mode': 'parallel',
    },
    overrideWarnings,
  );
  expect(overridden.runtime).toEqual({ workspaceMode: 'worktree', worktreeBase: 'main' });
  expect(overrideWarnings.some((w) => w.includes('--turn-mode parallel'))).toBe(false);

  // Direct CLI --workspace worktree-auto without preset suppresses parallel warning
  const directWarnings: string[] = [];
  const [directAgent] = configureAgents(
    {
      cli: 'claude',
      cwd: dir,
      name: 'Claude Auto',
      permission: 'workspace-write',
      workspace: 'worktree-auto',
      'worktree-base': 'origin/dev',
      'turn-mode': 'parallel',
    },
    directWarnings,
  );
  expect(directAgent.runtime).toEqual({ workspaceMode: 'worktree-auto', worktreeBase: 'origin/dev' });
  expect(directWarnings.some((w) => w.includes('--turn-mode parallel'))).toBe(false);

  // Invalid workspace flags throw before persisting
  expect(() =>
    configureAgents({ cli: 'codex', cwd: dir, name: 'Bad Ws', workspace: 'invalid' }),
  ).toThrow('--workspace');
  expect(() =>
    configureAgents({ cli: 'codex', cwd: dir, name: 'Bad Base', 'worktree-base': '--bad-ref' }),
  ).toThrow('--worktree-base');
});

test('responseStyle and delegateVisibility preset fields, CLI flag overrides, and validation', () => {
  const styledPreset = preset({
    schemaVersion: 2,
    name: 'ConciseLeader',
    cli: 'codex',
    runtime: {
      responseStyle: 'concise',
      delegateVisibility: 'thread',
    },
  });
  const warnings: string[] = [];
  const [agent] = configureAgents({ preset: styledPreset, cwd: dir }, warnings);
  expect(agent.runtime).toEqual({
    responseStyle: 'concise',
    delegateVisibility: 'thread',
  });
  expect(effectiveDirectSettings(agent).runtime).toMatchObject({
    responseStyle: 'concise',
    delegateVisibility: 'thread',
  });
  expect(warnings.some((w) => w.includes('responseStyle') || w.includes('delegateVisibility'))).toBe(false);

  // CLI flags --response-style and --delegate-visibility override preset values
  const [overridden] = configureAgents({
    preset: styledPreset,
    cwd: dir,
    'response-style': 'detailed',
    'delegate-visibility': 'progress-only',
  });
  expect(overridden.runtime).toEqual({
    responseStyle: 'detailed',
    delegateVisibility: 'progress-only',
  });

  // Unset defaults reported by effectiveDirectSettings
  const [plain] = configureAgents({ cli: 'claude', cwd: dir, name: 'DefaultStyle' });
  expect(effectiveDirectSettings(plain).runtime).toMatchObject({
    responseStyle: 'balanced',
    delegateVisibility: 'progress-only',
  });

  // Invalid values rejected
  expect(() =>
    configureAgents({ cli: 'codex', cwd: dir, name: 'BadStyle', 'response-style': 'ultra-brief' }),
  ).toThrow('--response-style');
  expect(() =>
    configureAgents({ cli: 'codex', cwd: dir, name: 'BadVis', 'delegate-visibility': 'channel' }),
  ).toThrow('--delegate-visibility');
  expect(() =>
    configureAgents({
      preset: preset({ schemaVersion: 2, name: 'BadPresetStyle', cli: 'codex', runtime: { responseStyle: 'terse' } }),
      cwd: dir,
    }),
  ).toThrow('responseStyle');
  expect(() =>
    configureAgents({
      preset: preset({ schemaVersion: 2, name: 'BadPresetVis', cli: 'codex', runtime: { delegateVisibility: 'dm' } }),
      cwd: dir,
    }),
  ).toThrow('delegateVisibility');
});

test('fallbackRuntime preset overrides and CLI option whitelist include --fallback-* flags', () => {
  const fbPreset = preset({
    schemaVersion: 2,
    name: 'FallbackPresetBot',
    cli: 'codex-app',
    runtime: { model: 'gpt-6.2-sol' },
  });
  const [agent] = configureAgents({
    preset: fbPreset,
    cwd: dir,
    'fallback-cli': 'antigravity',
    'fallback-model': 'gemini-2.5-pro',
    'fallback-reasoning-effort': 'high',
  });
  expect(agent.runtime?.fallbackRuntime).toEqual({
    cliId: 'antigravity',
    model: 'gemini-2.5-pro',
    reasoningEffort: 'high',
  });
  expect(effectiveDirectSettings(agent).runtime).toMatchObject({
    fallbackRuntime: {
      cliId: 'antigravity',
      model: 'gemini-2.5-pro',
      reasoningEffort: 'high',
    },
  });

  // Guard against CLI entrypoint forgetting to whitelist --fallback-* on --preset / --profile
  const cliIndexSrc = fs.readFileSync(path.join(import.meta.dir, 'index.ts'), 'utf8');
  for (const flag of ['fallback-cli', 'fallback-model', 'fallback-reasoning-effort', 'fallback-service-tier']) {
    expect(cliIndexSrc).toContain(`'${flag}'`);
  }
});
