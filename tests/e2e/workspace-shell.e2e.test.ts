import assert from 'node:assert/strict';
import { afterAll, beforeAll, describe, it } from 'bun:test';
import type { CdpSession } from './browser-cdp';
import { channelApi, message, openBrowser, until } from './channel-history-fixture';

const primaryNav = 'nav[aria-label="Primary navigation"]';
const button = (label: string) => `button[aria-label="${label}"]`;
const channel = (id: string) => `[data-channel-id="${id}"]`;
const sidebar = '#workspace-navigation';
const activity = '[data-activity-nav]';
const workspace = `header button[aria-label^="Workspace switcher"]`;
const profile = `header [data-profile-trigger]`;
const search = 'header button[aria-haspopup="dialog"]';

async function visible(page: CdpSession, selector: string, expected = true, timeout = 10000) {
  await until((expected ? 'visible ' : 'hidden ') + selector, () => page.eval(`(() => {
    const element = document.querySelector(${JSON.stringify(selector)});
    if (!element) return ${!expected};
    const r = element.getBoundingClientRect();
    const x = r.x + r.width / 2, y = r.y + r.height / 2;
    return Boolean(r.width && r.height && element.contains(document.elementFromPoint(x, y))) === ${expected};
  })()`), timeout);
}

async function assertActiveTab(page: CdpSession, tab: string) {
  const selector = `${primaryNav} ${button(tab)}[aria-selected="true"]`;
  await until(tab + ' selected fill', () =>
    page.eval<boolean>(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return false;
      const fill = getComputedStyle(el).backgroundColor;
      return fill !== 'rgba(0, 0, 0, 0)' && !fill.endsWith('/ 0)');
    })()`),
  );
}

async function escape(page: CdpSession) {
  for (const type of ['keyDown', 'keyUp']) {
    await page.send('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  }
}

async function itemPoint(page: CdpSession, role: string, name: string) {
  return until(role + ' ' + name, () => page.eval<{ x: number; y: number } | null>(`(() => {
    const options = Array.from(document.querySelectorAll(${JSON.stringify(role === 'button' ? 'button' : '[role="' + role + '"]')}));
    const el = options.find(item => item.textContent.trim() === ${JSON.stringify(name)} && item.getClientRects().length);
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  })()`));
}

async function clickItem(page: CdpSession, role: string, name: string) {
  const point = await itemPoint(page, role, name);
  for (const type of ['mousePressed', 'mouseReleased']) {
    await page.send('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 });
  }
}

async function hoverButton(page: CdpSession, trigger: string) {
  const center = await until(trigger, () => page.eval<{ x: number; y: number } | null>(`(() => {
    const el = document.querySelector(${JSON.stringify(trigger)});
    if (!el) return null;
    el.scrollIntoView({ block: 'nearest' });
    const r = el.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  })()`));
  await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...center });
}

async function setSectionFilter(page: CdpSession, section: string, choice: 'Unreads' | 'All') {
  const trigger = button('More actions for ' + section);
  await hoverButton(page, `${sidebar} section[aria-label="${section}"] .navigation-section-heading`);
  await page.clickElement(trigger);
  const filter = await itemPoint(page, 'menuitem', 'Filter');
  await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...filter });
  await clickItem(page, 'menuitemradio', choice);
}

describe('Workspace shell', () => {
  const channelIds = ['general', 'quiet', 'unread', 'direct'];
  const dmRequests: Array<{ userId: string; targetId: string; targetRole: string }> = [];
  const workspaces: Array<{ id: string; name: string }> = [];
  const chats: Array<{ id: string; agentId: string; workspaceId: string; content: string }> = [];
  let badgeScenario: 'ordinary' | 'mention' | undefined;
  const api = channelApi(true, async (req, headers) => {
    const { pathname } = new URL(req.url);
    if (pathname === '/api/activity') {
      const includeRead = new URL(req.url).searchParams.get('includeRead') === 'true';
      // The recent window can be filled by read ordinary roots and one read
      // DM. Their older unread mention still exists in the Unread feed.
      if (badgeScenario === 'mention' && includeRead) {
        const direct = message('direct', 2);
        return Response.json({ totalUnread: 0, items: [{
          id: 'read-dm', kind: 'dm', channelId: 'direct', channelName: 'direct', channelKind: 'dm',
          messageId: direct.id, senderName: 'Shell agent',
          unreadCount: 0, excerpt: direct.content, createdAt: direct.createdAt, message: direct,
        }] }, { headers });
      }
      const kinds = badgeScenario === 'ordinary' ? [] : badgeScenario === 'mention' ? ['mention'] : ['mention', 'dm', 'dm'];
      const items = kinds.map((kind, index) => {
        const row = message(badgeScenario === 'mention' ? 'unread' : kind === 'dm' ? 'direct' : 'general', index + 1);
        return {
          id: 'activity-' + index, kind, channelId: row.channelId, channelName: row.channelId,
          channelKind: kind === 'dm' ? 'dm' : 'channel', messageId: row.id, senderName: 'Shell agent',
          unreadCount: index === 1 ? 0 : 1, excerpt: row.content, createdAt: row.createdAt, message: row,
        };
      });
      const unread = items.filter(item => item.unreadCount > 0);
      return Response.json({ items: includeRead ? items : unread, totalUnread: unread.length }, { headers });
    }
    if (pathname === '/api/dms' && req.method === 'POST') {
      dmRequests.push(await req.json());
      return Response.json({ channel: {
        id: 'own-notes', kind: 'dm', name: 'Notes to self', dmKey: 'u:u-owner|u:u-owner', unreadCount: 0, createdAt: 1,
      } }, { headers });
    }
    if (pathname !== '/api/bootstrap') return;
    return Response.json({
      channels: channelIds.map(id => ({
        id, name: id, topic: id, kind: id === 'direct' ? 'dm' : 'channel',
        unreadCount: id === 'unread' ? 2 : 0, createdAt: 1,
      })),
      participants: [
        { id: 'u-owner', role: 'human', name: 'Reader' },
        { id: 'agent', role: 'agent', name: 'Shell test agent', status: 'online' },
      ],
      sessions: [], asks: [],
    }, { headers });
  });
  let browser: Awaited<ReturnType<typeof openBrowser>>;
  beforeAll(async () => {
    for (const id of [...channelIds, 'own-notes']) api.seed(id, 2);
    browser = await openBrowser(api.origin);
  }, 30000);
  afterAll(async () => {
    try { await browser?.close(); } finally { api.close(); }
  });

  async function open(width = 1440, height = 900) {
    const { tab, close } = await browser.newTab();
    try {
      await tab.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 500 });
      await tab.send('Page.navigate', { url: browser.url + '#channel=general' });
      await visible(tab, '[data-message-id="general-2"]', true, 30000);
      return { tab, close };
    } catch (error) { await close(); throw error; }
  }

  it('matches the 1360×840 desktop shell geometry and the 390px phone drawer', async () => {
    // Sidebar preferences are scoped by workspace. Give this case a workspace
    // with no saved resize or collapse state, even when run after other tests.
    const originalOrg = api.orgId;
    api.identity(api.viewerId, 'shell-reference-geometry');
    let page: Awaited<ReturnType<typeof open>> | undefined;
    try {
      page = await open(1360, 840);
      const { tab } = page;
      const metrics = await tab.eval<{
        viewport: [number, number];
        toolbarHeight: number;
        topNavCenterX: number;
        sidebarWidth: number;
        searchWidth: number;
      }>(`(() => {
        const rect = selector => document.querySelector(selector).getBoundingClientRect();
        const nav = rect('${primaryNav}');
        const find = rect('${search}');
        return {
          viewport: [innerWidth, innerHeight],
          toolbarHeight: Math.round(rect('header:has(${primaryNav})').height),
          topNavCenterX: Math.round(nav.left + nav.width / 2),
          sidebarWidth: Math.round(rect('${sidebar}').width),
          searchWidth: Math.round(find.width),
        };
      })()`);
      assert.deepEqual(metrics.viewport, [1360, 840]);
      assert.ok(metrics.toolbarHeight >= 44 && metrics.toolbarHeight <= 52, `Unexpected toolbar height: ${metrics.toolbarHeight}`);
      assert.ok(Math.abs(metrics.topNavCenterX - 680) <= 4, `Expected top nav centered around 680px, got ${metrics.topNavCenterX}px`);
      assert.equal(metrics.sidebarWidth, 260);
      assert.ok(metrics.searchWidth >= 28 && metrics.searchWidth <= 40, `Expected compact search button, got ${metrics.searchWidth}px`);
      await tab.clickElement(button('Pinned messages'));
      await visible(tab, 'aside[aria-label="Pinned panel"]');
      const pinsLeft = await tab.eval<number>(`document.querySelector('[data-pane="pins"]').getBoundingClientRect().left`);
      assert.ok(pinsLeft > 700 && pinsLeft < 1100, `Expected the Pins divider on the right side, got ${pinsLeft}px`);
      await tab.clickElement(button('Close pinned messages'));

      await tab.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 840, deviceScaleFactor: 1, mobile: true });
      await tab.clickElement(button('Show navigation'));
      await visible(tab, channel('quiet'));
      assert.equal(await tab.eval(`document.querySelector('${sidebar}').getBoundingClientRect().width`), 280);
    } finally {
      api.identity(api.viewerId, originalOrg);
      await page?.close();
    }
  }, 45000);

  it('lays out the dock, Messages sidebar and conversation, and opens workspace and profile controls', async () => {
    const { tab, close } = await open();
    try {
      const layout = await tab.eval(`(() => {
        const rect = selector => document.querySelector(selector)?.getBoundingClientRect();
        const nav = rect('${primaryNav}'), list = rect('${sidebar}'), conversation = rect('[data-message-scroller]');
        const messages = rect('${primaryNav} ${button('Messages')}'), agents = rect('${primaryNav} ${button('Agents')}');
        const account = rect('${profile}');
        const find = rect('${search}'), bell = rect('header ${activity}');
        return {
          columns: Boolean(nav && list && conversation && nav.width > 0 && list.width > 0 &&
            list.right <= conversation.left + 1),
          order: Boolean(messages && agents && account && !document.querySelector('${workspace}') &&
            messages.right <= agents.left + 4 && bell && bell.right <= account.left + 4),
          activityInHeaderTopRight: Boolean(bell && find && bell.left > find.right && !document.querySelector('${sidebar} ${activity}')),
          emptySectionsHidden: !document.querySelector('${sidebar} [data-sidebar-section="solo"]') &&
            !document.querySelector('${sidebar} [data-sidebar-section="starred"]'),
        };
      })()`);
      assert.deepEqual(layout, { columns: true, order: true, activityInHeaderTopRight: true, emptySectionsHidden: true });
      await assertActiveTab(tab, 'Messages');
      await tab.clickElement(profile);
      await visible(tab, '[data-profile-menu]');
      await visible(tab, '[data-profile-menu] [data-workspace-switcher]');
      await escape(tab);
      await tab.clickElement(`header ${activity}`);
      await visible(tab, '[data-activity-panel]');
      assert.equal(await tab.eval(`document.querySelector('${sidebar} [data-channel-id] [aria-current="page"]')`), null);
      const alignment = await tab.eval<{ sectionChevronLeft: number; channelIconLeft: number; sectionTextLeft: number; channelTextLeft: number }>(`(() => {
        const sec = document.querySelector('${sidebar} [data-sidebar-section="channels"] .navigation-section-heading button');
        const ch = document.querySelector('${sidebar} ${channel('quiet')} button');
        return {
          sectionChevronLeft: Math.round(sec.querySelector('span').getBoundingClientRect().left),
          channelIconLeft: Math.round(ch.querySelector('svg').getBoundingClientRect().left),
          sectionTextLeft: Math.round(sec.querySelector('span:last-child').getBoundingClientRect().left),
          channelTextLeft: Math.round(ch.querySelector('.navigation-item-label').getBoundingClientRect().left),
        };
      })()`);
      assert.ok(Math.abs(alignment.sectionChevronLeft - alignment.channelIconLeft) <= 1, `Channel icon misaligned: ${JSON.stringify(alignment)}`);
      assert.ok(Math.abs(alignment.sectionTextLeft - alignment.channelTextLeft) <= 1, `Channel text misaligned: ${JSON.stringify(alignment)}`);
      await tab.clickElement(`${primaryNav} ${button('Agents')}`);
      await assertActiveTab(tab, 'Agents');
      assert.equal(await tab.eval<boolean>(`Boolean(document.querySelector('header nav[aria-label="Workspace controls"] button'))`), false);
      await visible(tab, channel('quiet'), false);
      await until('agent directory lists the fixture agent', () => tab.eval("document.body.innerText.includes('Shell test agent')"));
      await tab.clickElement(`${primaryNav} ${button('Messages')}`);
      await visible(tab, `${sidebar} ${channel('quiet')}`);
      await clickItem(tab, 'button', 'Notes to self');
      await visible(tab, '[data-message-id="own-notes-2"]');
      assert.equal(dmRequests.at(-1)?.targetId, api.viewerId);
      assert.equal(dmRequests.at(-1)?.targetRole, 'human');
      assert.equal(await tab.eval(`Array.from(document.querySelectorAll('${sidebar} button')).filter(
        el => el.textContent.trim() === 'Notes to self').length`), 1);
    } finally { await close(); }
  }, 45000);

  it('collapses the sidebar while keeping search available and retraces channel history in both directions', async () => {
    const { tab, close } = await open();
    try {
      await tab.clickElement(channel('quiet') + ' button');
      await visible(tab, '[data-message-id="quiet-2"]');
      await tab.eval('history.back()');
      await visible(tab, '[data-message-id="general-2"]');
      await tab.eval('history.forward()');
      await visible(tab, '[data-message-id="quiet-2"]');
      await tab.clickElement(button('Hide sidebar'));
      await visible(tab, channel('quiet'), false);
      await tab.clickElement(search);
      await visible(tab, '[data-search-peek]');
      await escape(tab);
      await tab.clickElement(button('Show sidebar'));
      await visible(tab, channel('quiet'));
    } finally { await close(); }
  }, 45000);

  it('shows only direct messages and toggles unread activity without losing the selected type', async () => {
    const { tab, close } = await open();
    try {
      await tab.clickElement(activity);
      await visible(tab, '[data-activity-item="mention"]');
      const dmTab = '[data-activity-panel] [role="tab"][data-tab-value="dm"]';
      const unread = '[data-activity-panel] [role="switch"][aria-label="Unread"]';
      const rows = () => tab.eval<string[]>(`Array.from(document.querySelectorAll('[data-activity-message-id]'),
        row => row.getAttribute('data-activity-message-id'))`);
      await tab.clickElement(dmTab);
      assert.deepEqual(await rows(), ['direct-2', 'direct-3']);
      await tab.clickElement(unread);
      await until('only the unread DM remains', async () => (await rows()).join(',') === 'direct-3');
      assert.ok(await tab.eval(`document.querySelector('${dmTab}').getAttribute('aria-selected') === 'true'`));
      await tab.clickElement(unread);
      await until('read DM returns', async () => (await rows()).join(',') === 'direct-2,direct-3');
    } finally { await close(); }
  }, 45000);

  it('counts unread Activity in the Messages sidebar independently of ordinary channel unreads', async () => {
    badgeScenario = 'ordinary';
    let page: Awaited<ReturnType<typeof open>> | undefined;
    try {
      page = await open();
      const { tab } = page;
      const badge = `${activity} [role="img"]`;
      await visible(tab, `${channel('unread')} [aria-label="2 unread messages"]`);
      await tab.clickElement(activity);
      await until('empty Activity feed loaded', () => tab.eval("document.body.innerText.includes('No recent activity in this view')"));
      assert.equal(await tab.eval(`document.querySelector('${badge}')?.textContent ?? null`), null);

      await tab.clickElement(channel('general') + ' button');
      await visible(tab, '[data-message-id="general-2"]');
      badgeScenario = 'mention';
      api.push('message.updated', message('unread', 1, '@Reader please review'));
      await visible(tab, `${activity} [aria-label="1 unread items"]`);
      await tab.clickElement(activity);
      await visible(tab, '[data-activity-message-id="direct-2"]');
      assert.equal(await tab.eval(`document.querySelector('${badge}').textContent`), '1');
      await tab.clickElement('[data-activity-panel] [role="switch"][aria-label="Unread"]');
      await visible(tab, '[data-activity-message-id="unread-1"]');
      assert.equal(await tab.eval(`document.querySelector('${badge}').textContent`), '1');
    } finally {
      await page?.close();
      badgeScenario = undefined;
    }
  }, 45000);

  it('filters unread channels independently from direct messages and restores all rows', async () => {
    const { tab, close } = await open();
    try {
      await visible(tab, channel('direct'));
      await setSectionFilter(tab, 'Channels', 'Unreads');
      await visible(tab, channel('quiet'), false);
      await visible(tab, channel('unread'));
      await visible(tab, channel('general'));
      await visible(tab, channel('direct'));
      await setSectionFilter(tab, 'Channels', 'All');
      await visible(tab, channel('quiet'));
    } finally { await close(); }
  }, 45000);

  it('returns from the conversation to navigation on a phone, selects a channel, and dismisses with Escape', async () => {
    const { tab, close } = await open(390);
    try {
      await tab.clickElement(button('Show navigation'));
      await visible(tab, channel('quiet'));
      await tab.clickElement(channel('quiet') + ' button');
      await visible(tab, '[data-message-id="quiet-2"]');
      await visible(tab, channel('quiet'), false);
      await tab.clickElement(button('Show navigation'));
      await visible(tab, channel('general'));
      await escape(tab);
      await visible(tab, '[data-message-id="quiet-2"]');
      await visible(tab, channel('general'), false);
    } finally { await close(); }
  }, 45000);
});
