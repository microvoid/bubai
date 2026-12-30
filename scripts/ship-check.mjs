#!/usr/bin/env node
/**
 * BubAI Ship Guardrail (`pnpm check:ship`).
 *
 * One fast, deterministic, zero-LLM gate run before closing or merging any iteration/fix:
 * 1. Repo & team rule integrity (`ops-sync-team.mjs --offline --skip-configs`):
 *    AGENTS.md / CLAUDE.md / docs/team/* intact, no hardcoded `--timeout-ms <digits>`,
 *    no unarchived `docs/rfc-*.md` at docs/ root.
 * 2. Tier-1 i18n check (`scripts/i18n-check.mjs`).
 * 3. Safety & anti-ceremony unit regression tests:
 *    - `tests/unit/no-keychain-access.test.ts` (OS keychain permanent redline)
 *    - `tests/unit/headless-chrome-isolation.test.ts` (headless Chrome E2E isolation guard)
 *    - `tests/unit/accessibility-static.test.ts` (static a11y floor)
 *    - `tests/unit/agent-progress-card.test.ts` (no vanity tool-count regression in settled card)
 *    - `tests/unit/message-deliverables.test.ts` (deliverables-first bar & URL safety)
 *    - `scripts/ops-sync-team.test.ts` (drift & config-sync self-test)
 * 4. API lint (`@bubai/api lint`: 400-line & depcruise architecture guard) when `apps/api/` changed or `--full`.
 * 5. Anti-theater & anti-bloat branch diff audit:
 *    - ERROR: unarchived `docs/rfc-*.md` added/modified
 *    - WARN: core runtime/API code changed with 0 accompanying test files
 *    - WARN: newly added doc under `docs/` (outside `docs/archive/`) exceeds 200 non-empty lines
 *    - WARN: feature/fix branch mixes runtime code with heavy (`>= 4`) meta-process doc edits
 *    - WARN: net production code expansion exceeds 800 lines or touches >= 10 prod files with net additions (anti-overengineering gate; deletions pass cleanly)
 *    - INFO: UI/workflow surface touched -> reminder to verify anti-ceremony & deliverables
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const defaultRepoRoot = path.resolve(__dirname, '..');

const TEST_FILE_RE = /\.(?:test|spec)\.[cm]?[jt]sx?$/i;
const CORE_RUNTIME_PREFIXES = [
  'apps/api/src/modules/',
  'apps/cli/src/',
  'packages/bot-adapters/src/',
];
const UI_WORKFLOW_PREFIXES = [
  'apps/web/src/features/messages/',
  'apps/web/src/features/channels/',
  'packages/bot-adapters/src/',
];

function getFlagValue(argv, flag) {
  const idx = argv.indexOf(flag);
  if (idx === -1 || idx + 1 >= argv.length) return undefined;
  return argv[idx + 1];
}

function normalizeRelPath(p) {
  return String(p || '').replace(/\\/g, '/').replace(/^\.\//, '');
}

function countNonEmptyLines(filePath) {
  if (!fs.existsSync(filePath)) return 0;
  try {
    const content = fs.readFileSync(filePath, 'utf8');
    return content.split(/\r?\n/).filter((line) => line.trim().length > 0).length;
  } catch {
    return 0;
  }
}

/**
 * Pure diff analyzer for anti-theater & anti-meta-factory checks.
 * @param {Array<{status: string, path: string, added?: number, deleted?: number}>} changedEntries
 * @param {string} repoRoot
 */
