import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadCliConfig, saveCliConfig } from './config';
import { detectLocalClis, parseCliSelectionInput, runSetup } from './setup';

interface TestSandbox {
  rootDir: string;
  configDir: string;
  binDir: string;
  workDir: string;
  cleanup: () => void;
}

function createSandbox(mockBinaries: string[]): TestSandbox {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-setup-test-'));
  const configDir = path.join(rootDir, 'config');
  const binDir = path.join(rootDir, 'bin');
  const workDir = path.join(rootDir, 'workspace');
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });

  for (const name of mockBinaries) {
    const filePath = path.join(binDir, name);
    fs.writeFileSync(filePath, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  }

  const prevConfigDir = process.env.BUBAI_CONFIG_DIR;
  const prevPath = process.env.PATH;
  const prevBubaiUrl = process.env.BUBAI_URL;
  const prevBubaiToken = process.env.BUBAI_TOKEN;
  const prevBubaiBotToken = process.env.BUBAI_BOT_TOKEN;

  process.env.BUBAI_CONFIG_DIR = configDir;
  process.env.PATH = binDir;
  delete process.env.BUBAI_URL;
  delete process.env.BUBAI_TOKEN;
  delete process.env.BUBAI_BOT_TOKEN;

  return {
    rootDir,
    configDir,
    binDir,
    workDir,
    cleanup: () => {
      if (prevConfigDir === undefined) delete process.env.BUBAI_CONFIG_DIR;
      else process.env.BUBAI_CONFIG_DIR = prevConfigDir;
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
      if (prevBubaiUrl === undefined) delete process.env.BUBAI_URL;
      else process.env.BUBAI_URL = prevBubaiUrl;
      if (prevBubaiToken === undefined) delete process.env.BUBAI_TOKEN;
      else process.env.BUBAI_TOKEN = prevBubaiToken;
      if (prevBubaiBotToken === undefined) delete process.env.BUBAI_BOT_TOKEN;
      else process.env.BUBAI_BOT_TOKEN = prevBubaiBotToken;
      fs.rmSync(rootDir, { recursive: true, force: true });
    },
  };
}

