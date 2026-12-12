import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { auditConfigDir, auditRepoTeamDocs, CANONICAL_PROMPTS, CANONICAL_ROLE_SPECS } from './ops-sync-team.mjs';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function seedValidRepo(root: string): void {
  fs.mkdirSync(path.join(root, 'docs', 'team'), { recursive: true });
  fs.mkdirSync(path.join(root, 'docs', 'archive'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'AGENTS.md'),
    '# Guardrails\nRun `pnpm check:ship` and attach 3-line 防自嗨验真 before merge.\n',
  );
  fs.writeFileSync(path.join(root, 'CLAUDE.md'), 'Read and follow [AGENTS.md](./AGENTS.md).\n');
  fs.writeFileSync(path.join(root, 'docs', 'team', 'PROJECT_CONTEXT.md'), '# Context\n');
  fs.writeFileSync(
    path.join(root, 'docs', 'team', 'leader.md'),
    '# Leader\nRun `pnpm check:ship` and attach 防自嗨验真.\n',
  );
  fs.writeFileSync(path.join(root, 'docs', 'team', 'dev.md'), '# Dev\nUI changes must use impeccable skill.\n');
  fs.writeFileSync(path.join(root, 'docs', 'team', 'test.md'), '# Test\n');
  // Archived RFC under docs/archive/ must be allowed
  fs.writeFileSync(path.join(root, 'docs', 'archive', 'rfc-legacy.md'), '# Legacy RFC\n');
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('ops-sync-team guardrails & config sync', () => {
  test('passes on clean repo with required guardrails and archived RFCs only', () => {
    const repo = makeTempDir('bubai-repo-ok-');
    seedValidRepo(repo);

    const res = auditRepoTeamDocs(repo);
    expect(res.findings).toEqual([]);
  });

  test('counterexample: blocks unarchived docs/rfc-*.md, missing AGENTS.md, and hardcoded --timeout-ms', () => {
    const repo = makeTempDir('bubai-repo-bad-');
    seedValidRepo(repo);

    fs.rmSync(path.join(repo, 'AGENTS.md'));
    fs.writeFileSync(path.join(repo, 'docs', 'rfc-new-bureaucracy.md'), '# Big RFC\n');
    fs.writeFileSync(
      path.join(repo, 'docs', 'team', 'dev.md'),
      '# Dev\nRun bub agent delegate --timeout-ms 120000\n',
    );

    const scriptPath = path.resolve(import.meta.dir, 'ops-sync-team.mjs');
    const proc = spawnSync(
      process.execPath,
      [scriptPath, '--offline', '--skip-configs', '--repo-root', repo, '--json'],
      { encoding: 'utf8' },
    );

    expect(proc.status).toBe(1);
    const report = JSON.parse(proc.stdout);
    const files = report.repoTeamDocs.findings.map((f: { file: string }) => f.file);
    const messages = report.repoTeamDocs.findings.map((f: { message: string }) => f.message);
    expect(files).toContain('AGENTS.md');
    expect(files).toContain('docs/rfc-new-bureaucracy.md');
    expect(files).toContain('docs/team/dev.md');
    expect(messages.some((m: string) => m.includes('impeccable'))).toBe(true);
    expect(CANONICAL_PROMPTS['bubai-team-dev']).toContain('impeccable');
  });

  test('counterexample: fetches GET /api/agents/:id when list omits systemPrompt, catches live --timeout-ms, and atomically syncs local + live prompt & description', async () => {
    const workDir = makeTempDir('bubai-workdir-');
    const cfgDir = makeTempDir('bubai-cfg-');
    const configPath = path.join(cfgDir, 'config.json');

    let remotePrompt = 'OLD 6-ROLE PROMPT WITH --timeout-ms 123456';
    let remoteDescription = 'OLD 6-ROLE DESCRIPTION';
    let detailFetchCount = 0;
    const patchCalls: Array<{ id: string; systemPrompt: string; description?: string }> = [];

    const server = http.createServer((req, res) => {
      // Match real BubAI API: GET /api/agents omits `systemPrompt`.
      if (req.method === 'GET' && req.url === '/api/agents') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            agents: [
              {
                id: 'agent-leader-1',
                name: 'bubai-team-leader',
                status: 'online',
                archived: false,
                description: remoteDescription,
              },
            ],
          }),
        );
        return;
      }
      if (req.method === 'GET' && req.url === '/api/agents/agent-leader-1') {
        detailFetchCount += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            agent: {
              id: 'agent-leader-1',
              name: 'bubai-team-leader',
              status: 'online',
              archived: false,
              description: remoteDescription,
              systemPrompt: remotePrompt,
            },
          }),
        );
        return;
      }
      if (req.method === 'PATCH' && req.url === '/api/agents/agent-leader-1') {
        const chunks: Buffer[] = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          remotePrompt = body.systemPrompt;
          if (typeof body.description === 'string') remoteDescription = body.description;
          patchCalls.push({
            id: 'agent-leader-1',
            systemPrompt: body.systemPrompt,
            description: body.description,
          });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind test HTTP server');
    const serverUrl = `http://127.0.0.1:${addr.port}`;

    try {
      fs.writeFileSync(
        configPath,
        JSON.stringify(
          {
            serverUrl,
            token: 'test-token-not-real',
            localAgents: [
              {
                name: 'bubai-team-leader',
                externalId: 'direct-antigravity-leader',
                cliId: 'antigravity',
                workingDir: workDir,
                agent: {
                  description: 'STALE 6-ROLE DESCRIPTION',
                  systemPrompt: 'STALE LOCAL 6-ROLE PROMPT',
                },
              },
            ],
          },
          null,
          2,
        ),
        { mode: 0o600 },
      );

      // 1. Dry-run catches local drift, live detail drift, AND live hardcoded --timeout-ms without mutating files
      const dryRun = await auditConfigDir(cfgDir, { apply: false, offline: false });
      const kinds = dryRun.findings.map((f: { kind: string }) => f.kind);
      expect(detailFetchCount).toBeGreaterThanOrEqual(1);
      expect(kinds).toContain('local_system_prompt_drift');
      expect(kinds).toContain('system_prompt_drift');
      expect(kinds).toContain('live_hardcoded_timeout');
      expect(patchCalls.length).toBe(0);
      expect(JSON.parse(fs.readFileSync(configPath, 'utf8')).localAgents[0].agent.systemPrompt).toBe(
        'STALE LOCAL 6-ROLE PROMPT',
      );

      // 2. Apply atomically updates BOTH config.json and live API (prompt + description), preserving 0o600 permissions
      const applied = await auditConfigDir(cfgDir, { apply: true, offline: false });
      expect(applied.applied.some((a: { target: string }) => a.target === 'local-config')).toBe(true);
      expect(applied.applied.some((a: { target: string }) => a.target === 'live-api')).toBe(true);
      expect(patchCalls.length).toBe(1);
      expect(patchCalls[0]?.description).toBe(CANONICAL_ROLE_SPECS['bubai-team-leader'].description);

      const updatedCfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      expect(updatedCfg.localAgents[0].agent.systemPrompt).toBe(CANONICAL_PROMPTS['bubai-team-leader']);
      expect(updatedCfg.localAgents[0].agent.description).toBe(
        CANONICAL_ROLE_SPECS['bubai-team-leader'].description,
      );
      expect(fs.statSync(configPath).mode & 0o777).toBe(0o600);

      // 3. Simulate daemon restart re-provisioning server from local config.json -> stays canonical!
      remotePrompt = updatedCfg.localAgents[0].agent.systemPrompt;
      remoteDescription = updatedCfg.localAgents[0].agent.description;
      const postRestartAudit = await auditConfigDir(cfgDir, { apply: false, offline: false });
      const postKinds = postRestartAudit.findings.map((f: { kind: string }) => f.kind);
      expect(postKinds).not.toContain('local_system_prompt_drift');
      expect(postKinds).not.toContain('system_prompt_drift');
      expect(postKinds).not.toContain('live_hardcoded_timeout');
    } finally {
      server.close();
    }
  });

  test('runs cleanly offline against the current repository', () => {
    const repoRoot = path.resolve(import.meta.dir, '..');
    const out = execFileSync(
      process.execPath,
      [path.join(repoRoot, 'scripts', 'ops-sync-team.mjs'), '--offline', '--skip-configs', '--json'],
      { cwd: repoRoot, encoding: 'utf8' },
    );
    const report = JSON.parse(out);
    expect(report.repoTeamDocs.findings).toEqual([]);
  });
});
