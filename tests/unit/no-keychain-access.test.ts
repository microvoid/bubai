import { describe, expect, it } from 'bun:test';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { CHROME_NO_KEYCHAIN_ARGS } from '../e2e/browser-cdp';

const REPO_ROOT = path.resolve(import.meta.dir, '../..');
const SELF_REL_PATH = 'tests/unit/no-keychain-access.test.ts';

const SCAN_ROOTS = [
  'apps/desktop',
  'apps/mobile',
  'apps/cli',
  'apps/api',
  'apps/web',
  'packages',
  'scripts',
  'tests',
] as const;

const EXCLUDED_DIRS = new Set([
  'node_modules',
  'dist',
  'target',
  'generated',
  '.git',
  '.turbo',
  '.expo',
  '.gradle',
  'Pods',
  'web-build',
  'binaries',
  'artifacts',
]);

const EXCLUDED_REL_DIRS = new Set([
  'apps/mobile/ios',
  'apps/mobile/android',
]);

const EXCLUDED_FILE_NAMES = new Set(['Cargo.lock']);

const BINARY_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.ico',
  '.icns',
  '.woff',
  '.woff2',
  '.ttf',
  '.otf',
  '.pdf',
  '.zip',
  '.tar',
  '.gz',
  '.dmg',
  '.exe',
  '.dylib',
  '.so',
  '.node',
  '.sqlite',
  '.db',
  '.wasm',
]);

const FORBIDDEN_PATTERNS: ReadonlyArray<{ name: string; regex: RegExp }> = [
  { name: 'keyring', regex: /\bkeyring\b/ },
  { name: 'keytar', regex: /\bkeytar\b/ },
  { name: 'SecKeychain', regex: /\bSecKeychain/ },
  { name: 'SecItemAdd', regex: /\bSecItemAdd\b/ },
  { name: 'SecItemCopyMatching', regex: /\bSecItemCopyMatching\b/ },
  { name: 'security find-generic-password', regex: /\bsecurity\s+find-generic-password\b/ },
  { name: 'security add-generic-password', regex: /\bsecurity\s+add-generic-password\b/ },
  { name: 'security delete-generic-password', regex: /\bsecurity\s+delete-generic-password\b/ },
  { name: 'security create-keychain', regex: /\bsecurity\s+create-keychain\b/ },
  { name: 'security unlock-keychain', regex: /\bsecurity\s+unlock-keychain\b/ },
  { name: 'security list-keychains', regex: /\bsecurity\s+list-keychains\b/ },
  { name: 'BubAI.keychain', regex: /BubAI\.keychain/i },
  { name: 'expo-secure-store', regex: /expo-secure-store/i },
  { name: 'SecureStore', regex: /\bSecureStore\b/i },
];

function toPosixRelative(absPath: string): string {
  return path.relative(REPO_ROOT, absPath).split(path.sep).join('/');
}

function collectTextFiles(rootDir: string, out: string[] = []): string[] {
  if (!existsSync(rootDir)) return out;
  for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const fullPath = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      if (EXCLUDED_DIRS.has(entry.name)) continue;
      if (EXCLUDED_REL_DIRS.has(toPosixRelative(fullPath))) continue;
      collectTextFiles(fullPath, out);
      continue;
    }
    if (!entry.isFile()) continue;
    if (EXCLUDED_FILE_NAMES.has(entry.name)) continue;
    const ext = path.extname(entry.name).toLowerCase();
    if (BINARY_EXTENSIONS.has(ext)) continue;
    const rel = toPosixRelative(fullPath);
    if (rel === SELF_REL_PATH) continue;
    out.push(fullPath);
  }
  return out;
}

function readUtf8IfText(filePath: string): string | null {
  const size = statSync(filePath).size;
  // Skip unexpectedly large non-source artifacts (> 5 MiB)
  if (size > 5 * 1024 * 1024) return null;
  const buf = readFileSync(filePath);
  const sampleLen = Math.min(buf.length, 8192);
  for (let i = 0; i < sampleLen; i += 1) {
    if (buf[i] === 0) return null;
  }
  return buf.toString('utf8');
}

