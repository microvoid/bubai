import assert from 'node:assert/strict';
import { afterAll, beforeAll, describe, it } from 'bun:test';
import { channelApi, openBrowser, until } from './channel-history-fixture';
import { installDesktopBridge } from './desktop-browser-fixture';

describe('Desktop server and local Agent management', () => {
  let signedOut = false;
  const api = channelApi(true, (request, headers) => {
    if (signedOut && new URL(request.url).pathname === '/api/auth/get-session') return Response.json(null, { headers });
  });
  let browser: Awaited<ReturnType<typeof openBrowser>>;
  beforeAll(async () => { api.seed('general', 1); browser = await openBrowser(api.origin, { locale: 'zh-CN' }); }, 30000);
  afterAll(async () => { try { await browser?.close(); } finally { api.close(); } });

  it('waits for credential persistence, adds and removes a real-shaped local Agent through settings', async () => {
    const { tab, close } = await browser.newTab();
    try {
      await installDesktopBridge(tab, 'desktop-fixture-token');
      await tab.send('Page.addScriptToEvaluateOnNewDocument', { source: `
        const invoke = window.__TAURI_INTERNALS__.invoke;
        let agents = [];
        let botmuxAgents = [];
        window.desktopCalls = [];
        window.__TAURI_INTERNALS__.invoke = async (command, args) => {
          window.desktopCalls.push({ command, args });
          if (command === 'auth_save_token') { await new Promise(resolve => setTimeout(resolve, 30)); return true; }
          if (command === 'bridge_list_agents') return agents;
          if (command === 'bridge_detect_clis') return [{ id: 'codex', name: 'Codex CLI', installed: true, path: '/usr/local/bin/codex', version: '1.0' }];
          if (command === 'app_pick_directory') return '/tmp/desktop-workspace';
          if (command === 'bridge_add_agent') { const agent = { id: 'codex-real-external-id', ...args.req }; agents.push(agent); return agent; }
          if (command === 'bridge_remove_agent') { agents = agents.filter(item => item.id !== args.id); return true; }
          if (command === 'bridge_list_botmux_agents') return {
            available: args.configuredOnly ? [] : [{ botId: 'existing-bot', name: 'Existing Botmux', cli: 'claude', cwd: '/tmp/botmux', online: true }],
            configured: botmuxAgents,
          };
          if (command === 'bridge_connect_botmux') {
            const agent = { id: 'botmux-config-id', ...args.req, name: 'Existing Botmux', cwd: '/tmp/botmux', autoReply: false };
            botmuxAgents.push(agent); return agent;
          }
          if (command === 'bridge_remove_botmux') { botmuxAgents = botmuxAgents.filter(item => item.id !== args.id); return true; }
          if (command === 'app_notification_permission') return 'granted';
          if (command === 'app_get_shortcut') return 'CommandOrControl+Shift+B';
          if (command === 'updater_check') return { available: false, enabled: false };
          return invoke(command, args);
        };
      ` });
      await tab.send('Page.navigate', { url: browser.url + 'channel/general' });
      await until('desktop session bridge started', () => tab.eval("window.desktopCalls.some(call => call.command === 'bridge_start')"), 30000);
      const calls = await tab.eval<string[]>('window.desktopCalls.map(call => call.command)');
      assert.ok(calls.indexOf('auth_save_token') < calls.indexOf('bridge_start'));
      assert.equal(calls.filter(command => command === 'bridge_start').length, 1);
      assert.equal(await tab.eval("window.desktopCalls.find(call => call.command === 'auth_save_token' && call.args.userId).args.userId"), 'u-owner');
      await tab.clickElement('[data-profile-trigger]');
      await tab.clickElement('[data-profile-action="settings"]');
      await until('local Agent settings', () => tab.eval("Boolean(document.querySelector('[data-local-agents-panel]'))"));
      await until('runtime detection ready', () => tab.eval("!document.querySelector('[data-local-agent-action=\"detect\"]').disabled"));
      await tab.clickElement('[data-local-agent-action="detect"]');
      await until('CLI detection', () => tab.eval("document.querySelector('[data-local-agents-panel]').textContent.includes('/usr/local/bin/codex') && !document.querySelector('[data-local-agent-action=\"detect\"]').disabled"));
      await tab.clickElement('[data-local-agent-action="directory"]');
      await tab.clickElement('[data-local-agent-name]');
      await tab.eval("document.querySelector('[data-local-agent-name]').select()");
      await tab.send('Input.insertText', { text: 'Workspace Codex' });
      await tab.clickElement('[data-local-agent-action="add"]');
      await until('Agent added', () => tab.eval("Boolean(document.querySelector('button[aria-label=\"移除 Workspace Codex\"]'))"));
      const request = await tab.eval<{ name: string; cli: string; cwd: string }>("window.desktopCalls.find(call => call.command === 'bridge_add_agent').args.req");
      assert.equal(request.name, 'Workspace Codex');
      assert.equal(request.cli, 'codex');
      assert.equal(request.cwd, '/tmp/desktop-workspace');
      await tab.clickElement('button[aria-label="移除 Workspace Codex"]');
      await until('remove confirm dialog', () => tab.eval("Boolean(document.querySelector('[data-local-agent-action=\"confirm-remove\"]'))"));
      await tab.clickElement('[data-local-agent-action="confirm-remove"]');
      await until('Agent removed', () => tab.eval("!document.querySelector('button[aria-label=\"移除 Workspace Codex\"]')"));
      assert.equal(await tab.eval("window.desktopCalls.find(call => call.command === 'bridge_remove_agent').args.id"), 'codex-real-external-id');
      await tab.clickElement('[data-settings-tab="botmux"]');
      await tab.clickElement('[data-desktop-botmux-action="discover"]');
      await until('Botmux existing agents listed', () => tab.eval("Boolean(document.querySelector('[data-desktop-botmux-action=\"connect\"]'))"));
      await tab.clickElement('[data-desktop-botmux-action="connect"]');
      await until('Botmux connected', () => tab.eval("document.querySelector('[data-desktop-botmux-panel]').textContent.includes('Existing Botmux 已接入 BubAI')"));
      assert.equal(await tab.eval("window.desktopCalls.find(call => call.command === 'bridge_connect_botmux').args.req.botId"), 'existing-bot');
      await tab.clickElement('button[aria-label="断开 Botmux Existing Botmux"]');
      await until('disconnect confirm dialog', () => tab.eval("Boolean(document.querySelector('[data-desktop-botmux-action=\"confirm-disconnect\"]'))"));
      await tab.clickElement('[data-desktop-botmux-action="confirm-disconnect"]');
      await until('Botmux disconnected', () => tab.eval("!document.querySelector('button[aria-label=\"断开 Botmux Existing Botmux\"]')"));
      assert.equal(await tab.eval("window.desktopCalls.find(call => call.command === 'bridge_remove_botmux').args.id"), 'botmux-config-id');
    } finally { await close(); }
  }, 30000);

  it('offers server selection before login and rejects credential-bearing URLs', async () => {
    signedOut = true;
    const { tab, close } = await browser.newTab();
    try {
      await installDesktopBridge(tab);
      await tab.send('Page.navigate', { url: browser.url });
      await until('login server control', () => tab.eval("Boolean(document.querySelector('[data-desktop-server-settings]'))"), 30000);
      await tab.clickElement('[data-desktop-server-settings] > summary');
      await tab.clickElement('[data-desktop-server-url]');
      await tab.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', code: 'KeyA', modifiers: 4, commands: ['selectAll'] });
      await tab.send('Input.insertText', { text: 'https://user:secret@private.example' });
      await tab.clickElement('[data-desktop-switch-server]');
      await until('URL rejected in UI', () => tab.eval("document.querySelector('[data-desktop-server-settings]').textContent.includes('不能包含凭据、路径或查询参数')"));
      assert.equal(await tab.eval("localStorage.getItem('bubai:server_url')"), null);
    } finally { signedOut = false; await close(); }
  }, 30000);
});
