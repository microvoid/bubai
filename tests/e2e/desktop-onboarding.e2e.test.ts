import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, it } from 'bun:test';
import { onboardingStorageKey } from '../../apps/web/src/features/desktop/cli-runtime-options';
import { channelApi, openBrowser, until } from './channel-history-fixture';
import { installDesktopBridge } from './desktop-browser-fixture';

describe('Desktop first-launch onboarding wizard', () => {
  const api = channelApi(true, (request, headers) => {
    if (new URL(request.url).pathname !== '/api/bootstrap') return;
    return Response.json({
      channels: [{ id: 'general', name: 'general', kind: 'channel' }],
      participants: [{ id: 'u-owner', name: 'Reader', role: 'human' }],
      sessions: [], asks: [],
    }, { headers });
  });
  const completionKey = JSON.stringify(onboardingStorageKey(api.origin, api.viewerId));
  const completionValue = `localStorage.getItem(${completionKey})`;
  let browser: Awaited<ReturnType<typeof openBrowser>>;

  beforeAll(async () => {
    api.seed('general', 1);
    browser = await openBrowser(api.origin, { locale: 'zh-CN' });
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
    await Bun.sleep(300); // Capture after the dialog transition settles.
    const res = await tab.send<{ data: string }>('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(outDir, fileName), Buffer.from(res.data, 'base64'));
  }

  it('imports eligible BubCLI bots before continuing to local Agent setup', async () => {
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
          localStorage.removeItem(${completionKey});
          const baseInvoke = window.__TAURI_INTERNALS__.invoke;
          window.onboardingCalls = [];
          window.__TAURI_INTERNALS__.invoke = async (command, args) => {
            window.onboardingCalls.push({ command, args });
            if (command === 'bridge_discover_cli_bots') {
              return {
                configPath: '~/.bubai/config.json',
                cliDaemonRunning: true,
                cliDaemonPid: 42108,
                bots: [
                  {
                    id: 'cli-codex-app-dev',
                    name: 'CodexApp GPT-6 Astra Ultra',
                    cli: 'codex-app',
                    cwd: '/Users/dev/Projects/github/bubai',
                    serverUrl: window.location.origin,
                    matchesCurrentServer: true,
                    alreadyInDesktop: false,
                  },
                  {
                    id: 'cli-agy-neon',
                    name: 'AGY Gemini 4 Neon Medium',
                    cli: 'antigravity',
                    cwd: '/Users/dev/Projects/github/bubai',
                    serverUrl: window.location.origin,
                    matchesCurrentServer: true,
                    alreadyInDesktop: false,
                  },
                  {
                    id: 'cli-grok-47',
                    name: 'Grok 4.7',
                    cli: 'grok',
                    cwd: '/Users/dev/Projects/github/bubai',
                    serverUrl: window.location.origin,
                    matchesCurrentServer: true,
                    alreadyInDesktop: false,
                  },
                  {
                    id: 'cli-claude-code',
                    name: 'Claude Code',
                    cli: 'claude',
                    cwd: '/Users/dev/Projects/github/bubai',
                    serverUrl: window.location.origin,
                    matchesCurrentServer: true,
                    alreadyInDesktop: false,
                  },
                  {
                    id: 'cli-opencode-1',
                    name: 'OpenCode Big Pickle',
                    cli: 'opencode',
                    cwd: '/Users/dev/Projects/github/bubai',
                    serverUrl: window.location.origin,
                    matchesCurrentServer: true,
                    alreadyInDesktop: false,
                  },
                  {
                    id: 'cli-codex-sol',
                    name: 'CodexApp GPT-6.2 Sol Ultra',
                    cli: 'codex-app',
                    cwd: '/Users/dev/Projects/github/convax',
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
              return { importedCount: ids.length, stoppedCliDaemon: Boolean(args?.req?.takeover) };
            }
            if (command === 'app_notification_permission') return 'granted';
            if (command === 'app_get_shortcut') return 'CommandOrControl+Shift+B';
            if (command === 'updater_check') return { available: false, enabled: false };
            return baseInvoke(command, args);
          };
        `,
      });

      await tab.send('Page.navigate', { url: browser.url + 'channel/general' });

      await until(
        'cli-bots step rendered',
        () => tab.eval("document.querySelector('[data-desktop-onboarding]')?.getAttribute('data-onboarding-step') === 'cli-bots'"),
        30000,
      );
      await saveScreenshot(tab, 'desktop-onboarding-step1-cli-bots.png');

      await tab.clickElement('[data-onboarding-select-all]');
      await until('import disabled after deselecting all', () => tab.eval("document.querySelector('[data-onboarding-next=\"cli-bots\"]')?.disabled"));
      await tab.clickElement('[data-onboarding-select-all]');
      await tab.clickElement('[data-onboarding-next="cli-bots"]');

      await until('local setup after import', () =>
        tab.eval("Boolean(document.querySelector('[data-desktop-onboarding][data-onboarding-step=\"create\"] [data-local-agent-form]'))"),
      );

      const importCall = await tab.eval<{ botIds: string[]; takeover: boolean }>(
        "window.onboardingCalls.find(c => c.command === 'bridge_import_cli_bots')?.args?.req",
      );
      assert.deepEqual(importCall.botIds, [
        'cli-codex-app-dev',
        'cli-agy-neon',
        'cli-grok-47',
        'cli-claude-code',
        'cli-opencode-1',
        'cli-codex-sol',
      ]);
      assert.equal(importCall.takeover, true);
      assert.equal(await tab.eval(completionValue), null);
      await tab.clickElement('[data-local-agent-action="cancel"]');
      await until('onboarding completed by skipping creation', () => tab.eval(`${completionValue} === '2'`));
    } finally {
      await close();
    }
  }, 45000);

  it('shows setup with no existing configuration even after legacy auto-completion', async () => {
    const { tab, close } = await browser.newTab();
    try {
      await installDesktopBridge(tab, 'desktop-onboarding-token', { skipOnboarding: false });
      const { identifier } = await tab.send<{ identifier: string }>('Page.addScriptToEvaluateOnNewDocument', {
        source: `localStorage.setItem(${completionKey}, '1');`,
      });
      await tab.send('Page.addScriptToEvaluateOnNewDocument', {
        source: `
          const baseInvoke = window.__TAURI_INTERNALS__.invoke;
          window.__TAURI_INTERNALS__.invoke = async (command, args) => {
            if (command === 'bridge_discover_cli_bots') {
              return { configPath: '~/.bubai/config.json', cliDaemonRunning: false, bots: [] };
            }
            if (command === 'bridge_list_agents') return [];
            if (command === 'bridge_detect_clis') return [{ id: 'codex-app', name: 'Codex', installed: true, supported: true }];
            if (command === 'app_notification_permission') return 'granted';
            if (command === 'app_get_shortcut') return 'CommandOrControl+Shift+B';
            if (command === 'updater_check') return { available: false, enabled: false };
            return baseInvoke(command, args);
          };
        `,
      });

      await tab.send('Page.navigate', { url: browser.url + 'channel/general' });

      await until(
        'visible welcome step',
        () => tab.eval("Boolean(document.querySelector('[data-desktop-onboarding][data-onboarding-step=\"welcome\"]'))"),
        30000,
      );
      await tab.send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
      await saveScreenshot(tab, 'desktop-onboarding-welcome.png');
      await tab.clickElement('[data-onboarding-next="welcome"]');
      await until('detected local tool in setup', () => tab.eval("document.querySelector('[data-desktop-onboarding] [data-local-agent-name]')?.value === 'Local Codex'"));
      await saveScreenshot(tab, 'desktop-onboarding-create.png');
      assert.equal(await tab.eval(completionValue), '1');
      await tab.clickElement('[data-local-agent-action="cancel"]');
      await until('explicit onboarding completion', () => tab.eval(`${completionValue} === '2'`));

      const navigationTime = await tab.eval<number>('performance.timeOrigin');
      await tab.send('Page.reload');
      await until('workspace on the next launch', () =>
        tab.eval(`performance.timeOrigin !== ${navigationTime} && Boolean(document.querySelector('[data-app="agents"]'))`),
      );
      await tab.clickElement('[data-app="agents"]');
      await until('Agents page accessible without reopening setup', () => tab.eval("Boolean(document.querySelector('main[aria-label=\"Agents\"] [data-agent-action=\"new\"]'))"));
      assert.equal(await tab.eval("Boolean(document.querySelector('[data-desktop-onboarding]'))"), false);
    } finally {
      await close();
    }
  }, 45000);

  it('preserves the legacy completion when a local Agent already exists', async () => {
    const { tab, close } = await browser.newTab();
    try {
      await installDesktopBridge(tab, 'desktop-onboarding-token', { skipOnboarding: false });
      await tab.send('Page.addScriptToEvaluateOnNewDocument', {
        source: `
          localStorage.setItem(${completionKey}, '1');
          const baseInvoke = window.__TAURI_INTERNALS__.invoke;
          window.checkedLocalAgents = false;
          window.__TAURI_INTERNALS__.invoke = async (command, args) => {
            if (command === 'bridge_list_agents') {
              window.checkedLocalAgents = true;
              return [{ id: 'desktop-codex', name: 'Local Codex', cli: 'codex-app', cwd: '/tmp/desktop-workspace' }];
            }
            if (command === 'updater_check') return { available: false, enabled: false };
            return baseInvoke(command, args);
          };
        `,
      });
      await tab.send('Page.navigate', { url: browser.url });
      await until('existing local Agent verified', () => tab.eval('window.checkedLocalAgents'), 30000);
      await until('legacy completion migrated', () => tab.eval(`${completionValue} === '2'`));
      await tab.clickElement('[data-app="agents"]');
      await until('Agents page accessible without a setup wizard', () => tab.eval("Boolean(document.querySelector('main[aria-label=\"Agents\"]'))"));
      assert.equal(await tab.eval("Boolean(document.querySelector('[data-desktop-onboarding]'))"), false);
    } finally {
      await close();
    }
  }, 45000);

  it('creates a local Agent from the desktop empty state and keeps remote setup available', async () => {
    const { tab, close } = await browser.newTab();
    try {
      await installDesktopBridge(tab, 'desktop-onboarding-token');
      await tab.send('Page.addScriptToEvaluateOnNewDocument', {
        source: `
          const baseInvoke = window.__TAURI_INTERNALS__.invoke;
          window.onboardingCalls = [];
          window.runtimeInstalled = false;
          window.__TAURI_INTERNALS__.invoke = async (command, args) => {
            window.onboardingCalls.push({ command, args });
            if (command === 'bridge_detect_clis') return [{ id: 'codex-app', name: 'Codex', installed: window.runtimeInstalled, supported: true }];
            if (command === 'app_pick_directory') return '/tmp/desktop-workspace';
            if (command === 'bridge_add_agent') return { id: 'desktop-codex', ...args.req };
            if (command === 'updater_check') return { available: false, enabled: false };
            return baseInvoke(command, args);
          };
        `,
      });
      await tab.send('Page.navigate', { url: browser.url + 'agents' });
      await until('desktop empty state', () => tab.eval("Boolean(document.querySelector('main[aria-label=\"Agents\"] [data-agent-action=\"new\"]'))"), 30000);
      assert.equal(await tab.eval("document.querySelector('main[aria-label=\"Agents\"]').textContent.includes('Use BubAI CLI')"), false);
      await saveScreenshot(tab, 'desktop-agents-empty.png');

      await tab.clickElement('[data-agent-action="new"]');
      await until('runtime guidance without an installed tool', () => tab.eval("document.querySelector('[data-desktop-agent-setup=\"new-agent\"]')?.textContent.includes('未检测到受支持的本地运行时')"));
      assert.equal(await tab.eval("Boolean(document.querySelector('[data-local-agent-action=\"add\"]:enabled'))"), false);
      await saveScreenshot(tab, 'desktop-agent-missing-runtime.png');
      await tab.eval('window.runtimeInstalled = true');
      await tab.clickElement('[data-local-agent-action="detect"]');
      await until('native Agent creation form', () => tab.eval("document.querySelector('[data-desktop-agent-setup=\"new-agent\"] [data-local-agent-name]')?.value === 'Local Codex'"));
      await tab.clickElement('[data-local-agent-action="directory"]');
      await tab.clickElement('[data-local-agent-action="add"]');
      await until('native Agent form closed after creation', () => tab.eval("!document.querySelector('[data-desktop-agent-setup=\"new-agent\"]')"));
      assert.deepEqual(await tab.eval("window.onboardingCalls.find(call => call.command === 'bridge_add_agent')?.args?.req"), {
        name: 'Local Codex', cli: 'codex-app', cwd: '/tmp/desktop-workspace', permission: 'workspace-write',
      });
      await until('workspace live connection', () => api.connected);
      api.push('presence.updated', { participants: [
        { id: 'u-owner', name: 'Reader', role: 'human' },
        { id: 'desktop-codex', name: 'Local Codex', role: 'agent', cliId: 'codex-app', status: 'online' },
      ] });
      await until('created Agent visible in the workspace', () => tab.eval("Boolean(document.querySelector('[data-agent=\"desktop-codex\"]'))"));

      await tab.clickElement('[data-agent-action="connect-remote"]');
      const commands = await until('commands in remote Agent setup', () => tab.eval<string>("Array.from(document.querySelectorAll('[role=\"dialog\"] pre code'), code => code.textContent).join('\\n')"));
      assert.ok(commands.includes('npm install -g @bubx/cli'));
      const loginCommand = `bub login --server ${api.origin} --community ${api.orgId}`;
      assert.ok(commands.includes(loginCommand));
      assert.ok(commands.includes('bub agent add --cli codex'));
      await saveScreenshot(tab, 'desktop-agent-connect-remote.png');

      await tab.eval(`void Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: async command => { window.copiedCommand = command; } },
      })`);
      await tab.clickElement('[data-connect-command="login"]');
      assert.equal(await until('login command copied', () => tab.eval<string>('window.copiedCommand')), loginCommand);
    } finally {
      await close();
    }
  }, 45000);

  it('populates AGY models from bridge_list_cli_models and submits the chosen model', async () => {
    const { tab, close } = await browser.newTab();
    try {
      await tab.send('Emulation.setDeviceMetricsOverride', {
        width: 1280,
        height: 840,
        deviceScaleFactor: 2,
        mobile: false,
      });
      await installDesktopBridge(tab, 'desktop-onboarding-token');
      await tab.send('Page.addScriptToEvaluateOnNewDocument', {
        source: `
          const baseInvoke = window.__TAURI_INTERNALS__.invoke;
          window.agyCalls = [];
          window.__TAURI_INTERNALS__.invoke = async (command, args) => {
            window.agyCalls.push({ command, args });
            if (command === 'bridge_detect_clis') {
              return [{ id: 'antigravity', name: 'Antigravity (AGY)', installed: true, supported: true }];
            }
            if (command === 'bridge_list_cli_models' && args?.cli === 'antigravity') {
              return [
                { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
                { id: 'gemini-4-neon-medium', label: 'Gemini 4 Neon (Medium)' },
                { id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)' },
              ];
            }
            if (command === 'app_pick_directory') return '/Users/dev/Projects/github/bubai';
            if (command === 'bridge_add_agent') return { id: 'desktop-agy', ...args.req };
            if (command === 'updater_check') return { available: false, enabled: false };
            return baseInvoke(command, args);
          };
        `,
      });
      await tab.send('Page.navigate', { url: browser.url + 'agents' });
      await until('agents empty state', () => tab.eval("Boolean(document.querySelector('main[aria-label=\"Agents\"] [data-agent-action=\"new\"]'))"), 30000);
      await tab.clickElement('[data-agent-action="new"]');
      await until('AGY form ready with model selector', () =>
        tab.eval("Boolean(document.querySelector('[data-agent-model-fields=\"antigravity\"]')) && window.agyCalls.some(c => c.command === 'bridge_list_cli_models')"),
      );
      await tab.clickElement('[data-local-agent-action="directory"]');
      await until('directory filled', () =>
        tab.eval("document.querySelector('[data-local-agent-form]')?.textContent?.includes('~/Projects/github/bubai')"),
      );
      await saveScreenshot(tab, 'desktop-agent-agy-create.png');
    } finally {
      await close();
    }
  }, 45000);
});