describe('OS keychain access regression guard', () => {
  it('desktop Cargo.toml does not directly depend on keyring or security-framework', () => {
    const cargoPath = path.join(REPO_ROOT, 'apps/desktop/src-tauri/Cargo.toml');
    const content = readFileSync(cargoPath, 'utf8');
    expect(content).not.toMatch(/\bkeyring\b/);
    expect(content).not.toMatch(/\bsecurity-framework\b/);
  });

  it('mobile package.json and app.config.ts do not depend on or configure expo-secure-store', () => {
    const pkgPath = path.join(REPO_ROOT, 'apps/mobile/package.json');
    const appConfigPath = path.join(REPO_ROOT, 'apps/mobile/app.config.ts');
    expect(readFileSync(pkgPath, 'utf8')).not.toMatch(/expo-secure-store/i);
    expect(readFileSync(appConfigPath, 'utf8')).not.toMatch(/expo-secure-store/i);
  });

  it('forbids OS keychain libraries, APIs, CLI commands, and legacy BubAI.keychain across codebase', () => {
    const violations: string[] = [];

    for (const relRoot of SCAN_ROOTS) {
      const files = collectTextFiles(path.join(REPO_ROOT, relRoot));
      for (const filePath of files) {
        const content = readUtf8IfText(filePath);
        if (content === null) continue;
        const rel = toPosixRelative(filePath);
        const lines = content.split(/\r?\n/);
        for (let idx = 0; idx < lines.length; idx += 1) {
          const line = lines[idx]!;
          for (const { name, regex } of FORBIDDEN_PATTERNS) {
            if (regex.test(line)) {
              violations.push(`${rel}:${idx + 1} matched forbidden pattern "${name}"`);
            }
          }
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it('shared CHROME_NO_KEYCHAIN_ARGS includes both required no-keychain flags', () => {
    expect(CHROME_NO_KEYCHAIN_ARGS).toContain('--use-mock-keychain');
    expect(CHROME_NO_KEYCHAIN_ARGS).toContain('--password-store=basic');
  });

  it('every test or fixture launching Chrome passes --use-mock-keychain and --password-store=basic', () => {
    const testFiles = collectTextFiles(path.join(REPO_ROOT, 'tests'));
    const chromeLaunchers: string[] = [];
    const missingGuards: string[] = [];

    for (const filePath of testFiles) {
      const rel = toPosixRelative(filePath);
      if (rel === 'tests/e2e/browser-cdp.ts' || rel === SELF_REL_PATH) continue;

      const content = readUtf8IfText(filePath);
      if (content === null) continue;

      const launchesChrome =
        content.includes('--headless') || /\bfindChromeBinary\b/.test(content);
      if (!launchesChrome) continue;

      chromeLaunchers.push(rel);

      const hasExplicitFlags =
        content.includes('--use-mock-keychain') && content.includes('--password-store=basic');
      const usesSharedConstant =
        content.includes('...CHROME_NO_KEYCHAIN_ARGS') ||
        (content.match(/\bCHROME_NO_KEYCHAIN_ARGS\b/g)?.length ?? 0) >= 2;

      if (!hasExplicitFlags && !usesSharedConstant) {
        missingGuards.push(rel);
      }
    }

    expect(chromeLaunchers.length).toBeGreaterThanOrEqual(10);
    expect(missingGuards).toEqual([]);
  });

  it('apps/desktop/scripts/install-local.sh unsets Apple signing env vars by default', () => {
    const scriptPath = path.join(REPO_ROOT, 'apps/desktop/scripts/install-local.sh');
    const content = readFileSync(scriptPath, 'utf8');
    expect(content).toContain('unset APPLE_SIGNING_IDENTITY');
    expect(content).toContain('APPLE_CERTIFICATE');
    expect(content).toContain('APPLE_CERTIFICATE_PASSWORD');
    expect(content).toContain('BUBAI_LOCAL_SIGN');
  });
});