export function analyzeDiff(changedEntries, repoRoot = defaultRepoRoot) {
  const entries = changedEntries.map((e) => ({
    status: String(e.status || 'M').toUpperCase(),
    path: normalizeRelPath(e.path),
    added: Number.isFinite(e.added) ? Number(e.added) : 0,
    deleted: Number.isFinite(e.deleted) ? Number(e.deleted) : 0,
  }));

  const findings = [];
  const activeEntries = entries.filter((e) => !e.status.startsWith('D'));

  // Rule A (ERROR): Unarchived RFC at docs/ root
  for (const entry of activeEntries) {
    if (/^docs\/rfc-[^/]+\.md$/i.test(entry.path)) {
      findings.push({
        severity: 'error',
        kind: 'unarchived_rfc',
        file: entry.path,
        message: 'Unarchived docs/rfc-*.md detected; use a <=10-line boundary checklist or archive under docs/archive/.',
      });
    }
  }

  // Rule B (WARN): Core API/CLI/adapter runtime code changed with 0 test files
  const coreProdFiles = activeEntries.filter(
    (e) =>
      CORE_RUNTIME_PREFIXES.some((prefix) => e.path.startsWith(prefix)) &&
      /\.[cm]?[jt]sx?$/.test(e.path) &&
      !TEST_FILE_RE.test(e.path),
  );
  const touchedTestFiles = activeEntries.filter((e) => TEST_FILE_RE.test(e.path));
  if (coreProdFiles.length > 0 && touchedTestFiles.length === 0) {
    findings.push({
      severity: 'warn',
      kind: 'core_change_without_tests',
      files: coreProdFiles.map((e) => e.path),
      message: `${coreProdFiles.length} core runtime/API file(s) changed without any test file — verify real integration path + counterexamples (anti-99.4%-theater).`,
    });
  }

  // Rule C1 (WARN): Newly added long Markdown doc (>200 non-empty lines) under docs/ (excluding archive/i18n)
  for (const entry of activeEntries) {
    if (
      entry.status.startsWith('A') &&
      entry.path.startsWith('docs/') &&
      !entry.path.startsWith('docs/archive/') &&
      !entry.path.startsWith('docs/i18n/') &&
      entry.path.endsWith('.md')
    ) {
      const nonEmpty = countNonEmptyLines(path.join(repoRoot, entry.path));
      if (nonEmpty > 200) {
        findings.push({
          severity: 'warn',
          kind: 'new_long_doc',
          file: entry.path,
          lines: nonEmpty,
          message: `Newly added doc ${entry.path} has ${nonEmpty} non-empty lines (>200); prefer concise boundary lists over long RFC/plan docs.`,
        });
      }
    }
  }

  // Rule C2 (WARN): Mixing runtime code changes with heavy (>=4) meta-process doc edits
  const runtimeFiles = activeEntries.filter(
    (e) => (e.path.startsWith('apps/') || e.path.startsWith('packages/')) && !e.path.endsWith('.md'),
  );
  const metaDocFiles = activeEntries.filter(
    (e) => e.path.startsWith('docs/team/') || e.path.startsWith('.agents/'),
  );
  if (runtimeFiles.length > 0 && metaDocFiles.length >= 4) {
    findings.push({
      severity: 'warn',
      kind: 'mixed_runtime_and_meta_docs',
      message: `Mixed ${runtimeFiles.length} runtime file(s) with ${metaDocFiles.length} team/meta doc edits — keep bugfixes focused and avoid process bloat.`,
    });
  }

  // Rule E (WARN): Anti-overengineering large production code expansion (rewards deletions!)
  const prodCodeEntries = entries.filter(
    (e) =>
      (e.path.startsWith('apps/') || e.path.startsWith('packages/')) &&
      /\.[cm]?[jt]sx?$/.test(e.path) &&
      !TEST_FILE_RE.test(e.path),
  );
  const netProdLines = prodCodeEntries.reduce((sum, e) => sum + (e.added - e.deleted), 0);
  const addedProdFiles = prodCodeEntries.filter((e) => e.added > e.deleted).length;
  if (netProdLines > 800 || (addedProdFiles >= 10 && netProdLines > 300)) {
    findings.push({
      severity: 'warn',
      kind: 'large_prod_expansion',
      netProdLines,
      prodFileCount: prodCodeEntries.length,
      message: `Net +${netProdLines} non-test production lines across ${prodCodeEntries.length} file(s) — verify anti-overengineering 3-question gate & Strike-2 Kill before adding a new subsystem.`,
    });
  }

  // Rule D (INFO): UI / workflow surface touched
  const uiWorkflowFiles = activeEntries.filter((e) =>
    UI_WORKFLOW_PREFIXES.some((prefix) => e.path.startsWith(prefix)),
  );
  if (uiWorkflowFiles.length > 0) {
    findings.push({
      severity: 'info',
      kind: 'ui_workflow_anti_ceremony_reminder',
      message: `Touched ${uiWorkflowFiles.length} UI/workflow file(s) — confirm no vanity process noise and deliverables remain first-class.`,
    });
  }

  const touchesApi = entries.some((e) => e.path.startsWith('apps/api/'));

  return {
    changedCount: entries.length,
    touchesApi,
    findings,
  };
}

