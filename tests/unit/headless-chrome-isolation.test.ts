import { describe, expect, it } from 'bun:test';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { CHROME_HEADLESS_ISOLATION_ARGS } from '../e2e/browser-cdp';

const REPO_ROOT = path.resolve(import.meta.dir, '../..');
const EXCLUDED_DIRS = new Set(['node_modules', 'dist', 'artifacts']);
const IGNORED_FILES = new Set([
  'tests/e2e/browser-cdp.ts',
  'tests/unit/no-keychain-access.test.ts',
  'tests/unit/headless-chrome-isolation.test.ts',
]);

function collectTsFiles(rootDir: string, out: string[] = []): string[] {
  if (!existsSync(rootDir)) return out;
  for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const fullPath = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      if (EXCLUDED_DIRS.has(entry.name)) continue;
      collectTsFiles(fullPath, out);
      continue;
    }
    if (entry.isFile() && /\.[cm]?[jt]sx?$/.test(entry.name)) {
      out.push(fullPath);
    }
  }
  return out;
}

export function hasHeadlessChromeIsolation(content: string): boolean {
  const hasExplicitFlags =
    content.includes('--disable-extensions') &&
    content.includes('--disable-background-networking');
  const usesSharedConstant =
    content.includes('...CHROME_HEADLESS_ISOLATION_ARGS') ||
    (content.match(/\bCHROME_HEADLESS_ISOLATION_ARGS\b/g)?.length ?? 0) >= 2;
  return hasExplicitFlags || usesSharedConstant;
}

describe('Headless Chrome E2E isolation guard', () => {
  it('shared CHROME_HEADLESS_ISOLATION_ARGS disables extensions and background networking', () => {
    expect(CHROME_HEADLESS_ISOLATION_ARGS).toContain('--disable-extensions');
    expect(CHROME_HEADLESS_ISOLATION_ARGS).toContain('--disable-background-networking');
  });

  it('counterexamples: flags Chrome launchers missing either isolation flag', () => {
    expect(
      hasHeadlessChromeIsolation(
        "spawn(chrome, ['--headless=new', '--use-mock-keychain', '--password-store=basic'])",
      ),
    ).toBe(false);
    expect(hasHeadlessChromeIsolation("spawn(chrome, ['--headless=new', '--disable-extensions'])")).toBe(false);
    expect(hasHeadlessChromeIsolation("spawn(chrome, ['--headless=new', '--disable-background-networking'])")).toBe(false);
    expect(hasHeadlessChromeIsolation("spawn(chrome, ['--headless=new', ...CHROME_HEADLESS_ISOLATION_ARGS])")).toBe(true);
  });

  it('every test or fixture launching headless Chrome passes CHROME_HEADLESS_ISOLATION_ARGS', () => {
    const files = collectTsFiles(path.join(REPO_ROOT, 'tests'));
    const chromeLaunchers: string[] = [];
    const missingGuards: string[] = [];

    for (const filePath of files) {
      const rel = path.relative(REPO_ROOT, filePath).split(path.sep).join('/');
      if (IGNORED_FILES.has(rel)) continue;
      const content = readFileSync(filePath, 'utf8');
      const launchesChrome =
        content.includes('--headless') || /\bfindChromeBinary\b/.test(content);
      if (!launchesChrome) continue;

      chromeLaunchers.push(rel);
      if (!hasHeadlessChromeIsolation(content)) {
        missingGuards.push(rel);
      }
    }

    expect(chromeLaunchers.length).toBeGreaterThanOrEqual(13);
    expect(missingGuards).toEqual([]);
  });
});
