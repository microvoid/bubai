import { afterEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { STATIC_SERVE_CAPABILITY } from '@bubx/bot-adapters/transports/gateway';
import { createPiProvider } from './bridge-pi';
import { saveCliConfig } from './config';
import {
  addStaticMount,
  exposeStaticTarget,
  listStaticMounts,
  removeStaticMount,
} from './static-serve';

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()!();
  }
});

function setupCliTemp() {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-cli-static-'));
  const cfgDir = path.join(baseDir, '.bubai');
  const workDir = path.join(baseDir, 'work');
  const extraDir = path.join(baseDir, 'extra-docs');
  const outsideDir = path.join(baseDir, 'outside');
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(extraDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  cleanups.push(() => fs.rmSync(baseDir, { recursive: true, force: true }));

  saveCliConfig(
    {
      serverUrl: 'http://127.0.0.1:4000',
      localAgents: [
        {
          externalId: 'direct-codex-static-1',
          name: 'Static Codex',
          cliId: 'codex',
          workingDir: workDir,
          permissionMode: 'workspace-write',
        },
      ],
    },
    cfgDir,
  );
  return { baseDir, cfgDir, workDir, extraDir, outsideDir };
}

describe('bub static CLI commands', () => {
  test('mount list/add/remove manages custom allowedRoots while protecting built-in roots', () => {
    const { cfgDir, extraDir } = setupCliTemp();

    const initial = listStaticMounts({ agentSelector: 'direct-codex-static-1', overrideConfigDir: cfgDir });
    expect(initial.allowedRoots.map((r) => r.id)).toEqual(['bot_static_dir', 'workspace']);

    const added = addStaticMount({
      dir: extraDir,
      rootId: 'docs',
      agentSelector: 'direct-codex-static-1',
      overrideConfigDir: cfgDir,
    });
    expect(added.added.id).toBe('docs');
    expect(added.allowedRoots.map((r) => r.id)).toEqual(['bot_static_dir', 'workspace', 'docs']);

    expect(() =>
      addStaticMount({
        dir: extraDir,
        rootId: 'workspace',
        agentSelector: 'direct-codex-static-1',
        overrideConfigDir: cfgDir,
      }),
    ).toThrow(/reserved/i);

    expect(() =>
      removeStaticMount({
        rootId: 'bot_static_dir',
        agentSelector: 'direct-codex-static-1',
        overrideConfigDir: cfgDir,
      }),
    ).toThrow(/built-in/i);

    const removed = removeStaticMount({
      rootId: 'docs',
      agentSelector: 'direct-codex-static-1',
      overrideConfigDir: cfgDir,
    });
    expect(removed.removed).toBe('docs');
    expect(removed.allowedRoots.map((r) => r.id)).toEqual(['bot_static_dir', 'workspace']);
  });

  test('expose returns relative workspace path for in-workspace files, copies external sites to out/<slug>/, and blocks .env', () => {
    const { cfgDir, workDir, outsideDir } = setupCliTemp();
    const wsReport = path.join(workDir, 'reports', 'summary.md');
    fs.mkdirSync(path.dirname(wsReport), { recursive: true });
    fs.writeFileSync(wsReport, '# Report\nHello');
    fs.writeFileSync(path.join(workDir, '.env'), 'SECRET=1');

    const wsExposed = exposeStaticTarget({
      targetPath: wsReport,
      agentSelector: 'direct-codex-static-1',
      installationId: 'inst-123',
      openBaseUrl: 'https://bubai.app/api/static/open/inst-123',
      overrideConfigDir: cfgDir,
    });
    expect(wsExposed.ok).toBe(true);
    expect(wsExposed.mount).toBe('workspace');
    expect(wsExposed.relPath).toBe('reports/summary.md');
    expect(wsExposed.openUrl).toBe('https://bubai.app/api/static/open/inst-123/workspace/reports/summary.md');
    expect(wsExposed.attachment.url).toBe('/api/static/open/inst-123/workspace/reports/summary.md');
    expect(wsExposed.attachment.previewUrl).toBe('/api/static/open/inst-123/workspace/reports/summary.md');
    expect(wsExposed.attachment.previewKind).toBe('inline-doc');

    // LAN HTTP devbox openBaseUrl still produces safe relative attachment URLs that pass strict DTO validation
    const lanExposed = exposeStaticTarget({
      targetPath: wsReport,
      agentSelector: 'direct-codex-static-1',
      installationId: 'inst-123',
      openBaseUrl: 'http://10.37.112.91:4000/api/static/open/inst-123',
      overrideConfigDir: cfgDir,
    });
    expect(lanExposed.openUrl).toBe('http://10.37.112.91:4000/api/static/open/inst-123/workspace/reports/summary.md');
    expect(lanExposed.attachment.url).toBe('/api/static/open/inst-123/workspace/reports/summary.md');
    expect(lanExposed.attachment.previewUrl).toBe('/api/static/open/inst-123/workspace/reports/summary.md');

    // External site directory -> copied to out/<slug>/ skipping .env
    const siteDir = path.join(outsideDir, 'dist');
    fs.mkdirSync(siteDir, { recursive: true });
    fs.writeFileSync(path.join(siteDir, 'index.html'), '<h1>Demo</h1><script src="./app.js"></script>');
    fs.writeFileSync(path.join(siteDir, 'app.js'), 'console.log("ok")');
    fs.writeFileSync(path.join(siteDir, '.env'), 'SHOULD_NOT_COPY=1');

    const outExposed = exposeStaticTarget({
      targetPath: siteDir,
      name: 'demo-app',
      agentSelector: 'direct-codex-static-1',
      installationId: 'inst-123',
      openBaseUrl: 'https://bubai.app/api/static/open/inst-123',
      overrideConfigDir: cfgDir,
    });
    expect(outExposed.ok).toBe(true);
    expect(outExposed.mount).toBe('out');
    expect(outExposed.relPath).toMatch(/^demo-app-[a-f0-9]{6}\/index\.html$/);
    expect(outExposed.attachment.previewKind).toBe('static-site');
    expect(fs.existsSync(path.join(outExposed.localPath, 'index.html'))).toBe(true);
    expect(fs.existsSync(path.join(outExposed.localPath, 'app.js'))).toBe(true);
    expect(fs.existsSync(path.join(outExposed.localPath, '.env'))).toBe(false);

    // Direct .env expose is blocked
    expect(() =>
      exposeStaticTarget({
        targetPath: path.join(workDir, '.env'),
        agentSelector: 'direct-codex-static-1',
        overrideConfigDir: cfgDir,
      }),
    ).toThrow(/sensitive/i);
  });

  test('Pi provider advertises static_serve capability for built-in and official bots', async () => {
    const provider = createPiProvider(
      'http://127.0.0.1:4000',
      [
        {
          externalId: 'pi-official-1',
          name: 'BubAI Official',
          profile: 'default',
          origin: 'official-default',
          permissionMode: 'workspace-write',
        },
      ],
      { provider: 'openai', model: 'bubai-default', apiKey: 'test', baseUrl: 'http://127.0.0.1:4000/api/auth/llm/v1' },
    );
    try {
      const agents = await provider.discoverAgents();
      expect(agents).toHaveLength(1);
      expect(agents[0]!.capabilities).toContain(STATIC_SERVE_CAPABILITY);
    } finally {
      provider.stop();
    }
  });
});