describe('bub setup', () => {
  test('deduplicates codex to codex-app on auto-scan and honors explicit --cli codex', async () => {
    const box = createSandbox(['codex']);
    try {
      const detected = detectLocalClis();
      expect(detected.map((d) => d.cliId)).toEqual(['codex-app']);
      expect(detected[0]?.displayName).toBe('Codex App');
      expect(detected[0]?.defaultBotName).toBe('Local Codex');

      const autoLines: string[] = [];
      const autoOutcome = await runSetup(
        { 'dry-run': true, json: true, cwd: box.workDir },
        { log: (line) => autoLines.push(line) },
      );
      expect(autoOutcome.exitCode).toBe(0);
      expect(autoOutcome.result.configured).toHaveLength(1);
      expect(autoOutcome.result.configured[0]).toMatchObject({
        cliId: 'codex-app',
        displayName: 'Codex App',
        name: 'Local Codex',
        action: 'create',
        status: 'planned',
      });

      const explicitLines: string[] = [];
      const explicitOutcome = await runSetup(
        { cli: 'codex', 'dry-run': true, json: true, cwd: box.workDir },
        { log: (line) => explicitLines.push(line) },
      );
      expect(explicitOutcome.exitCode).toBe(0);
      expect(explicitOutcome.result.configured).toHaveLength(1);
      expect(explicitOutcome.result.configured[0]).toMatchObject({
        cliId: 'codex',
        displayName: 'Codex CLI',
        name: 'Local Codex',
      });
    } finally {
      box.cleanup();
    }
  });

  test('detects multiple local CLIs and --dry-run --json performs zero network calls or config writes', async () => {
    const box = createSandbox(['claude', 'codex', 'agy', 'cursor-agent']);
    try {
      const lines: string[] = [];
      let networkCalled = false;
      const outcome = await runSetup(
        {
          server: 'https://bubai.example.test',
          cwd: box.workDir,
          'dry-run': true,
          json: true,
        },
        {
          log: (line) => lines.push(line),
          fetchImpl: (async () => {
            networkCalled = true;
            throw new Error('fetch should not be called during --dry-run');
          }) as unknown as typeof fetch,
        },
      );

      expect(outcome.exitCode).toBe(0);
      expect(networkCalled).toBe(false);
      expect(fs.existsSync(path.join(box.configDir, 'config.json'))).toBe(false);

      const parsed = JSON.parse(lines.join('\n')) as typeof outcome.result;
      expect(parsed.ok).toBe(true);
      expect(parsed.dryRun).toBe(true);
      expect(parsed.serverUrl).toBe('https://bubai.example.test');
      expect(parsed.workspaceUrl).toBe('https://bubai.example.test/app');
      expect(parsed.detected.map((d) => d.cliId)).toEqual([
        'claude',
        'codex-app',
        'antigravity',
        'cursor',
      ]);
      expect(parsed.configured.map((c) => [c.cliId, c.name, c.status])).toEqual([
        ['claude', 'Local Claude', 'planned'],
        ['codex-app', 'Local Codex', 'planned'],
        ['antigravity', 'Local AGY', 'planned'],
        ['cursor', 'Local Cursor', 'planned'],
      ]);
      expect(parsed.daemon).toEqual({ started: false, skipped: true, reason: 'dry-run' });
    } finally {
      box.cleanup();
    }
  });

  test('handles missing local CLIs gracefully in both --json and human modes', async () => {
    const box = createSandbox([]);
    try {
      const jsonLines: string[] = [];
      const jsonOutcome = await runSetup(
        { json: true, cwd: box.workDir },
        { log: (line) => jsonLines.push(line) },
      );
      expect(jsonOutcome.exitCode).toBe(1);
      const parsed = JSON.parse(jsonLines.join('\n'));
      expect(parsed).toMatchObject({
        ok: false,
        reason: 'no_local_cli',
        detected: [],
        configured: [],
      });

      const humanLines: string[] = [];
      const humanOutcome = await runSetup(
        { cwd: box.workDir },
        { log: (line) => humanLines.push(line) },
      );
      expect(humanOutcome.exitCode).toBe(1);
      const output = humanLines.join('\n');
      expect(output).toContain('Claude Code');
      expect(output).toContain('Codex');
      expect(output).toContain('Antigravity');
      expect(output).toContain('Cursor Agent');
      expect(output).toContain('OpenCode');
      expect(output).toContain('bub setup');
    } finally {
      box.cleanup();
    }
  });

  test('configures detected CLIs non-interactively with --yes and is idempotent on repeat runs', async () => {
    const box = createSandbox(['claude', 'codex']);
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === '/api/instance') {
          return Response.json({ name: 'Local Instance', authRequired: false });
        }
        return Response.json({ error: 'not_found' }, { status: 404 });
      },
    });
    try {
      const firstLines: string[] = [];
      const first = await runSetup(
        {
          server: server.url.origin,
          cwd: box.workDir,
          yes: true,
          'no-start': true,
          json: true,
        },
        { log: (line) => firstLines.push(line) },
      );
      expect(first.exitCode).toBe(0);
      expect(first.result.ok).toBe(true);
      expect(first.result.authStatus).toBe('not_required');
      expect(first.result.configured).toHaveLength(2);
      expect(first.result.configured.map((a) => [a.cliId, a.name, a.action, a.status])).toEqual([
        ['claude', 'Local Claude', 'created', 'configured'],
        ['codex-app', 'Local Codex', 'created', 'configured'],
      ]);

      const savedAfterFirst = loadCliConfig(box.configDir);
      expect(savedAfterFirst.serverUrl).toBe(server.url.origin);
      expect(savedAfterFirst.localAgents).toHaveLength(2);
      const claudeExtId = savedAfterFirst.localAgents!.find((a) => a.cliId === 'claude')!.externalId;
      const codexExtId = savedAfterFirst.localAgents!.find((a) => a.cliId === 'codex-app')!.externalId;

      // Rename one existing bot to verify repeat setup preserves custom name and externalId.
      saveCliConfig(
        {
          localAgents: savedAfterFirst.localAgents!.map((a) =>
            a.cliId === 'claude' ? { ...a, name: 'My Custom Claude' } : a,
          ),
        },
        box.configDir,
      );

      const secondLines: string[] = [];
      const second = await runSetup(
        {
          server: server.url.origin,
          cwd: box.workDir,
          yes: true,
          'no-start': true,
          json: true,
        },
        { log: (line) => secondLines.push(line) },
      );
      expect(second.exitCode).toBe(0);
      expect(second.result.configured.map((a) => [a.cliId, a.name, a.action, a.externalId])).toEqual([
        ['claude', 'My Custom Claude', 'reused', claudeExtId],
        ['codex-app', 'Local Codex', 'reused', codexExtId],
      ]);

      const savedAfterSecond = loadCliConfig(box.configDir);
      expect(savedAfterSecond.localAgents).toHaveLength(2);
    } finally {
      server.stop(true);
      box.cleanup();
    }
  });

  test('triggers device login when token is missing/expired and reuses valid token on subsequent run', async () => {
    const box = createSandbox(['claude']);
    let deviceCodeCalls = 0;
    let tokenPolls = 0;
    const activatedOrgs: string[] = [];

    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === '/api/instance') {
          return Response.json({ name: 'Cloud Instance', authRequired: true });
        }
        if (url.pathname === '/api/auth/device/code' && req.method === 'POST') {
          deviceCodeCalls += 1;
          return Response.json({
            device_code: 'dev-code-1',
            user_code: 'ABCD-1234',
            verification_uri: `${url.origin}/device`,
            expires_in: 300,
            interval: 1,
          });
        }
        if (url.pathname === '/api/auth/device/token' && req.method === 'POST') {
          tokenPolls += 1;
          if (tokenPolls === 1) {
            return Response.json({ error: 'authorization_pending' }, { status: 400 });
          }
          return Response.json({ access_token: 'fresh-valid-token' });
        }
        if (url.pathname === '/api/auth/organization/list') {
          if (req.headers.get('authorization') !== 'Bearer fresh-valid-token') {
            return Response.json({ error: 'unauthorized' }, { status: 401 });
          }
          return Response.json([
            { id: 'org-1', name: 'Alpha Team', slug: 'alpha' },
            { id: 'org-2', name: 'Beta Team', slug: 'beta' },
          ]);
        }
        if (url.pathname === '/api/auth/organization/set-active' && req.method === 'POST') {
          if (req.headers.get('authorization') !== 'Bearer fresh-valid-token') {
            return Response.json({ error: 'unauthorized' }, { status: 401 });
          }
          const body = (await req.json()) as { organizationId: string };
          activatedOrgs.push(body.organizationId);
          return Response.json({ ok: true });
        }
        if (url.pathname === '/api/agents') {
          if (req.headers.get('authorization') !== 'Bearer fresh-valid-token') {
            return Response.json({ error: 'unauthorized' }, { status: 401 });
          }
          return Response.json({ agents: [] });
        }
        return Response.json({ error: 'not_found' }, { status: 404 });
      },
    });

    try {
      // Seed an expired token for the same server URL.
      saveCliConfig({ serverUrl: server.url.origin, token: 'expired-token' }, box.configDir);

      const first = await runSetup(
        { server: server.url.origin, cwd: box.workDir, yes: true, 'no-start': true },
        { log: () => {} },
      );
      expect(first.exitCode).toBe(0);
      expect(deviceCodeCalls).toBe(1);
      expect(first.result.authStatus).toBe('logged_in');
      expect(first.result.community?.id).toBe('org-1');
      expect(activatedOrgs).toEqual(['org-1']);
      expect(loadCliConfig(box.configDir).token).toBe('fresh-valid-token');

      // Second run reuses valid token without calling device login again, and activates --community beta.
      const second = await runSetup(
        {
          server: server.url.origin,
          cwd: box.workDir,
          community: 'beta',
          yes: true,
          'no-start': true,
        },
        { log: () => {} },
      );
      expect(second.exitCode).toBe(0);
      expect(deviceCodeCalls).toBe(1);
      expect(second.result.authStatus).toBe('reused');
      expect(second.result.community?.id).toBe('org-2');
      expect(activatedOrgs).toEqual(['org-1', 'org-2']);
    } finally {
      server.stop(true);
      box.cleanup();
    }
  });

  test('interactive TTY flow lets user pick community, subset of CLIs, cwd, and permission', async () => {
    const box = createSandbox(['claude', 'codex', 'agy']);
    const altWorkDir = path.join(box.rootDir, 'alt-repo');
    fs.mkdirSync(altWorkDir, { recursive: true });

    const activatedOrgs: string[] = [];
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === '/api/instance') {
          return Response.json({ name: 'Interactive Instance', authRequired: true });
        }
        if (url.pathname === '/api/auth/organization/set-active' && req.method === 'POST') {
          const body = (await req.json()) as { organizationId: string };
          activatedOrgs.push(body.organizationId);
          return Response.json({ ok: true });
        }
        return Response.json({});
      },
    });

    try {
      const answers = ['2', '1,agy', altWorkDir, 'read-only'];
      const prompts: string[] = [];
      const outcome = await runSetup(
        { server: server.url.origin, 'no-start': true },
        {
          isTTY: true,
          cwd: box.workDir,
          log: () => {},
          prompt: async (q) => {
            prompts.push(q);
            return answers.shift() ?? '';
          },
          deviceLogin: async () => ({
            serverUrl: server.url.origin,
            token: 'interactive-token',
            communityResult: {
              status: 'multiple',
              communities: [
                { id: 'org-1', name: 'Org One', slug: 'org-one' },
                { id: 'org-2', name: 'Org Two', slug: 'org-two' },
              ],
            },
          }),
        },
      );

      expect(outcome.exitCode).toBe(0);
      expect(prompts).toHaveLength(4);
      expect(activatedOrgs).toEqual(['org-2']);
      expect(outcome.result.community?.id).toBe('org-2');
      expect(outcome.result.configured.map((c) => [c.cliId, c.permissionMode, c.workingDir])).toEqual([
        ['claude', 'read-only', fs.realpathSync(altWorkDir)],
        ['antigravity', 'read-only', fs.realpathSync(altWorkDir)],
      ]);

      // Verify parseCliSelectionInput helper edge cases
      const detected = detectLocalClis();
      expect(parseCliSelectionInput('', detected)).toHaveLength(3);
      expect(parseCliSelectionInput('2', detected).map((d) => d.cliId)).toEqual(['codex-app']);
    } finally {
      server.stop(true);
      box.cleanup();
    }
  });

  test('CLI subprocess `bub setup -y --json` provisions agents and starts local bridge online', async () => {
    const box = createSandbox(['claude', 'codex']);
    const provisioned: Array<Record<string, unknown>> = [];

    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req, srv) {
        const url = new URL(req.url);
        if (url.pathname === '/ws/bot') {
          if (srv.upgrade(req)) return;
        }
        if (url.pathname === '/api/instance') {
          return Response.json({ name: 'E2E Setup Instance', authRequired: false });
        }
        if (url.pathname === '/api/agents/provision' && req.method === 'POST') {
          const body = (await req.json()) as Record<string, unknown>;
          provisioned.push(body);
          return Response.json({ agent: { id: body.externalId }, apiKey: 'bot_setup_key' });
        }
        return Response.json({});
      },
      websocket: {
        message(socket, raw) {
          const event = JSON.parse(String(raw)) as {
            type: string;
            payload?: { agents?: Array<{ id: string }> };
          };
          if (event.type === 'bot.hello' && event.payload?.agents) {
            socket.send(
              JSON.stringify({
                type: 'bot.welcome',
                payload: {
                  connectionId: 'setup-fixture',
                  agentIds: event.payload.agents.map((a) => a.id),
                },
              }),
            );
          }
        },
      },
    });

    const cliEntry = path.resolve(import.meta.dir, 'index.ts');
    const spawnEnv = {
      ...process.env,
      BUBAI_CONFIG_DIR: box.configDir,
      PATH: `${box.binDir}:${path.dirname(process.execPath)}`,
    };

    try {
      // Verify -y shorthand flag and real daemon activation
      const proc = Bun.spawn(
        [
          process.execPath,
          cliEntry,
          'setup',
          '--server',
          server.url.origin,
          '--cwd',
          box.workDir,
          '-y',
          '--json',
        ],
        { env: spawnEnv, stdout: 'pipe', stderr: 'pipe' },
      );
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      expect(code, stderr).toBe(0);

      const parsed = JSON.parse(stdout);
      expect(parsed.ok).toBe(true);
      expect(parsed.daemon.started).toBe(true);
      expect(parsed.daemon.state).toBe('online');
      expect(parsed.configured.map((a: { cliId: string; name: string; status: string }) => [a.cliId, a.name, a.status])).toEqual([
        ['claude', 'Local Claude', 'online'],
        ['codex-app', 'Local Codex', 'online'],
      ]);
      expect(provisioned.length).toBeGreaterThanOrEqual(2);
    } finally {
      // Always stop the spawned daemon cleanly.
      const stopProc = Bun.spawn([process.execPath, cliEntry, 'stop'], {
        env: spawnEnv,
        stdout: 'ignore',
        stderr: 'ignore',
      });
      await stopProc.exited;
      server.stop(true);
      box.cleanup();
    }
  }, 30_000);
});
