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
  fs.mkdirSync(path.join(root, '.agents', 'skills', 'bubai-team-bootstrap'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'AGENTS.md'),
    '# Guardrails\nRun `pnpm check:ship` and attach 3-line 防自嗨验真 before merge.\n',
  );
  fs.writeFileSync(path.join(root, 'CLAUDE.md'), 'Read and follow [AGENTS.md](./AGENTS.md).\n');
  fs.writeFileSync(path.join(root, 'docs', 'team', 'PROJECT_CONTEXT.md'), '# Context\n');
  fs.writeFileSync(
    path.join(root, 'docs', 'team', 'leader.md'),
    '# Leader\nRun `pnpm check:ship`, delegate Chrome operations to `codex-app`, and attach 防自嗨验真.\n',
  );
  fs.writeFileSync(path.join(root, 'docs', 'team', 'dev.md'), '# Dev\nUI changes must use impeccable skill.\n');
  fs.writeFileSync(
    path.join(root, 'docs', 'team', 'test.md'),
    '# Test\nLaunch Chrome with --use-mock-keychain --password-store=basic and CHROME_HEADLESS_ISOLATION_ARGS.\n',
  );
  fs.writeFileSync(
    path.join(root, '.agents', 'skills', 'bubai-team-bootstrap', 'SKILL.md'),
    '# Skill\nDelegate Chrome tasks to `codex-app` without hardcoded timeout flags.\n',
  );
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

  test('counterexample: blocks unarchived docs/rfc-*.md, missing guardrails, stale 15-min idle wording, and hardcoded --timeout-ms', () => {
    const repo = makeTempDir('bubai-repo-bad-');
    seedValidRepo(repo);

    fs.rmSync(path.join(repo, 'AGENTS.md'));
    fs.writeFileSync(path.join(repo, 'docs', 'rfc-new-bureaucracy.md'), '# Big RFC\n');
    fs.writeFileSync(
      path.join(repo, 'docs', 'team', 'leader.md'),
      '# Leader\nRun `pnpm check:ship` and attach 防自嗨验真（默认 15 分钟活跃空闲守卫）.\n',
    );
    fs.writeFileSync(
      path.join(repo, 'docs', 'team', 'dev.md'),
      '# Dev\nRun bub agent delegate --timeout-ms 120000\n',
    );
    fs.writeFileSync(
      path.join(repo, 'docs', 'team', 'test.md'),
      '# Test\nLaunch Chrome without isolation flags.\n',
    );
    fs.writeFileSync(
      path.join(repo, '.agents', 'skills', 'bubai-team-bootstrap', 'SKILL.md'),
      '# Skill\n默认 15 分钟空闲守卫，no browser delegation.\n',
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
    expect(files).toContain('docs/team/leader.md');
    expect(files).toContain('docs/team/dev.md');
    expect(files).toContain('docs/team/test.md');
    expect(files).toContain('.agents/skills/bubai-team-bootstrap/SKILL.md');
    expect(messages.some((m: string) => m.includes('impeccable'))).toBe(true);
    expect(messages.some((m: string) => m.includes('codex-app'))).toBe(true);
    expect(messages.some((m: string) => m.includes('CHROME_HEADLESS_ISOLATION_ARGS'))).toBe(true);
    expect(messages.some((m: string) => m.includes('obsolete 15-minute'))).toBe(true);
    expect(CANONICAL_PROMPTS['bubai-team-dev']).toContain('impeccable');
    expect(CANONICAL_PROMPTS['bubai-team-leader']).toContain('codex-app');
    expect(CANONICAL_PROMPTS['bubai-team-leader']).toContain('bubai-team-test');
    expect(CANONICAL_PROMPTS['bubai-team-leader']).toContain('--thread self');
    expect(CANONICAL_PROMPTS['bubai-team-leader']).toContain('单条精简回复');
    expect(CANONICAL_PROMPTS['bubai-team-leader']).toContain('无需二次确认');
    expect(CANONICAL_PROMPTS['bubai-team-dev']).toContain('codex-app');
    expect(CANONICAL_PROMPTS['bubai-team-dev']).toContain('--thread self');
    expect(CANONICAL_PROMPTS['bubai-team-dev']).toContain('单条精简回复');
    expect(CANONICAL_PROMPTS['bubai-team-test']).toContain('Chrome');
    expect(CANONICAL_PROMPTS['bubai-team-test']).toContain('CHROME_HEADLESS_ISOLATION_ARGS');
    expect(CANONICAL_PROMPTS['bubai-e2e-bot']).toContain('run-e2e-origin-main.sh');
    expect(CANONICAL_PROMPTS['bubai-e2e-bot']).toContain('CHROME_HEADLESS_ISOLATION_ARGS');
    expect(CANONICAL_PROMPTS['bubai-e2e-bot']).not.toContain('15 分钟');
  });

  test('counterexample: fetches GET /api/agents/:id, catches live --timeout-ms & stale 15-min wording, sets missing reasoningEffort without overwriting explicit effort, and atomically syncs leader + dev + e2e-bot', async () => {
    const workDir = makeTempDir('bubai-workdir-');
    const cfgDir = makeTempDir('bubai-cfg-');
    const configPath = path.join(cfgDir, 'config.json');

    const remoteProfiles: Record<string, { id: string; name: string; description: string; systemPrompt: string }> = {
      'agent-leader-1': {
        id: 'agent-leader-1',
        name: 'bubai-team-leader',
        description: 'OLD 6-ROLE DESCRIPTION',
        systemPrompt: 'OLD 6-ROLE PROMPT WITH --timeout-ms 123456',
      },
      'agent-e2e-1': {
        id: 'agent-e2e-1',
        name: 'bubai-e2e-bot',
        description: 'OLD E2E DESC',
        systemPrompt: 'OLD E2E PROMPT 避免 15 分钟空闲超时',
      },
    };
    let detailFetchCount = 0;
    const patchCalls: Array<{ id: string; systemPrompt: string; description?: string }> = [];

    const server = http.createServer((req, res) => {
      // Match real BubAI API: GET /api/agents omits `systemPrompt`.
      if (req.method === 'GET' && req.url === '/api/agents') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            agents: Object.values(remoteProfiles).map(({ id, name, description }) => ({
              id,
              name,
              status: 'online',
              archived: false,
              description,
            })),
          }),
        );
        return;
      }
      const detailMatch = req.url?.match(/^\/api\/agents\/([^/]+)$/);
      if (req.method === 'GET' && detailMatch && remoteProfiles[detailMatch[1]!]) {
        detailFetchCount += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            agent: {
              ...remoteProfiles[detailMatch[1]!],
              status: 'online',
              archived: false,
            },
          }),
        );
        return;
      }
      if (req.method === 'PATCH' && detailMatch && remoteProfiles[detailMatch[1]!]) {
        const target = remoteProfiles[detailMatch[1]!]!;
        const chunks: Buffer[] = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          target.systemPrompt = body.systemPrompt;
          if (typeof body.description === 'string') target.description = body.description;
          patchCalls.push({
            id: target.id,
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
                runtime: { reasoningEffort: 'high' },
                agent: {
                  description: 'STALE 6-ROLE DESCRIPTION',
                  systemPrompt: 'STALE LOCAL 6-ROLE PROMPT',
                },
              },
              {
                name: 'bubai-team-dev',
                externalId: 'direct-antigravity-dev',
                cliId: 'antigravity',
                workingDir: workDir,
                agent: {
                  description: CANONICAL_ROLE_SPECS['bubai-team-dev'].description,
                  systemPrompt: CANONICAL_PROMPTS['bubai-team-dev'],
                },
              },
              {
                name: 'bubai-e2e-bot',
                externalId: 'direct-antigravity-e2e',
                cliId: 'antigravity',
                workingDir: workDir,
                runtime: { reasoningEffort: 'xhigh' },
                agent: {
                  description: 'OLD E2E DESC',
                  systemPrompt: 'OLD E2E PROMPT 避免 15 分钟空闲超时',
                },
              },
            ],
          },
          null,
          2,
        ),
        { mode: 0o600 },
      );

      // 1. Dry-run catches local drift, missing reasoningEffort, live detail drift, stale 15-min wording, AND live hardcoded --timeout-ms without mutating files
      const dryRun = await auditConfigDir(cfgDir, { apply: false, offline: false });
      const kinds = dryRun.findings.map((f: { kind: string }) => f.kind);
      expect(detailFetchCount).toBeGreaterThanOrEqual(2);
      expect(kinds).toContain('local_system_prompt_drift');
      expect(kinds).toContain('system_prompt_drift');
      expect(kinds).toContain('live_hardcoded_timeout');
      expect(kinds).toContain('local_stale_idle_timeout');
      expect(kinds).toContain('live_stale_idle_timeout');
      expect(kinds).toContain('missing_reasoning_effort');
      expect(patchCalls.length).toBe(0);
      expect(JSON.parse(fs.readFileSync(configPath, 'utf8')).localAgents[1].runtime).toBeUndefined();

      // 2. Apply atomically updates BOTH config.json and live API (prompt + description + unset reasoningEffort), preserving explicit effort & 0o600 permissions
      const applied = await auditConfigDir(cfgDir, { apply: true, offline: false });
      expect(applied.applied.some((a: { target: string }) => a.target === 'local-config')).toBe(true);
      expect(applied.applied.some((a: { target: string }) => a.target === 'local-config-runtime')).toBe(true);
      expect(applied.applied.some((a: { target: string }) => a.target === 'live-api')).toBe(true);
      expect(patchCalls.length).toBe(2);

      const updatedCfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      expect(updatedCfg.localAgents[0].agent.systemPrompt).toBe(CANONICAL_PROMPTS['bubai-team-leader']);
      expect(updatedCfg.localAgents[0].runtime.reasoningEffort).toBe('high'); // explicit effort preserved!
      expect(updatedCfg.localAgents[1].runtime.reasoningEffort).toBe('xhigh'); // unset effort filled!
      expect(updatedCfg.localAgents[2].agent.systemPrompt).toBe(CANONICAL_PROMPTS['bubai-e2e-bot']);
      expect(updatedCfg.localAgents[2].agent.description).toBe(CANONICAL_ROLE_SPECS['bubai-e2e-bot'].description);
      expect(fs.statSync(configPath).mode & 0o777).toBe(0o600);

      // 3. Simulate daemon restart re-provisioning server from local config.json -> stays canonical!
      remoteProfiles['agent-leader-1']!.systemPrompt = updatedCfg.localAgents[0].agent.systemPrompt;
      remoteProfiles['agent-leader-1']!.description = updatedCfg.localAgents[0].agent.description;
      remoteProfiles['agent-e2e-1']!.systemPrompt = updatedCfg.localAgents[2].agent.systemPrompt;
      remoteProfiles['agent-e2e-1']!.description = updatedCfg.localAgents[2].agent.description;
      const postRestartAudit = await auditConfigDir(cfgDir, { apply: false, offline: false });
      const postKinds = postRestartAudit.findings.map((f: { kind: string }) => f.kind);
      expect(postKinds).not.toContain('local_system_prompt_drift');
      expect(postKinds).not.toContain('system_prompt_drift');
      expect(postKinds).not.toContain('live_hardcoded_timeout');
      expect(postKinds).not.toContain('local_stale_idle_timeout');
      expect(postKinds).not.toContain('live_stale_idle_timeout');
      expect(postKinds).not.toContain('missing_reasoning_effort');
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
