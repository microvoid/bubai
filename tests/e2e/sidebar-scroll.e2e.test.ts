import assert from 'node:assert/strict';
import { afterAll, beforeAll, describe, it } from 'bun:test';
import { channelApi, openBrowser, until } from './channel-history-fixture';

describe('Workspace navigation in short and narrow viewports', () => {
  const channels = ['general', 'design', ...Array.from({ length: 26 }, (_, n) => 'channel-' + n)];
  const agents = [
    ...Array.from({ length: 24 }, (_, n) => ({ id: 'agent-' + n, name: 'Sidebar Agent ' + n, role: 'agent', status: 'online' })),
    { id: 'archived-agent', name: 'Old Sidebar Agent', role: 'agent', archived: true },
  ];
  const api = channelApi(true, (req, headers) => {
    if (new URL(req.url).pathname !== '/api/bootstrap') return;
    return Response.json({
      channels: channels.map(id => ({ id, name: id, kind: 'channel', topic: '', unreadCount: 0, createdAt: 1 })),
      participants: agents, sessions: [], asks: [],
    }, { headers });
  });
  let browser: Awaited<ReturnType<typeof openBrowser>>;

  beforeAll(async () => {
    for (const id of channels) api.seed(id, 50);
    browser = await openBrowser(api.origin);
  }, 30000);
  afterAll(async () => {
    try { await browser?.close(); } finally { api.close(); }
  });

  it('keeps the last channel, new options, profile and archived agents reachable on a short desktop', async () => {
    const page = browser.page;
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 1024, height: 450, deviceScaleFactor: 1, mobile: false,
    });
    await page.send('Page.navigate', { url: browser.url + '#channel=general' });
    const read = () => page.eval<{
      scrollTop: number; max: number; headerY: number; actionY: number; avatarY: number;
      x: number; y: number; lastHit: boolean;
    } | null>(`(() => {
      const scroll = document.querySelector('#workspace-navigation [data-sidebar-scrollport]');
      const header = document.querySelector('header button[aria-haspopup="dialog"]');
      const action = document.querySelector('button[aria-label="New options"]');
      const avatar = document.querySelector('[data-profile-trigger]');
      const rows = scroll?.querySelectorAll('[data-channel-id] button.navigation-item');
      const last = rows?.[rows.length - 1];
      if (!last || !scroll || !header || !action || !avatar) return null;
      const view = scroll.getBoundingClientRect(), end = last.getBoundingClientRect();
      return {
        scrollTop: scroll.scrollTop, max: scroll.scrollHeight - scroll.clientHeight,
        headerY: header.getBoundingClientRect().top, actionY: action.getBoundingClientRect().top,
        avatarY: avatar.getBoundingClientRect().top, x: view.x + view.width / 2, y: view.y + view.height / 2,
        lastHit: last.contains(document.elementFromPoint(end.x + end.width / 2, end.y + end.height / 2)),
      };
    })()`);
    const initial = await until('an overflowing channel list', async () => {
      const r = await read(); return r && r.max > 150 && r;
    }, 30000);
    await page.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: initial.x, y: initial.y, deltaX: 0, deltaY: 5000 });
    const end = await until('last channel reachable at the end of the list', async () => {
      const r = await read(); return r && r.max - r.scrollTop < 2 && r.lastHit && r;
    });
    assert.equal(end.headerY, initial.headerY);
    assert.equal(end.actionY, initial.actionY);
    assert.equal(end.avatarY, initial.avatarY);
    await page.clickElement('[data-profile-trigger]');
    await until('account menu opens', () => page.eval("Boolean(document.querySelector('[data-profile-menu][data-open]'))"));
    await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });

    await page.clickElement('nav[aria-label="Apps dock"] button[aria-label="Agents"]');
    const archivedTab = 'main[aria-label="Agents"] [role="tab"][aria-controls="agents-archived"]';
    const activeTab = 'main[aria-label="Agents"] [role="tab"][aria-controls="agents-yours"]';
    await until('archived agents tab', () => page.eval(`Boolean(document.querySelector('${archivedTab}'))`));
    assert.equal(await page.eval(`document.querySelector('${archivedTab}').getAttribute('aria-selected')`), 'false');
    await page.clickElement(archivedTab);
    await until('archived agent appears', () => page.eval(`Boolean(document.querySelector('main [role="option"][data-agent="archived-agent"]'))`));
    await page.clickElement(activeTab);
    await until('archived list hides on active tab', () => page.eval(`document.querySelector('${archivedTab}').getAttribute('aria-selected') === 'false' &&
      !document.querySelector('main [role="option"][data-agent="archived-agent"]')`));
  }, 45000);

  it('opens the selected channel at the latest visible message after the mobile drawer closes', async () => {
    const page = browser.page;
    for (const [width, target] of [[320, 'design'], [390, 'general']] as const) {
      await page.send('Emulation.setDeviceMetricsOverride', { width, height: 844, deviceScaleFactor: 1, mobile: true });
      await page.send('Page.navigate', { url: browser.url + '#channel=' + (target === 'design' ? 'general' : 'design') });
      await page.clickElement('button[aria-label="Show navigation"]');
      await page.clickElement(`[data-channel-id="${target}"] button`);
      await until('latest message visible without a scroll gesture at width ' + width, () => page.eval(`(() => {
        const row = document.querySelector('[data-message-id="${target}-50"]');
        const scroller = document.querySelector('[data-message-scroller]');
        if (!row || !scroller || getComputedStyle(row).visibility !== 'visible') return false;
        const viewport = scroller.getBoundingClientRect(), rect = row.getBoundingClientRect();
        const dockWidth = document.querySelector('nav[aria-label="Apps dock"]').getBoundingClientRect().width;
        return viewport.width >= ${width} - dockWidth - 24 && rect.height > 0 &&
          rect.bottom <= viewport.bottom + 1 && rect.top >= viewport.top &&
          row.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
      })()`));
    }
  }, 45000);
});
