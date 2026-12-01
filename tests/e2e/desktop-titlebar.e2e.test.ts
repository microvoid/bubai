import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, it } from 'bun:test';
import type { CdpSession } from './browser-cdp';
import { channelApi, openBrowser, until } from './channel-history-fixture';
import { installDesktopBridge } from './desktop-browser-fixture';

const search = 'header button[aria-haspopup="dialog"]';
const activity = '[data-activity-nav]';

async function openControls(page: CdpSession) {
  await page.clickElement(search);
  await until('search dialog opens', () => page.eval("Boolean(document.querySelector('[data-search-peek]'))"));
  await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await until('search dialog closes', () => page.eval("!document.querySelector('[data-search-peek]')"));
  await page.clickElement(activity);
  await until('activity opens', () => page.eval("Boolean(document.querySelector('[data-activity-panel]'))"));
}

describe('Workspace titlebar', () => {
  let signedOut = false;
  const api = channelApi(true, (request, headers) => {
    if (signedOut && new URL(request.url).pathname === '/api/auth/get-session') {
      return Response.json(null, { headers });
    }
  });
  let browser: Awaited<ReturnType<typeof openBrowser>>;
  beforeAll(async () => {
    api.seed('general', 1);
    browser = await openBrowser(api.origin);
  }, 30000);
  afterAll(async () => {
    try { await browser?.close(); } finally { api.close(); }
  });

  it('uses the top toolbar for native dragging and leaves Search and Activity clickable', async () => {
    const { tab, close } = await browser.newTab();
    try {
      await installDesktopBridge(tab);
      await tab.send('Page.navigate', { url: browser.url + '#channel=general' });
      await until('desktop workspace', () => tab.eval(`Boolean(document.querySelector('${activity}'))`), 30000);
      const hit = await tab.eval<{ top: number; blankDrags: boolean; controlsBlockDragging: boolean }>(`(() => {
        const header = document.querySelector('${search}').closest('header');
        const bounds = header.getBoundingClientRect();
        const y = bounds.top + bounds.height / 2;
        // Find empty toolbar space beyond the macOS traffic lights.
        const searchButton = header.querySelector('button[aria-haspopup="dialog"]');
        let blankDrags = false;
        for (let x = 100; x < bounds.right; x += 16) {
          const hit = document.elementFromPoint(x, y);
          if (header.contains(hit) && !hit.closest('button, [role="button"], input, a') &&
              hit.closest('[data-tauri-drag-region="deep"]') === header) {
            blankDrags = true;
            break;
          }
        }
        const controls = [searchButton, header.querySelector('button[aria-label="Hide sidebar"]')];
        return {
          top: bounds.top,
          blankDrags,
          // Tauri's deep drag contract stops at a clickable element unless the element
          // explicitly opts into dragging. Check the actual center hit, including icon children.
          controlsBlockDragging: controls.every(control => {
            if (!control) return false;
            const rect = control.getBoundingClientRect();
            const target = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
            return target?.closest('button,[role="button"],[data-tauri-drag-region]') === control &&
              [null, 'false'].includes(control.getAttribute('data-tauri-drag-region'));
          }),
        };
      })()`);
      assert.equal(hit.top, 0, 'The toolbar should occupy the macOS titlebar without an empty row above it');
      assert.ok(hit.blankDrags, 'A real hit in empty toolbar space must be inside the Tauri deep drag region');
      assert.ok(hit.controlsBlockDragging, 'Toolbar controls must receive pointer hits without starting a drag');
      const workspaceOverflow = await tab.eval<{ scrollHeight: number; innerHeight: number; scrollWidth: number; innerWidth: number }>(`({
        scrollHeight: document.documentElement.scrollHeight,
        innerHeight: window.innerHeight,
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      })`);
      assert.ok(
        workspaceOverflow.scrollHeight <= workspaceOverflow.innerHeight,
        `Desktop workspace should not overflow vertically (${workspaceOverflow.scrollHeight} > ${workspaceOverflow.innerHeight})`,
      );
      assert.ok(
        workspaceOverflow.scrollWidth <= workspaceOverflow.innerWidth,
        `Desktop workspace should not overflow horizontally (${workspaceOverflow.scrollWidth} > ${workspaceOverflow.innerWidth})`,
      );
      await openControls(tab);
      const capability = JSON.parse(readFileSync(new URL('../../apps/desktop/src-tauri/capabilities/default.json', import.meta.url), 'utf8'));
      assert.ok(capability.permissions.includes('core:window:allow-start-dragging'),
        'Tauri must grant the titlebar permission to start native window drags');
    } finally { await close(); }
  }, 45000);

  it('retains a draggable strip above the desktop sign-in screen before the workspace opens', async () => {
    const { tab, close } = await browser.newTab();
    try {
      signedOut = true;
      await installDesktopBridge(tab);
      await tab.send('Page.navigate', { url: browser.url });
      await until('desktop sign-in form', () => tab.eval("Boolean(document.querySelector('#auth-signin-title'))"));
      assert.equal(await tab.eval(`(() => {
        const hit = document.elementFromPoint(200, 8);
        const form = document.querySelector('input');
        return hit?.hasAttribute('data-tauri-drag-region') &&
          form && form.getBoundingClientRect().top >= hit.getBoundingClientRect().bottom;
      })()`), true);
      const signInOverflow = await tab.eval<{ scrollHeight: number; innerHeight: number }>(`({
        scrollHeight: document.documentElement.scrollHeight,
        innerHeight: window.innerHeight,
      })`);
      assert.ok(
        signInOverflow.scrollHeight <= signInOverflow.innerHeight,
        `Desktop sign-in screen should not overflow vertically (${signInOverflow.scrollHeight} > ${signInOverflow.innerHeight})`,
      );
      await tab.clickElement('input[type="email"]');
      assert.equal(await tab.eval("document.activeElement?.type === 'email'"), true);
    } finally { signedOut = false; await close(); }
  }, 30000);

  it('keeps the web toolbar interactive without a native drag region', async () => {
    const page = browser.page;
    await page.send('Page.navigate', { url: browser.url + '#channel=general' });
    await until('web workspace', () => page.eval(`Boolean(document.querySelector('${activity}'))`));
    assert.equal(await page.eval("document.querySelector('[data-tauri-drag-region]') === null"), true);
    await openControls(page);
  }, 30000);
});