function collectGitChangedEntries(repoRoot, diffBase) {
  const byPath = new Map();
  const numstatByPath = new Map();

  const parseNameStatus = (output) => {
    for (const rawLine of output.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      const parts = line.split('\t');
      if (parts.length < 2) continue;
      const status = parts[0];
      const filePath = parts.length >= 3 ? parts[2] : parts[1];
      byPath.set(normalizeRelPath(filePath), status);
    }
  };

  const parseNumstat = (output) => {
    for (const rawLine of output.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      const parts = line.split('\t');
      if (parts.length < 3) continue;
      const added = parts[0] === '-' ? 0 : Number(parts[0]) || 0;
      const deleted = parts[1] === '-' ? 0 : Number(parts[1]) || 0;
      const filePath = normalizeRelPath(parts[parts.length - 1]);
      if (!filePath) continue;
      const prev = numstatByPath.get(filePath) ?? { added: 0, deleted: 0 };
      numstatByPath.set(filePath, { added: prev.added + added, deleted: prev.deleted + deleted });
    }
  };

  try {
    // 1. Committed branch diff vs base ref (default origin/main if reachable)
    let resolvedBase = diffBase;
    if (!resolvedBase) {
      try {
        execFileSync('git', ['rev-parse', '--verify', '--quiet', 'origin/main'], {
          cwd: repoRoot,
          stdio: 'ignore',
        });
        resolvedBase = 'origin/main';
      } catch {
        resolvedBase = null;
      }
    }
    if (resolvedBase) {
      const out = execFileSync('git', ['diff', '--name-status', `${resolvedBase}...HEAD`], {
        cwd: repoRoot,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      parseNameStatus(out);
      const numOut = execFileSync('git', ['diff', '--numstat', `${resolvedBase}...HEAD`], {
        cwd: repoRoot,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      parseNumstat(numOut);
    }

    // 2. Staged + unstaged tracked changes
    const workOut = execFileSync('git', ['diff', '--name-status', 'HEAD'], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    parseNameStatus(workOut);
    const workNumOut = execFileSync('git', ['diff', '--numstat', 'HEAD'], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    parseNumstat(workNumOut);

    // 3. Untracked new files
    const untrackedOut = execFileSync('git', ['ls-files', '--others', '--exclude-standard'], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    for (const rawLine of untrackedOut.split(/\r?\n/)) {
      const filePath = normalizeRelPath(rawLine.trim());
      if (filePath && !byPath.has(filePath)) {
        byPath.set(filePath, 'A');
        numstatByPath.set(filePath, {
          added: countNonEmptyLines(path.join(repoRoot, filePath)),
          deleted: 0,
        });
      }
    }
  } catch {
    return [];
  }

  return [...byPath.entries()].map(([p, status]) => {
    const stat = numstatByPath.get(p) ?? { added: 0, deleted: 0 };
    return { status, path: p, added: stat.added, deleted: stat.deleted };
  });
}

function runStep(name, cmd, args, cwd, quiet) {
  const startedAt = Date.now();
  try {
    const out = execFileSync(cmd, args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env,
    });
    return {
      name,
      ok: true,
      durationMs: Date.now() - startedAt,
      output: quiet ? '' : out.trim(),
    };
  } catch (err) {
    const stderr = err?.stderr ? String(err.stderr).trim() : '';
    const stdout = err?.stdout ? String(err.stdout).trim() : '';
    return {
      name,
      ok: false,
      durationMs: Date.now() - startedAt,
      output: [stdout, stderr].filter(Boolean).join('\n'),
    };
  }
}

async function main() {
  const args = process.argv.slice(2);
  const FULL = args.includes('--full');
  const SKIP_API_LINT = args.includes('--skip-api-lint');
  const STRICT_DIFF = args.includes('--strict-diff');
  const JSON_OUTPUT = args.includes('--json');
  const diffBase = getFlagValue(args, '--diff');
  const repoRootArg = getFlagValue(args, '--repo-root');
  const repoRoot = repoRootArg ? path.resolve(repoRootArg) : defaultRepoRoot;

  const startedAll = Date.now();
  const changedEntries = collectGitChangedEntries(repoRoot, diffBase);
  const diffAudit = analyzeDiff(changedEntries, repoRoot);

  const steps = [];
  steps.push(
    runStep(
      'team-guardrails',
      process.execPath,
      [path.join(repoRoot, 'scripts', 'ops-sync-team.mjs'), '--offline', '--skip-configs', '--repo-root', repoRoot],
      repoRoot,
      JSON_OUTPUT,
    ),
  );
  const i18nPkgDir = path.join(repoRoot, 'packages', 'i18n');
  const i18nNeedsBuild = (() => {
    if (changedEntries.some((e) => e.path.startsWith('packages/i18n/'))) return true;
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(i18nPkgDir, 'package.json'), 'utf8'));
      const exportTargets = [];
      const collect = (val) => {
        if (typeof val === 'string') exportTargets.push(val);
        else if (val && typeof val === 'object') Object.values(val).forEach(collect);
      };
      collect(pkg.exports ?? { '.': pkg.main ?? './dist/index.js' });
      return exportTargets.some((rel) => !fs.existsSync(path.join(i18nPkgDir, rel)));
    } catch {
      return !fs.existsSync(path.join(i18nPkgDir, 'dist', 'index.js'));
    }
  })();
  if (i18nNeedsBuild) {
    steps.push(
      runStep('i18n-build', 'pnpm', ['--filter', '@bubai/i18n', 'build'], repoRoot, JSON_OUTPUT),
    );
  }
  steps.push(
    runStep(
      'i18n-tier1',
      process.execPath,
      [path.join(repoRoot, 'scripts', 'i18n-check.mjs')],
      repoRoot,
      JSON_OUTPUT,
    ),
  );
  steps.push(
    runStep(
      'safety-and-anti-ceremony-tests',
      'bun',
      [
        'test',
        '--timeout',
        '30000',
        'tests/unit/no-keychain-access.test.ts',
        'tests/unit/headless-chrome-isolation.test.ts',
        'tests/unit/accessibility-static.test.ts',
        'tests/unit/agent-progress-card.test.ts',
        'tests/unit/message-deliverables.test.ts',
        'scripts/ops-sync-team.test.ts',
      ],
      repoRoot,
      JSON_OUTPUT,
    ),
  );

  const shouldRunApiLint = !SKIP_API_LINT && (FULL || diffAudit.touchesApi);
  if (shouldRunApiLint) {
    steps.push(
      runStep('api-lint', 'pnpm', ['--filter', '@bubai/api', 'lint'], repoRoot, JSON_OUTPUT),
    );
  }

  const stepFailures = steps.filter((s) => !s.ok);
  const diffErrors = diffAudit.findings.filter((f) => f.severity === 'error');
  const diffWarns = diffAudit.findings.filter((f) => f.severity === 'warn');

  const passed =
    stepFailures.length === 0 &&
    diffErrors.length === 0 &&
    (!STRICT_DIFF || diffWarns.length === 0);

  const summary = {
    ok: passed,
    durationMs: Date.now() - startedAll,
    steps: steps.map(({ name, ok, durationMs }) => ({ name, ok, durationMs })),
    diff: diffAudit,
  };

  if (JSON_OUTPUT) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log(`[check:ship] ${passed ? 'PASS' : 'FAIL'} (${summary.durationMs}ms)`);
    for (const s of steps) {
      console.log(`  [${s.ok ? 'PASS' : 'FAIL'}] ${s.name} (${s.durationMs}ms)`);
      if (!s.ok && s.output) {
        console.log(
          s.output
            .split('\n')
            .slice(-20)
            .map((l) => `    ${l}`)
            .join('\n'),
        );
      }
    }
    if (!shouldRunApiLint) {
      console.log('  [SKIP] api-lint (no apps/api changes; pass --full to force)');
    }
    console.log(
      `[check:ship] Diff audit: ${diffAudit.changedCount} changed file(s), ${diffErrors.length} error(s), ${diffWarns.length} warning(s)`,
    );
    for (const f of diffAudit.findings) {
      console.log(`  [${f.severity.toUpperCase()}] ${f.kind}: ${f.message}`);
    }
    if (passed) {
      console.log(
        '\n[check:ship] 结单/合入前请附 3 行「防自嗨验真」:\n' +
          '  1. 真痛点 / 反膨胀: 解决的具体问题；确认未增多余流程税 / 常驻 Bot / 长 RFC\n' +
          '  2. 真外部路径 + 反例: 非纯 Mock 外部验证证据 + >=1 条反例结果\n' +
          '  3. 产品去仪式感: 涉 UI/工作流时确认无虚荣噪音且交付物优先（否则 N/A）',
      );
    }
  }

  if (!passed) {
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error('[check:ship] Error:', err);
    process.exit(1);
  });
}
