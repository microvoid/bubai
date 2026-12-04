import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, it } from 'bun:test';
import { channelApi, openBrowser, until } from './channel-history-fixture';
import { installDesktopBridge } from './desktop-browser-fixture';

describe('Desktop first-launch onboarding wizard', () => {
  const api = channelApi(true);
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

  it('imports discovered BubCLI bots and enters workspace directly in a single step', async () => {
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

      await tab.send('Page.navigate', { url: browser.url + '#channel=general' });

      await until(
        'cli-bots step rendered',
        () => tab.eval("document.querySelector('[data-desktop-onboarding]')?.getAttribute('data-onboarding-step') === 'cli-bots'"),
        30000,
      );
      await saveScreenshot(tab, 'desktop-onboarding-step1-cli-bots.png');

      await tab.clickElement('[data-onboarding-next="cli-bots"]');

      await until('onboarding closed after import', () =>
        tab.eval("!document.querySelector('[data-desktop-onboarding]')"),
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
      assert.equal(
        await tab.eval("Object.keys(localStorage).some(k => k.startsWith('bubai:desktop_onboarding_done:') && localStorage.getItem(k) === '1')"),
        true,
      );
    } finally {
      await close();
    }
  }, 45000);

  it('auto-completes immediately when no BubCLI bots exist on first launch', async () => {
    const { tab, close } = await browser.newTab();
    try {
      await installDesktopBridge(tab, 'desktop-onboarding-token', { skipOnboarding: false });
      await tab.send('Page.addScriptToEvaluateOnNewDocument', {
        source: `
          const baseInvoke = window.__TAURI_INTERNALS__.invoke;
          window.__TAURI_INTERNALS__.invoke = async (command, args) => {
            if (command === 'bridge_discover_cli_bots') {
              return { configPath: '~/.bubai/config.json', cliDaemonRunning: false, bots: [] };
            }
            if (command === 'app_notification_permission') return 'granted';
            if (command === 'app_get_shortcut') return 'CommandOrControl+Shift+B';
            if (command === 'updater_check') return { available: false, enabled: false };
            return baseInvoke(command, args);
          };
        `,
      });

      await tab.send('Page.navigate', { url: browser.url + '#channel=general' });

      await until(
        'onboarding auto-completed',
        () => tab.eval("Object.keys(localStorage).some(k => k.startsWith('bubai:desktop_onboarding_done:') && localStorage.getItem(k) === '1')"),
        30000,
      );
      assert.equal(await tab.eval("Boolean(document.querySelector('[data-desktop-onboarding]'))"), false);
    } finally {
      await close();
    }
  }, 30000);
});
