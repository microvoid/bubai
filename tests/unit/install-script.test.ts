import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const REPO_ROOT = path.resolve(import.meta.dir, '../..');
const INSTALL_SCRIPT_PATH = path.join(REPO_ROOT, 'apps/web/public/install.sh');

function runBash(args: string[], env?: Record<string, string | undefined>) {
  const proc = Bun.spawnSync(['bash', ...args], {
    cwd: REPO_ROOT,
    env: env ? { ...process.env, ...env } : process.env,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return {
    exitCode: proc.exitCode,
    stdout: new TextDecoder().decode(proc.stdout),
    stderr: new TextDecoder().decode(proc.stderr),
  };
}

describe('apps/web/public/install.sh', () => {
  test('exists, uses bash strict mode, and passes bash -n syntax validation', () => {
    expect(fs.existsSync(INSTALL_SCRIPT_PATH)).toBe(true);
    const content = fs.readFileSync(INSTALL_SCRIPT_PATH, 'utf8');
    expect(content.startsWith('#!/usr/bin/env bash\n')).toBe(true);
    expect(content).toContain('set -euo pipefail');

    const check = runBash(['-n', INSTALL_SCRIPT_PATH]);
    expect(check.exitCode, check.stderr).toBe(0);
  });

  test('supports --help with documented options and environment variables', () => {
    const res = runBash([INSTALL_SCRIPT_PATH, '--help']);
    expect(res.exitCode, res.stderr).toBe(0);
    expect(res.stdout).toContain('--server');
    expect(res.stdout).toContain('--cwd');
    expect(res.stdout).toContain('--cli');
    expect(res.stdout).toContain('--permission');
    expect(res.stdout).toContain('--community');
    expect(res.stdout).toContain('--yes');
    expect(res.stdout).toContain('--no-start');
    expect(res.stdout).toContain('--dry-run');
    expect(res.stdout).toContain('--version');
    expect(res.stdout).toContain('BUBAI_URL');
    expect(res.stdout).toContain('BUBAI_CLI_VERSION');
    expect(res.stdout).toContain('BUBAI_NO_SETUP');
  });

  test('runs --dry-run cleanly without installing packages or modifying files', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-install-dryrun-'));
    const isolatedHome = path.join(tempDir, 'home');
    const isolatedConfig = path.join(tempDir, 'config');
    const mockBinDir = path.join(tempDir, 'bin');
    fs.mkdirSync(isolatedHome, { recursive: true });
    fs.mkdirSync(isolatedConfig, { recursive: true });
    fs.mkdirSync(mockBinDir, { recursive: true });

    // Create mock node (v22.14.0) and npm in mockBinDir so the test is hermetic and fast.
    fs.writeFileSync(
      path.join(mockBinDir, 'node'),
      '#!/bin/sh\nif [ "$1" = "-v" ]; then echo "v22.14.0"; exit 0; fi\nexit 0\n',
      { mode: 0o755 },
    );
    fs.writeFileSync(
      path.join(mockBinDir, 'npm'),
      `#!/bin/sh\nif [ "$1" = "-v" ]; then echo "10.9.0"; exit 0; fi\nif [ "$1" = "prefix" ] && [ "$2" = "-g" ]; then echo "${tempDir}/npm-global"; exit 0; fi\nexit 1\n`,
      { mode: 0o755 },
    );
    fs.mkdirSync(path.join(tempDir, 'npm-global', 'bin'), { recursive: true });
    fs.mkdirSync(path.join(tempDir, 'npm-global', 'lib', 'node_modules'), { recursive: true });

    try {
      // Case 1: Dry run with no local CLIs (exercises empty bash array under set -u)
      const emptyRes = runBash(
        [
          INSTALL_SCRIPT_PATH,
          '--dry-run',
          '--server',
          'https://selfhosted.bubai.test/',
          '--cwd',
          tempDir,
          '--permission',
          'read-only',
          '--yes',
          '--no-start',
        ],
        {
          HOME: isolatedHome,
          BUBAI_CONFIG_DIR: isolatedConfig,
          PATH: `${mockBinDir}:/usr/bin:/bin`,
        },
      );
      expect(emptyRes.exitCode, emptyRes.stderr).toBe(0);
      expect(emptyRes.stdout).toContain('[dry-run]');
      expect(emptyRes.stdout).toContain('Node.js:        v22.14.0');
      expect(emptyRes.stdout).toContain('Server:         https://selfhosted.bubai.test');
      expect(emptyRes.stdout).toContain('npm install -g @bubx/cli@latest');
      expect(emptyRes.stdout).toContain(
        `bub setup --server https://selfhosted.bubai.test --cwd ${tempDir} --permission read-only --yes --no-start`,
      );
      expect(fs.readdirSync(isolatedConfig)).toEqual([]);

      // Case 2: Dry run with mock claude & codex binaries + non-writable global prefix fallback
      fs.writeFileSync(path.join(mockBinDir, 'claude'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      fs.writeFileSync(path.join(mockBinDir, 'codex'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      fs.writeFileSync(
        path.join(mockBinDir, 'npm'),
        '#!/bin/sh\nif [ "$1" = "-v" ]; then echo "10.9.0"; exit 0; fi\nif [ "$1" = "prefix" ] && [ "$2" = "-g" ]; then echo "/nonexistent/readonly-prefix"; exit 0; fi\nexit 1\n',
        { mode: 0o755 },
      );

      const fallbackRes = runBash(
        [INSTALL_SCRIPT_PATH, '--dry-run', '--version', '0.2.0'],
        {
          HOME: isolatedHome,
          BUBAI_CONFIG_DIR: isolatedConfig,
          PATH: `${mockBinDir}:/usr/bin:/bin`,
        },
      );
      expect(fallbackRes.exitCode, fallbackRes.stderr).toBe(0);
      expect(fallbackRes.stdout).toContain('@bubx/cli@0.2.0');
      expect(fallbackRes.stdout).toContain(`NPM_CONFIG_PREFIX="${isolatedHome}/.local"`);
      expect(fallbackRes.stdout).toContain('claude,codex-app');
      expect(fs.existsSync(path.join(isolatedHome, '.local'))).toBe(false);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test('does not invoke sudo automatically or access OS credential stores', () => {
    const content = fs.readFileSync(INSTALL_SCRIPT_PATH, 'utf8');
    // Check non-comment lines never execute sudo
    const codeLines = content
      .split(/\r?\n/)
      .filter((line) => !line.trimStart().startsWith('#'));
    const codeBody = codeLines.join('\n');
    expect(codeBody).not.toMatch(/(?:^|[;&|(\s])sudo\s+/m);

    // Construct prohibited credential-store patterns dynamically so the repository-wide
    // regression guard does not match literals in this test file itself.
    const forbiddenTokens = [
      ['security', 'find-generic-password'].join(' '),
      ['security', 'add-generic-password'].join(' '),
      ['security', 'unlock-keychain'].join(' '),
      ['key', 'ring'].join(''),
      ['key', 'tar'].join(''),
      ['Sec', 'Keychain'].join(''),
    ];
    for (const token of forbiddenTokens) {
      expect(content).not.toContain(token);
    }
  });
});
