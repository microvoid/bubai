import assert from 'node:assert/strict';
import { afterAll, beforeAll, describe, it } from 'bun:test';
import { channelApi, message, openBrowser, until } from './channel-history-fixture';
import { installDesktopBridge } from './desktop-browser-fixture';

describe('Desktop native workflow integration', () => {
  const api = channelApi(true);
  let browser: Awaited<ReturnType<typeof openBrowser>>;
  beforeAll(async () => {
    api.seed('general', 2); api.seed('other', 2);
    try { browser = await openBrowser(api.origin); }
    catch (error) {
      if (!(error instanceof Error) || !error.message.includes('Chrome debugging port')) throw error;
      browser = await openBrowser(api.origin);
    }
  }, 60000);
  afterAll(async () => { try { await browser?.close(); } finally { api.close(); } });

  it('sends background mentions and approvals once, updates the tray, and routes native clicks', async () => {
    const { tab, close } = await browser.newTab();
    try {
      await installDesktopBridge(tab, 'desktop-fixture');
      await tab.send('Page.addScriptToEvaluateOnNewDocument', { source: `
        localStorage.setItem('bubai.desktopNotifications', 'true');
        window.desktopCalls = [];
        window.desktopFocused = false;
        document.hasFocus = () => window.desktopFocused;
        const callbacks = new Map(), listeners = new Map();
        let nextId = 0;
        const original = window.__TAURI_INTERNALS__.invoke;
        window.__TAURI_INTERNALS__.transformCallback = callback => { const id = ++nextId; callbacks.set(id, callback); return id; };
        window.__TAURI_INTERNALS__.invoke = async (command, args) => {
          window.desktopCalls.push({ command, args });
          if (command === 'plugin:event|listen') { listeners.set(args.event, args.handler); return args.handler; }
          if (command === 'plugin:event|unlisten') { listeners.delete(args.event); return; }
          if (command === 'app_notification_permission') return 'granted';
          if (command === 'app_get_shortcut') return 'CommandOrControl+Shift+B';
          if (command === 'updater_check') return { enabled: true, available: true, version: '0.2.0' };
          if (command === 'updater_install') throw new Error('Fixture download failure');
          if (command === 'bridge_list_agents' || command === 'bridge_detect_clis') return [];
          return original(command, args);
        };
        window.emitDesktopEvent = (event, payload) => callbacks.get(listeners.get(event))?.({ payload });
      ` });
      await tab.send('Page.navigate', { url: browser.url + 'channel/general' });
      try {
        await until('desktop workspace and socket', () => tab.eval("desktopCalls.some(call => call.command === 'app_update_tray' && call.args.req.connectionState === 'connected' && call.args.req.onlineAgents === 1)"), 30000);
      } catch (error) {
        throw new Error(String(error) + '\n' + JSON.stringify(await tab.eval(`({
          text: document.body.innerText.slice(0, 1200),
          tray: desktopCalls.filter(call => call.command === 'app_update_tray'),
          commands: desktopCalls.map(call => call.command)
        })`)) + '\n' + tab.consoleErrors.join('\n'));
      }
      const row = { ...message('other', 3, '@Reader please review'), createdAt: Date.now() };
      api.data.get('other')!.push(row);
      api.push('message.created', row); api.push('message.created', row);
      await until('native mention notification', () => tab.eval("desktopCalls.filter(call => call.command === 'app_notify').length === 1"));
      api.push('message.created', { ...row, id: 'ordinary', content: 'ordinary chatter' });
      api.push('asks.updated', { asks: [
        { askId: 'mine', larkAppId: 'agent', permissionOwnerId: 'u-owner', channelId: 'other', title: 'Approve change' },
        { askId: 'other-owner', larkAppId: 'agent', permissionOwnerId: 'someone-else', channelId: 'other' },
      ] });
      await until('native approval notification', () => tab.eval("desktopCalls.filter(call => call.command === 'app_notify').length === 2"));
      assert.equal(await tab.eval("desktopCalls.filter(call => call.command === 'app_update_tray').at(-1).args.req.pendingAsks"), 1);
      await tab.eval("emitDesktopEvent('notification:clicked', '/channel/other?message=other-3')");
      await until('native route target loaded', () => api.messageLookups.includes('other-3'));
      assert.equal(await tab.eval('location.pathname + location.search'), '/channel/other?message=other-3');
      await until('update pill in top bar', () => tab.eval("Boolean(document.querySelector('[data-desktop-update-trigger]'))"));
      await tab.clickElement('[data-desktop-update-trigger]');
      await until('update popover opened', () => tab.eval("Boolean(document.querySelector('[data-desktop-update-popover] [data-desktop-update-install]'))"));
      await tab.clickElement('[data-desktop-update-popover] [data-desktop-update-install]');
      await until('failed update is visible and retryable', () => tab.eval("document.querySelector('[data-desktop-update-popover]')?.textContent?.includes('could not be installed') || document.querySelector('[data-desktop-update-popover]')?.textContent?.includes('Fixture download failure')"));
      assert.equal(await tab.eval("document.querySelector('[data-desktop-update-popover] [data-desktop-update-install]').disabled"), false);
      assert.equal(await tab.eval("desktopCalls.filter(call => call.command === 'app_notify').length"), 2);
    } finally { await close(); }
  }, 45000);

  it('keeps an open desktop update popover intact when a routed message jump finishes loading', async () => {
    const { tab, close } = await browser.newTab();
    const releaseLookup = api.delay('/api/messages/other-2');
    try {
      await installDesktopBridge(tab, 'desktop-fixture');
      await tab.send('Page.addScriptToEvaluateOnNewDocument', { source: `
        const callbacks = new Map(), listeners = new Map();
        let nextId = 0;
        const original = window.__TAURI_INTERNALS__.invoke;
        window.__TAURI_INTERNALS__.transformCallback = callback => { const id = ++nextId; callbacks.set(id, callback); return id; };
        window.__TAURI_INTERNALS__.invoke = async (command, args) => {
          if (command === 'plugin:event|listen') { listeners.set(args.event, args.handler); return args.handler; }
          if (command === 'plugin:event|unlisten') { listeners.delete(args.event); return; }
          if (command === 'updater_check') return { enabled: true, available: true, version: '0.2.0' };
          if (command === 'bridge_list_agents' || command === 'bridge_detect_clis') return [];
          return original(command, args);
        };
        window.emitDesktopEvent = (event, payload) => callbacks.get(listeners.get(event))?.({ payload });
        window.hasDesktopListener = event => listeners.has(event);
      ` });
      await tab.send('Page.navigate', { url: browser.url + 'channel/general' });
      await until('notification listener and update pill ready', () => tab.eval("hasDesktopListener('notification:clicked') && Boolean(document.querySelector('[data-desktop-update-trigger]'))"), 30000);
      await tab.eval("emitDesktopEvent('notification:clicked', '/channel/other?message=other-2')");
      await until('delayed message lookup in flight', () => api.messageLookups.includes('other-2'));
      await tab.clickElement('[data-desktop-update-trigger]');
      await until('update popover opened before jump settles', () => tab.eval("Boolean(document.querySelector('[data-desktop-update-popover] [data-desktop-update-install]'))"));
      await until('focus entered update popover', () => tab.eval("Boolean(document.querySelector('[data-desktop-update-popover]')?.contains(document.activeElement))"));
      releaseLookup();
      api.resume('/api/messages/other-2');
      await until('highlighted target message rendered', () => tab.eval("Boolean(document.querySelector('[data-message-id=\"other-2\"][data-message-highlighted=\"true\"]'))"));
      await tab.eval('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      assert.equal(await tab.eval("Boolean(document.querySelector('[data-desktop-update-popover] [data-desktop-update-install]'))"), true);
      assert.equal(await tab.eval("document.querySelector('[data-desktop-update-trigger]')?.getAttribute('aria-expanded')"), 'true');
      assert.equal(await tab.eval("Boolean(document.querySelector('[data-desktop-update-popover]')?.contains(document.activeElement))"), true);
    } finally {
      releaseLookup();
      api.resume('/api/messages/other-2');
      await close();
    }
  }, 45000);

  it('consumes a native route queued before the workspace was mounted', async () => {
    const { tab, close } = await browser.newTab();
    try {
      await installDesktopBridge(tab, 'desktop-fixture');
      await tab.send('Page.addScriptToEvaluateOnNewDocument', { source: `
        const original = window.__TAURI_INTERNALS__.invoke;
        let pending = '/channel/other?message=other-1';
        window.__TAURI_INTERNALS__.invoke = async (command, args) => {
          if (command === 'app_take_pending_route') { const route = pending; pending = null; return route; }
          return original(command, args);
        };
      ` });
      await tab.send('Page.navigate', { url: browser.url + 'channel/general' });
      await until('queued native route', () => tab.eval("location.pathname === '/channel/other' && new URLSearchParams(location.search).get('message') === 'other-1'"), 30000);
      await until('queued message loaded', () => api.messageLookups.includes('other-1'));
      await until('queued message focused when no overlay is open', () => tab.eval("document.activeElement?.getAttribute('data-message-id') === 'other-1'"));
    } finally { await close(); }
  }, 45000);
});
