import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { analyzeDiff } from './ship-check.mjs';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('ship-check anti-theater & anti-bloat guardrails', () => {
  test('counterexample: flags unarchived docs/rfc-*.md as error', () => {
    const res = analyzeDiff([{ status: 'A', path: 'docs/rfc-overengineered-agent-mesh.md' }]);
    expect(res.findings.some((f) => f.severity === 'error' && f.kind === 'unarchived_rfc')).toBe(true);
  });

  test('counterexample: warns when core API/CLI runtime code changes without any test file', () => {
    const res = analyzeDiff([
      { status: 'M', path: 'apps/api/src/modules/workshop/feishu-bridge.adapter.ts' },
    ]);
    expect(res.touchesApi).toBe(true);
    expect(
      res.findings.some((f) => f.severity === 'warn' && f.kind === 'core_change_without_tests'),
    ).toBe(true);
  });

  test('passes without test warning when core change includes accompanying test file', () => {
    const res = analyzeDiff([
      { status: 'M', path: 'apps/api/src/modules/workshop/feishu-bridge.adapter.ts' },
      { status: 'M', path: 'apps/api/src/modules/workshop/feishu-bridge.integration.spec.ts' },
    ]);
    expect(
      res.findings.some((f) => f.kind === 'core_change_without_tests'),
    ).toBe(false);
  });

  test('counterexample: warns when a newly added doc under docs/ exceeds 200 non-empty lines', () => {
    const root = makeTempDir('bubai-ship-doc-');
    fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
    const longBody = Array.from({ length: 220 }, (_, i) => `Line ${i + 1}: speculative detail`).join('\n');
    fs.writeFileSync(path.join(root, 'docs', 'grand-plan.md'), longBody);

    const res = analyzeDiff([{ status: 'A', path: 'docs/grand-plan.md' }], root);
    expect(res.findings.some((f) => f.severity === 'warn' && f.kind === 'new_long_doc')).toBe(true);
  });

  test('counterexample: warns when a runtime feature/fix mixes >=4 team/meta doc edits', () => {
    const res = analyzeDiff([
      { status: 'M', path: 'apps/cli/src/main.ts' },
      { status: 'M', path: 'apps/cli/src/main.test.ts' },
      { status: 'M', path: 'docs/team/leader.md' },
      { status: 'M', path: 'docs/team/dev.md' },
      { status: 'M', path: 'docs/team/test.md' },
      { status: 'M', path: 'docs/team/ui.md' },
    ]);
    expect(
      res.findings.some((f) => f.severity === 'warn' && f.kind === 'mixed_runtime_and_meta_docs'),
    ).toBe(true);
  });

  test('emits anti-ceremony reminder when UI message/workflow files are touched', () => {
    const res = analyzeDiff([
      { status: 'M', path: 'apps/web/src/features/messages/AgentProgressCard.tsx' },
      { status: 'M', path: 'tests/unit/agent-progress-card.test.ts' },
    ]);
    expect(
      res.findings.some((f) => f.severity === 'info' && f.kind === 'ui_workflow_anti_ceremony_reminder'),
    ).toBe(true);
  });

  test('counterexample: warns on large net production code expansion (>800 net lines) while rewarding deletions', () => {
    const bloated = analyzeDiff([
      { status: 'A', path: 'packages/bot-adapters/src/transports/gateway/new-sidecar.ts', added: 900, deleted: 0 },
      { status: 'A', path: 'packages/bot-adapters/src/transports/gateway/new-sidecar.test.ts', added: 400, deleted: 0 },
    ]);
    expect(
      bloated.findings.some((f) => f.severity === 'warn' && f.kind === 'large_prod_expansion'),
    ).toBe(true);

    // Net deletion / simplification passes cleanly with zero expansion warning!
    const simplified = analyzeDiff([
      { status: 'D', path: 'packages/bot-adapters/src/transports/gateway/read-only-sidecar.ts', added: 0, deleted: 300 },
      { status: 'M', path: 'packages/bot-adapters/src/transports/gateway/gateway.ts', added: 20, deleted: 200 },
      { status: 'M', path: 'packages/bot-adapters/src/transports/gateway/gateway.test.ts', added: 100, deleted: 0 },
    ]);
    expect(
      simplified.findings.some((f) => f.kind === 'large_prod_expansion'),
    ).toBe(false);
  });

  test(
    'end-to-end subprocess: pnpm check:ship (--skip-api-lint --json) succeeds on current repo',
    () => {
      const repoRoot = path.resolve(import.meta.dir, '..');
      const out = execFileSync(
        'node',
        [path.join(repoRoot, 'scripts', 'ship-check.mjs'), '--skip-api-lint', '--json'],
        { cwd: repoRoot, encoding: 'utf8' },
      );
      const report = JSON.parse(out);
      expect(report.ok).toBe(true);
      expect(report.steps.every((s: { ok: boolean }) => s.ok)).toBe(true);
    },
    30_000,
  );
});
