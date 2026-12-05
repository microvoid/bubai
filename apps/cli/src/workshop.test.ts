import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  expandHomePath,
  renderInstructionsTemplate,
  resolveWorkshopSkills,
  runPreflightChecks,
} from './workshop';

test('renderInstructionsTemplate interpolates config placeholders and appends credit confirmation', () => {
  const rendered = renderInstructionsTemplate(
    '默认画幅：{{config.defaultAspectRatio}}，目录：{{config.workingDir}}。',
    { defaultAspectRatio: '16:9', workingDir: '~/dreamina-workspace', confirmCredits: true },
  );
  expect(rendered).toContain('默认画幅：16:9');
  expect(rendered).toContain('目录：~/dreamina-workspace');
  expect(rendered).toContain('消耗积分前请先向用户确认预估消耗');
});

test('expandHomePath resolves ~ and ~/ paths', () => {
  expect(expandHomePath('~')).toBe(homedir());
  expect(expandHomePath('~/dreamina-workspace')).toBe(join(homedir(), 'dreamina-workspace'));
});

test('resolveWorkshopSkills resolves direct SKILL.md paths and directories', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bub-workshop-skill-'));
  try {
    const skillDir = join(dir, 'custom-skill');
    mkdirSync(skillDir, { recursive: true });
    const skillFile = join(skillDir, 'SKILL.md');
    writeFileSync(skillFile, '# Custom skill');

    const resolved = resolveWorkshopSkills([skillDir, skillFile, '/nonexistent/SKILL.md']);
    expect(resolved).toEqual([realpathSync(skillFile)]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runPreflightChecks evaluates binary, command, and env checks', () => {
  process.env.__BUB_TEST_PREFLIGHT_VAR = 'ok';
  try {
    const results = runPreflightChecks([
      {
        id: 'bin-node',
        label: 'Check node',
        check: { type: 'binary', bin: process.execPath, installHint: 'install runtime' },
      },
      {
        id: 'cmd-pass',
        label: 'Check echo',
        check: { type: 'command', cmd: 'echo ready', expectExitCode: 0, fixHint: 'fix echo' },
      },
      {
        id: 'cmd-fail',
        label: 'Check fail',
        check: { type: 'command', cmd: 'exit 2', expectExitCode: 0, fixHint: 'run login' },
      },
      {
        id: 'env-ok',
        label: 'Check env',
        check: { type: 'env', name: '__BUB_TEST_PREFLIGHT_VAR', hint: 'export var' },
      },
    ]);

    expect(results.map((r) => [r.id, r.ok])).toEqual([
      ['bin-node', true],
      ['cmd-pass', true],
      ['cmd-fail', false],
      ['env-ok', true],
    ]);
    expect(results[2]?.hint).toBe('run login');
  } finally {
    delete process.env.__BUB_TEST_PREFLIGHT_VAR;
  }
});
