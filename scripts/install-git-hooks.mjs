import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, symlinkSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const SOURCE_HOOK = join(REPO_ROOT, '.githooks', 'pre-commit');

if (!existsSync(SOURCE_HOOK)) {
  process.exit(0);
}

chmodSync(SOURCE_HOOK, 0o755);

let gitHooksDir = '';
try {
  // Always target the repository's local .git/hooks (never follow global core.hooksPath).
  const raw = execFileSync('git', ['rev-parse', '--git-common-dir'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
  gitHooksDir = join(resolve(REPO_ROOT, raw), 'hooks');
} catch {
  // Not inside a git worktree (e.g. Docker build) — skip silently.
  process.exit(0);
}

mkdirSync(gitHooksDir, { recursive: true });
const targetHook = join(gitHooksDir, 'pre-commit');

try {
  if (lstatSync(targetHook)) {
    unlinkSync(targetHook);
  }
} catch {
  // Target does not exist yet.
}

try {
  symlinkSync(SOURCE_HOOK, targetHook);
} catch {
  copyFileSync(SOURCE_HOOK, targetHook);
  chmodSync(targetHook, 0o755);
}

console.log(`[git-hooks] Installed pre-commit -> ${targetHook}`);
