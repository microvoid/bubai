import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, it } from 'bun:test';
import { channelApi, openBrowser, until } from './channel-history-fixture';
import { installDesktopBridge } from './desktop-browser-fixture';

describe('Desktop first-launch onboarding wizard', () => {
  const createdGroups: Array<{ id: string; name: string }> = [];
  const createdChannels: Array<{ id: string; name: string; groupId?: string }> = [];

  const api = channelApi(true, async (request, headers) => {
    const url = new URL(request.url);
    if (request.method === 'POST' && url.pathname === '/api/sidebar-groups') {
      const body = (await request.json()) as { name: string };
      const group = { id: `grp-${createdGroups.length + 1}`, name: body.name, sortOrder: createdGroups.length };
      createdGroups.push(group);
      return Response.json({ group }, { headers });
    }
    if (request.method === 'POST' && url.pathname === '/api/channels') {
      const body = (await request.json()) as { name: string };
      const channel = {
        id: `ch-${body.name}`,
        name: body.name,
        kind: 'channel',
        unreadCount: 0,
        createdAt: Date.now(),
      };
      createdChannels.push(channel);
      return Response.json({ channel }, { headers });
    }
    if (request.method === 'POST' && /^\/api\/channels\/[^/]+\/placement$/.test(url.pathname)) {
      const body = (await request.json()) as { starred?: boolean; groupId?: string | null };
      const channelId = decodeURIComponent(url.pathname.split('/')[3]);
      const found = createdChannels.find((c) => c.id === channelId);
      if (found && body.groupId) found.groupId = body.groupId;
      return Response.json({ starred: Boolean(body.starred), groupId: body.groupId ?? null }, { headers });
    }
  });

  let browser: Awaited<ReturnType<typeof openBrowser>>;
  beforeAll(async () => {
    api.seed('general', 1);
    browser = await openBrowser(api.origin);
  }, 30000);

  afterAll(async () => {
    try {
      await browser?.close();
    } finally {
      api.close();
    }
  });

  async function saveScreenshot(tab: Awaited<ReturnType<typeof browser.newTab>>['tab'], fileName: string) {
    const outDir = process.env.BUBAI_ONBOARDING_SCREENSHOT_DIR;
    if (!outDir) return;
    fs.mkdirSync(outDir, { recursive: true });
    const res = await tab.send<{ data: string }>('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(outDir, fileName), Buffer.from(res.data, 'base64'));
  }

  it('runs Step 1 (BubCLI import) -> Step 2 (Adapter init + advanced model/effort) -> Step 3 (Project channels) -> Step 4 (Done)', async () => {
    const { tab, close } = await browser.newTab();
    try {
      await tab.send('Emulation.setDeviceMetricsOverride', {
        width: 1280,
        height: 840,
        deviceScaleFactor: 2,
        mobile: false,
      });
      await installDesktopBridge(tab, 'desktop-onboarding-token', { skipOnboarding: false });
      await tab.send('Page.addScriptToEvaluateOnNewDocument', {
        source: `
          const baseInvoke = window.__TAURI_INTERNALS__.invoke;
          const now = Date.now();
          let desktopAgents = [];
          window.onboardingCalls = [];
          window.__TAURI_INTERNALS__.invoke = async (command, args) => {
            window.onboardingCalls.push({ command, args });
            if (command === 'bridge_list_agents') return desktopAgents.map(a => ({ ...a }));
            if (command === 'bridge_discover_cli_bots') {
              return {
                configPath: '~/.bubai/config.json',
                cliDaemonRunning: true,
                cliDaemonPid: 42108,
                bots: [
                  {
                    id: 'cli-codex-dev',
                    name: 'Local Codex Dev',
                    cli: 'codex',
                    cwd: '/Users/dev/Projects/github/bubai',
                    serverUrl: window.location.origin,
                    matchesCurrentServer: true,
                    alreadyInDesktop: false,
                  },
                  {
                    id: 'cli-agy-neon',
                    name: 'AGY Gemini 4 Neon',
                    cli: 'antigravity',
                    cwd: '/Users/dev/Projects/github/bubai',
                    serverUrl: window.location.origin,
                    matchesCurrentServer: true,
                    alreadyInDesktop: false,
                  },
                  {
                    id: 'cli-old-staging',
                    name: 'Old Staging Bot',
                    cli: 'claude',
                    cwd: '/Users/dev/Projects/github/legacy',
                    serverUrl: 'https://staging.bubai.app',
                    matchesCurrentServer: false,
                    alreadyInDesktop: false,
                  },
                ],
              };
            }
            if (command === 'bridge_import_cli_bots') {
              const ids = args?.req?.botIds ?? [];
              desktopAgents = [
                ...desktopAgents,
                ...ids.map(id => ({ id, name: id, cli: id.includes('agy') ? 'antigravity' : 'codex', cwd: '/Users/dev/Projects/github/bubai' })),
              ];
              return { importedCount: ids.length, stoppedCliDaemon: Boolean(args?.req?.takeover) };
            }
            if (command === 'bridge_detect_clis') {
              return [
                { id: 'claude', name: 'Claude Code', installed: true, supported: true, path: '/opt/homebrew/bin/claude', version: 'v1.0.32' },
                { id: 'codex-app', name: 'Codex App', installed: true, supported: true, path: '/Users/dev/.local/bin/codex', version: 'v0.42.0' },
                { id: 'antigravity', name: 'Antigravity (AGY)', installed: true, supported: true, path: '/Users/dev/.local/bin/agy', version: 'v0.9.1' },
                { id: 'grok', name: 'Grok CLI', installed: false, supported: true },
                { id: 'pi', name: 'Pi Agent', installed: false, supported: true },
                { id: 'cursor', name: 'Cursor Agent', installed: false, supported: true },
                { id: 'botmux', name: 'Botmux', installed: true, supported: false, reason: '请在下方 Botmux 面板连接已有 Agent' },
              ];
            }
            if (command === 'bridge_list_botmux_agents') {
              return { available: [{ botId: 'bm-1', name: 'Botmux Worker', cli: 'claude', cwd: '/Users/dev/Projects/github/bubai', online: true }], configured: [] };
            }
            if (command === 'bridge_discover_local_projects') {
              return [
                { name: 'bubai', path: '/Users/dev/Projects/github/bubai', sources: ['Claude', 'Codex', 'BubCLI'], lastActiveMs: now - 2 * 3600 * 1000 },
                { name: 'convax', path: '/Users/dev/Projects/github/convax', sources: ['Codex'], lastActiveMs: now - 26 * 3600 * 1000 },
                { name: 'note', path: '/Users/dev/Projects/github/note', sources: ['Claude'], lastActiveMs: now - 6 * 86400 * 1000 },
              ];
            }
            if (command === 'bridge_add_agent') {
              const created = { id: 'added-' + args.req.cli, ...args.req };
              desktopAgents.push(created);
              return created;
            }
            if (command === 'app_notification_permission') return 'granted';
            if (command === 'app_get_shortcut') return 'CommandOrControl+Shift+B';
            if (command === 'updater_check') return { available: false, enabled: false };
            return baseInvoke(command, args);
          };
        `,
      });

      await tab.send('Page.navigate', { url: browser.url + '#channel=general' });

      // Step 1: Discovered BubCLI bots
      await until('step 1 cli-bots rendered', () =>
        tab.eval("document.querySelector('[data-desktop-onboarding]')?.getAttribute('data-onboarding-step') === 'cli-bots'"),
      30000);
      await saveScreenshot(tab, 'desktop-onboarding-step1-cli-bots.png');

      await tab.clickElement('[data-onboarding-next="cli-bots"]');

      // Step 2: Detected adapters + advanced options
      await until('step 2 adapters rendered', () =>
        tab.eval("document.querySelector('[data-desktop-onboarding]')?.getAttribute('data-onboarding-step') === 'adapters'"),
      );
      const importCall = await tab.eval<{ botIds: string[]; takeover: boolean }>(
        "window.onboardingCalls.find(c => c.command === 'bridge_import_cli_bots')?.args?.req",
      );
      assert.deepEqual(importCall.botIds, ['cli-codex-dev', 'cli-agy-neon']);
      assert.equal(importCall.takeover, true);

      // Enable Codex App adapter too, open advanced panel, and set model + reasoning effort
      await tab.eval("document.querySelector('[data-onboarding-adapter-toggle=\"codex-app\"]')?.click()");
      await until('codex-app advanced toggle visible', () =>
        tab.eval("Boolean(document.querySelector('[data-onboarding-adapter-advanced=\"codex-app\"]'))"),
      );
      await tab.eval("document.querySelector('[data-onboarding-adapter-advanced=\"codex-app\"]')?.click()");
      await until('codex-app model input visible', () =>
        tab.eval("Boolean(document.querySelector('[data-agent-runtime-fields=\"codex-app\"] [data-runtime-model]'))"),
      );
      await tab.eval(`(() => {
        const el = document.querySelector('[data-agent-runtime-fields="codex-app"] [data-runtime-model]');
        el?.scrollIntoView({ block: 'center' });
        el?.focus();
      })()`);
      await tab.send('Input.insertText', { text: 'gpt-5' });
      await tab.eval("document.querySelector('[data-onboarding-adapter=\"codex-app\"]')?.scrollIntoView({ block: 'center' })");
      await saveScreenshot(tab, 'desktop-onboarding-step2-adapters-advanced.png');

      await tab.eval("document.querySelector('[data-onboarding-next=\"adapters\"]')?.click()");

      // Step 3: Local projects -> Channel / Channel Group
      await until('step 3 projects rendered', () =>
        tab.eval("document.querySelector('[data-desktop-onboarding]')?.getAttribute('data-onboarding-step') === 'projects'"),
      );
      const addedReqs = await tab.eval<Array<{ cli: string; model?: string; permission?: string }>>(
        "window.onboardingCalls.filter(c => c.command === 'bridge_add_agent').map(c => c.args.req)",
      );
      assert.ok(addedReqs.some((r) => r.cli === 'claude'));
      const codexReq = addedReqs.find((r) => r.cli === 'codex-app');
      assert.equal(codexReq?.model, 'gpt-5');
      assert.equal(codexReq?.permission, 'workspace-write');

      await saveScreenshot(tab, 'desktop-onboarding-step3-projects.png');

      // Switch mode to verify preview updates, then switch back to recommended single-group
      await tab.eval("document.querySelector('[data-onboarding-project-mode=\"group-per-project\"]')?.click()");
      await until('group-per-project preview shown', () =>
        tab.eval("document.querySelector('[data-onboarding-sidebar-preview]')?.textContent?.includes('#bubai-general')"),
      );
      await tab.eval("document.querySelector('[data-onboarding-project-mode=\"single-group\"]')?.click()");
      await tab.eval("document.querySelector('[data-onboarding-next=\"projects\"]')?.click()");

      // Step 4: Done
      await until('step 4 done rendered', () =>
        tab.eval("document.querySelector('[data-desktop-onboarding]')?.getAttribute('data-onboarding-step') === 'done'"),
      );
      assert.equal(createdGroups.length, 1);
      assert.equal(createdGroups[0].name, '本地项目');
      assert.deepEqual(
        createdChannels.map((c) => c.name),
        ['bubai', 'convax'],
      );
      await saveScreenshot(tab, 'desktop-onboarding-step4-done.png');

      await tab.eval("document.querySelector('[data-onboarding-finish]')?.click()");
      await until('onboarding closed', () =>
        tab.eval("!document.querySelector('[data-desktop-onboarding]')"),
      );
      assert.equal(
        await tab.eval("Object.keys(localStorage).some(k => k.startsWith('bubai:desktop_onboarding_done:') && localStorage.getItem(k) === '1')"),
        true,
      );
    } finally {
      await close();
    }
  }, 45000);
});
