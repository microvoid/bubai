import assert from 'node:assert/strict';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, it } from 'bun:test';
import {
  assertNoSeriousAxeViolations,
  auditLandmarksAndHeadings,
  captureScreenshot,
  runAxeAudit,
  setColorMode,
} from './a11y-audit';
import type { CdpSession } from './browser-cdp';
import { channelApi, message, openBrowser, until } from './channel-history-fixture';

const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'];
const PRIMARY_NAV = 'nav[aria-label="Primary navigation"]';
const TAB_BTN = (app: 'messages' | 'agents' | 'workshop') =>
  `${PRIMARY_NAV} button[data-app="${app}"]`;
const ACTIVITY_BTN = 'header [data-activity-nav]';

function makePlugin(id: string, name: string, tagline: string, kind: 'remote_bot' | 'im_bridge' = 'remote_bot') {
  return {
    schemaVersion: '1',
    id,
    name,
    version: '1.2.0',
    kind,
    tagline,
    category: kind === 'im_bridge' ? 'Messaging' : 'Automation',
  };
}

function makeInstallation(id: string, pluginId: string, name: string) {
  return {
    id,
    pluginId,
    kind: 'remote_bot',
    name,
    enabled: true,
    config: {},
    secretStatus: {},
    endpointUrl: 'https://worker.example.test',
    createdAt: 1,
    updatedAt: 1,
  };
}

async function hoverElement(page: CdpSession, selector: string) {
  const point = await until(`hover target ${selector}`, () =>
    page.eval<{ x: number; y: number } | null>(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height) return null;
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    })()`),
  );
  await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
}

async function installBlankFrameMonitor(page: CdpSession) {
  await page.eval<void>(`(() => {
    window.__tabFlashAudit = {
      blankFrames: [],
      samples: 0,
      running: true,
      check(source) {
        if (!this.running) return;
        this.samples += 1;
        const layout = document.querySelector('[data-messages-keep-alive]')?.parentElement;
        if (!layout) {
          this.blankFrames.push({ source, reason: 'missing-layout' });
          return;
        }
        const candidates = [
          document.querySelector('[data-messages-keep-alive="active"]'),
          document.querySelector('[data-active-page-layer="agents"] [data-agents-page]'),
          document.querySelector('[data-active-page-layer="workshop"] [data-workshop-page]'),
          document.querySelector('[data-active-page-layer="activity"] [data-activity-panel]'),
        ].filter(Boolean);
        const hasVisibleSurface = candidates.some((el) => {
          const cs = getComputedStyle(el);
          const r = el.getBoundingClientRect();
          return cs.visibility !== 'hidden' && cs.display !== 'none' && r.width > 100 && r.height > 100;
        });
        if (!hasVisibleSurface) {
          this.blankFrames.push({
            source,
            path: location.pathname,
            messagesState: document.querySelector('[data-messages-keep-alive]')?.getAttribute('data-messages-keep-alive'),
            activeLayer: document.querySelector('[data-active-page-layer]')?.getAttribute('data-active-page-layer') ?? null,
          });
        }
      },
    };
    const root = document.querySelector('[data-messages-keep-alive]')?.parentElement;
    if (root) {
      window.__tabFlashObserver = new MutationObserver(() => window.__tabFlashAudit.check('mutation'));
      window.__tabFlashObserver.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-messages-keep-alive', 'data-active-page-layer', 'class'] });
    }
    const tick = () => {
      if (!window.__tabFlashAudit?.running) return;
      window.__tabFlashAudit.check('raf');
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  })()`);
}

async function stopBlankFrameMonitor(page: CdpSession) {
  return page.eval<{ samples: number; blankFrames: Array<Record<string, unknown>> }>(`(() => {
    if (window.__tabFlashAudit) window.__tabFlashAudit.running = false;
    window.__tabFlashObserver?.disconnect();
    return {
      samples: window.__tabFlashAudit?.samples ?? 0,
      blankFrames: window.__tabFlashAudit?.blankFrames ?? [],
    };
  })()`);
}

describe('Tab switch zero-flash, keep-alive isolation, and Workshop SWR cache', () => {
  const orgs = [
    { id: 'org-alpha', name: 'Alpha Org', slug: 'alpha' },
    { id: 'org-beta', name: 'Beta Org', slug: 'beta' },
  ];
  let activeOrgId = 'org-alpha';
  let workshopFailStatus: number | null = null;
  let workshopCatalogGate: ReturnType<typeof Promise.withResolvers<void>> | null = null;
  const workshopRequests: Array<{ orgId: string; path: string; status: number }> = [];

  const workshopDataByOrg: Record<
    string,
    {
      plugins: ReturnType<typeof makePlugin>[];
      installations: ReturnType<typeof makeInstallation>[];
    }
  > = {
    'org-alpha': {
      plugins: [
        makePlugin('alpha.worker', 'Alpha Worker Bot', 'Automates Alpha org releases'),
        makePlugin('alpha.bridge', 'Alpha Feishu Bridge', 'Connects Alpha org chats', 'im_bridge'),
      ],
      installations: [
        makeInstallation('inst-alpha-1', 'alpha.worker', 'Alpha Release Runner'),
      ],
    },
    'org-beta': {
      plugins: [
        makePlugin('beta.worker', 'Beta Support Bot', 'Handles Beta org escalations'),
      ],
      installations: [
        makeInstallation('inst-beta-1', 'beta.worker', 'Beta Triage Bot'),
      ],
    },
  };

  const api = channelApi(true, async (req, headers) => {
    const { pathname } = new URL(req.url);
    if (pathname === '/api/auth/get-session') {
      return Response.json(
        {
          user: { id: 'u-owner', name: 'Reader', email: 'reader@example.test' },
          session: { activeOrganizationId: activeOrgId },
        },
        { headers },
      );
    }
    if (pathname === '/api/auth/organization/list') {
      return Response.json(orgs, { headers });
    }
    if (pathname === '/api/auth/organization/set-active' && req.method === 'POST') {
      const body = (await req.json().catch(() => ({}))) as { organizationId?: string };
      if (body.organizationId && orgs.some((o) => o.id === body.organizationId)) {
        activeOrgId = body.organizationId;
        api.identity('u-owner', activeOrgId);
      }
      const active = orgs.find((o) => o.id === activeOrgId) ?? orgs[0];
      return Response.json(active, { headers });
    }
    if (pathname === '/api/workshop/catalog') {
      if (workshopCatalogGate) {
        await workshopCatalogGate.promise;
      }
      if (workshopFailStatus) {
        workshopRequests.push({ orgId: activeOrgId, path: pathname, status: workshopFailStatus });
        return Response.json(
          { error: 'Simulated Workshop outage' },
          { headers, status: workshopFailStatus },
        );
      }
      workshopRequests.push({ orgId: activeOrgId, path: pathname, status: 200 });
      return Response.json(
        { plugins: workshopDataByOrg[activeOrgId]?.plugins ?? [] },
        { headers },
      );
    }
    if (pathname === '/api/workshop/installations') {
      if (workshopFailStatus) {
        workshopRequests.push({ orgId: activeOrgId, path: pathname, status: workshopFailStatus });
        return Response.json(
          { error: 'Simulated Workshop outage' },
          { headers, status: workshopFailStatus },
        );
      }
      workshopRequests.push({ orgId: activeOrgId, path: pathname, status: 200 });
      return Response.json(
        { installations: workshopDataByOrg[activeOrgId]?.installations ?? [] },
        { headers },
      );
    }
    if (pathname === '/api/bootstrap') {
      return Response.json(
        {
          channels: [
            { id: 'general', name: 'general', kind: 'channel', topic: 'Main channel', unreadCount: 0, createdAt: 1 },
            { id: 'quiet', name: 'quiet', kind: 'channel', topic: 'Quiet channel', unreadCount: 0, createdAt: 2 },
          ],
          participants: [
            { id: 'u-owner', name: 'Reader', role: 'human' },
            { id: 'agent', name: 'Relay Agent', role: 'agent', status: 'online', description: 'Ready to help' },
          ],
          sessions: [],
          asks: [],
        },
        { headers },
      );
    }
    return undefined;
  });

  let browser!: Awaited<ReturnType<typeof openBrowser>>;

  beforeAll(async () => {
    api.identity('u-owner', activeOrgId);
    api.seed('general', 60);
    api.seed('quiet', 30);
    api.activity.push({
      id: 'act-mention-1',
      kind: 'mention',
      channelId: 'quiet',
      channelName: 'quiet',
      channelKind: 'channel',
      messageId: 'quiet-30',
      senderName: 'Relay Agent',
      unreadCount: 1,
      excerpt: 'Pinged you in #quiet',
      createdAt: Date.now() - 5000,
      message: message('quiet', 30, 'Pinged you in #quiet'),
    });
    browser = await openBrowser(api.origin, { locale: 'en' });
  }, 30000);

  afterAll(async () => {
    try {
      await browser?.close();
    } finally {
      api.close();
    }
  });

  async function openWorkspaceTab(orgId = 'org-alpha') {
    activeOrgId = orgId;
    api.identity('u-owner', orgId);
    workshopFailStatus = null;
    workshopCatalogGate = null;
    const { tab, close } = await browser.newTab();
    try {
      await tab.send('Emulation.setDeviceMetricsOverride', {
        width: 1360,
        height: 840,
        deviceScaleFactor: 1,
        mobile: false,
      });
      await tab.send('Page.navigate', { url: `${browser.url}channel/general` });
      await until(
        'general timeline loaded',
        () => tab.eval<boolean>(`Boolean(document.querySelector('[data-message-id="general-60"]'))`),
        20000,
      );
      await tab.eval<void>(`(() => {
        window.localStorage.setItem('bubai:workshop', '1');
        window.dispatchEvent(new StorageEvent('storage', { key: 'bubai:workshop', newValue: '1' }));
      })()`);
      await until(
        'Workshop tab visible',
        () => tab.eval<boolean>(`Boolean(document.querySelector(${JSON.stringify(TAB_BTN('workshop'))}))`),
      );
      return { tab, close };
    } catch (err) {
      await close();
      throw err;
    }
  }

  it('switches across Messages, Agents, Workshop, and Activity with zero blank frames, preserves scrollTop & draft, isolates background read receipts, and renders Impeccable cold skeleton', async () => {
    const { tab, close } = await openWorkspaceTab('org-alpha');
    const screenshotDir = process.env.TAB_SWITCH_SCREENSHOT_DIR;
    try {
      // Scroll #general up into history using a real wheel gesture & enter unsent draft text
      const scrollerCenter = await until('scroller box ready', () =>
        tab.eval<{ x: number; y: number } | null>(`(() => {
          const el = document.querySelector('[data-message-scroller]');
          if (!el || el.scrollHeight <= el.clientHeight + 200) return null;
          const r = el.getBoundingClientRect();
          return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
        })()`),
      );
      for (let i = 0; i < 4; i += 1) {
        await tab.send('Input.dispatchMouseEvent', {
          type: 'mouseWheel',
          ...scrollerCenter,
          deltaX: 0,
          deltaY: -360,
        });
        await Bun.sleep(40);
      }
      const scrollBefore = await until('scrolled away from bottom', () =>
        tab.eval<number>(`(() => {
          const scroller = document.querySelector('[data-message-scroller]');
          return scroller && scroller.hasAttribute('data-jump-visible') && scroller.scrollTop > 0
            ? scroller.scrollTop
            : 0;
        })()`),
      );
      assert.ok(scrollBefore > 0, `Expected scrolled up position > 0, got ${scrollBefore}`);

      await tab.clickElement('.spike-editor');
      await tab.send('Input.insertText', { text: 'Draft survives tab switches' });
      await until('draft visible in composer', () =>
        tab.eval<boolean>(`(document.querySelector('.spike-editor')?.textContent || '').includes('Draft survives tab switches')`),
      );
      // Let VisibleReadQueue's 100ms debounce flush any receipts from the pre-switch scroll
      await Bun.sleep(250);

      // Hold the exact scroller DOM node reference so we prove keep-alive never unmounts it
      await tab.eval<void>(`(() => { window.__keptScroller = document.querySelector('[data-message-scroller]'); })()`);
      await installBlankFrameMonitor(tab);

      // Gate Workshop cold load so we can inspect the cold skeleton before cards arrive
      workshopCatalogGate = Promise.withResolvers<void>();

      // Record read receipts before leaving Messages
      const readsBeforeLeave = api.reads.filter((r) => r.channel === 'general').length;

      // 1. Switch Messages -> Agents
      await tab.clickElement(TAB_BTN('agents'));
      await until('Agents page rendered', () =>
        tab.eval<boolean>(`Boolean(document.querySelector('[data-agents-page] button[data-agent="agent"]'))`),
      );

      // Verify keep-alive contract while on Agents
      const keepAliveOnAgents = await tab.eval<{
        sameScroller: boolean;
        display: string;
        visibility: string;
        ariaHidden: string | null;
        inert: boolean;
        hasMainId: boolean;
        mainIdCount: number;
        sidebarHiddenAttr: string | null;
      }>(`(() => {
        const main = document.querySelector('[data-messages-keep-alive]');
        const scroller = document.querySelector('[data-message-scroller]');
        const sidebar = document.getElementById('workspace-navigation');
        return {
          sameScroller: scroller === window.__keptScroller,
          display: main ? getComputedStyle(main).display : '',
          visibility: main ? getComputedStyle(main).visibility : '',
          ariaHidden: main?.getAttribute('aria-hidden') ?? null,
          inert: Boolean(main?.hasAttribute('inert')),
          hasMainId: main?.id === 'main-content',
          mainIdCount: document.querySelectorAll('#main-content').length,
          sidebarHiddenAttr: sidebar?.getAttribute('data-keep-alive-hidden') ?? null,
        };
      })()`);
      assert.equal(keepAliveOnAgents.sameScroller, true, 'Messages scroller must stay mounted on Agents tab');
      assert.notEqual(keepAliveOnAgents.display, 'none', 'Messages timeline must NEVER use display:none');
      assert.equal(keepAliveOnAgents.visibility, 'hidden');
      assert.equal(keepAliveOnAgents.ariaHidden, 'true');
      assert.equal(keepAliveOnAgents.inert, true);
      assert.equal(keepAliveOnAgents.hasMainId, false, 'Hidden Messages <main> must not hold id="main-content"');
      assert.equal(keepAliveOnAgents.mainIdCount, 1, 'Exactly one #main-content in document');
      assert.equal(keepAliveOnAgents.sidebarHiddenAttr, 'true');

      // Counter-example 2: push a live unread message into #general while on Agents -> must NOT send read receipt
      const pushedWhileOnAgents = {
        ...message('general', 61, 'Live message while viewing Agents'),
        createdAt: Date.now(),
      };
      api.data.get('general')?.push(pushedWhileOnAgents);
      api.push('message.created', pushedWhileOnAgents);
      await Bun.sleep(350);
      assert.equal(
        api.reads.filter((r) => r.channel === 'general').length,
        readsBeforeLeave,
        'Background keep-alive Messages tab must NOT send read receipts while on Agents',
      );

      // 2. Switch Agents -> Workshop (cold start -> skeleton, NO "Loading Workshop…", NO "Discover 0")
      await tab.clickElement(TAB_BTN('workshop'));
      await until('Workshop cold skeleton visible', () =>
        tab.eval<boolean>(`Boolean(document.querySelector('[data-workshop-page] [data-workshop-skeleton="true"]'))`),
      );
      const coldSkeletonAudit = await tab.eval<{
        skeletonCards: number;
        hasLegacyEmptyLoading: boolean;
        tabTexts: string[];
        ariaBusy: string | null;
        mainIdCount: number;
      }>(`(() => {
        const page = document.querySelector('[data-workshop-page]');
        const tabs = Array.from(page?.querySelectorAll('[role="tab"]') || []).map(el => (el.textContent || '').replace(/\\s+/g, ' ').trim());
        const region = page?.querySelector('.buzz-loading-region');
        return {
          skeletonCards: page?.querySelectorAll('[data-workshop-skeleton="true"] > div > div:last-child > div').length ?? 0,
          hasLegacyEmptyLoading: (page?.textContent || '').includes('Loading Workshop'),
          tabTexts: tabs,
          ariaBusy: region?.getAttribute('aria-busy') ?? null,
          mainIdCount: document.querySelectorAll('#main-content').length,
        };
      })()`);
      assert.equal(coldSkeletonAudit.skeletonCards, 4, 'Cold Workshop skeleton should render 4 grid-matched cards');
      assert.equal(coldSkeletonAudit.hasLegacyEmptyLoading, false, 'Must not show legacy EmptyState("Loading Workshop…")');
      assert.deepEqual(coldSkeletonAudit.tabTexts, ['Discover', 'Installed'], 'Cold tabs must not flash Discover 0 | Installed 0');
      assert.equal(coldSkeletonAudit.ariaBusy, 'true', 'LoadingRegion must expose aria-busy="true" while cold loading');
      assert.equal(coldSkeletonAudit.mainIdCount, 1);

      if (screenshotDir) {
        await setColorMode(tab, 'light');
        await captureScreenshot(tab, join(screenshotDir, 'workshop-skeleton-light.png'));
        await setColorMode(tab, 'dark');
        await captureScreenshot(tab, join(screenshotDir, 'workshop-skeleton-dark.png'));
      }

      // Release cold Workshop catalog -> real cards render
      workshopCatalogGate.resolve();
      workshopCatalogGate = null;
      await until('Workshop Alpha plugins rendered', () =>
        tab.eval<boolean>(`Boolean(document.querySelector('[data-workshop-plugin="alpha.worker"]'))`),
      );
      if (screenshotDir) {
        await setColorMode(tab, 'light');
        await captureScreenshot(tab, join(screenshotDir, 'workshop-loaded-light.png'));
        await setColorMode(tab, 'dark');
        await captureScreenshot(tab, join(screenshotDir, 'workshop-loaded-dark.png'));
      }

      // Counter-example 2 (continued): push live message while on Workshop -> still ZERO read receipts
      const pushedWhileOnWorkshop = {
        ...message('general', 62, 'Live message while viewing Workshop'),
        createdAt: Date.now() + 1000,
      };
      api.data.get('general')?.push(pushedWhileOnWorkshop);
      api.push('message.created', pushedWhileOnWorkshop);
      await Bun.sleep(350);
      assert.equal(
        api.reads.filter((r) => r.channel === 'general').length,
        readsBeforeLeave,
        'Background keep-alive Messages tab must NOT send read receipts while on Workshop',
      );

      // 3. Switch Workshop -> Activity
      await tab.clickElement(ACTIVITY_BTN);
      await until('Activity panel rendered', () =>
        tab.eval<boolean>(`Boolean(document.querySelector('[data-activity-panel] [data-activity-message-id="quiet-30"]'))`),
      );
      assert.equal(
        await tab.eval<number>(`document.querySelectorAll('#main-content').length`),
        1,
        'Exactly one #main-content while on Activity',
      );

      // 4. Switch Activity -> Messages (instant keep-alive reveal!)
      await tab.clickElement(TAB_BTN('messages'));
      await until('Messages active again', () =>
        tab.eval<boolean>(`Boolean(document.querySelector('[data-messages-keep-alive="active"]#main-content'))`),
      );

      const restored = await tab.eval<{
        sameScroller: boolean;
        scrollTop: number;
        draftText: string;
        mainIdCount: number;
      }>(`(() => {
        const scroller = document.querySelector('[data-message-scroller]');
        return {
          sameScroller: scroller === window.__keptScroller,
          scrollTop: scroller?.scrollTop ?? -1,
          draftText: document.querySelector('.spike-editor')?.textContent || '',
          mainIdCount: document.querySelectorAll('#main-content').length,
        };
      })()`);
      assert.equal(restored.sameScroller, true, 'Returning to Messages must reuse the exact mounted timeline');
      assert.ok(
        Math.abs(restored.scrollTop - scrollBefore) <= 2,
        `Expected preserved scrollTop ~${scrollBefore}, got ${restored.scrollTop}`,
      );
      assert.ok(
        restored.draftText.includes('Draft survives tab switches'),
        `Expected composer draft preserved, got ${JSON.stringify(restored.draftText)}`,
      );
      assert.equal(restored.mainIdCount, 1);

      // Switch between channels (#general -> #quiet -> #general) and ensure zero blank frames
      await tab.clickElement('[data-channel-id="quiet"] button');
      await until('quiet messages visible', () =>
        tab.eval<boolean>(`Boolean(document.querySelector('[data-message-id="quiet-30"]'))`),
      );
      await Bun.sleep(250);

      // Counter-example 2 (strict bottom-pinned case): while pinned at the bottom of #quiet,
      // switch to Agents and push a new live message into #quiet that sits inside the scroller
      // viewport. Background keep-alive MUST NOT acknowledge it until returning to Messages.
      const quietReadsBeforeAgents = api.reads.filter((r) => r.channel === 'quiet').length;
      await tab.clickElement(TAB_BTN('agents'));
      await until('Agents visible for bottom-pinned read check', () =>
        tab.eval<boolean>(`Boolean(document.querySelector('[data-agents-page] button[data-agent="agent"]'))`),
      );
      const quietArrival = {
        ...message('quiet', 31, 'Unread message arriving while pinned at bottom in background'),
        createdAt: Date.now() + 2000,
      };
      api.data.get('quiet')?.push(quietArrival);
      api.push('message.created', quietArrival);
      await Bun.sleep(400);
      assert.equal(
        api.reads.filter((r) => r.channel === 'quiet').length,
        quietReadsBeforeAgents,
        'Bottom-pinned background channel MUST NOT mark new arrival read while on Agents',
      );

      // Return to Messages -> now quiet-31 becomes visible and SHOULD be marked read
      await tab.clickElement(TAB_BTN('messages'));
      await until('quiet-31 acknowledged after returning to Messages', () =>
        api.reads.some((r) => r.channel === 'quiet' && r.ids.includes('quiet-31')),
      );

      await tab.clickElement('[data-channel-id="general"] button');
      await until('general timeline visible again', () =>
        tab.eval<boolean>(`Boolean(document.querySelector('[data-message-scroller] > ol'))`),
      );

      const flashAudit = await stopBlankFrameMonitor(tab);
      assert.ok(flashAudit.samples > 10, `Expected continuous frame monitoring, got ${flashAudit.samples} samples`);
      assert.deepEqual(
        flashAudit.blankFrames,
        [],
        `Detected blank frames during tab switches: ${JSON.stringify(flashAudit.blankFrames)}`,
      );
    } finally {
      workshopCatalogGate?.resolve();
      workshopCatalogGate = null;
      await close();
    }
  }, 60000);

  it('prefetches Workshop on hover for 0ms warm render and preserves cached cards when background refresh returns 500 (counter-example 3)', async () => {
    const { tab, close } = await openWorkspaceTab('org-alpha');
    try {
      const beforeHoverRequests = workshopRequests.length;

      // Hover the Workshop tab button to trigger chunk + snapshot prefetch
      await hoverElement(tab, TAB_BTN('workshop'));
      await until('Workshop snapshot prefetched on hover', () =>
        workshopRequests.slice(beforeHoverRequests).some((r) => r.path === '/api/workshop/catalog' && r.status === 200),
      );
      await Bun.sleep(100);

      // Watch for any skeleton flash BEFORE clicking Workshop
      await tab.eval<void>(`(() => {
        window.__sawWorkshopSkeleton = false;
        window.__workshopSkeletonObserver = new MutationObserver(() => {
          if (document.querySelector('[data-workshop-skeleton="true"]')) {
            window.__sawWorkshopSkeleton = true;
          }
        });
        window.__workshopSkeletonObserver.observe(document.body, { childList: true, subtree: true });
      })()`);

      await tab.clickElement(TAB_BTN('workshop'));
      await until('Warm Workshop cards visible immediately', () =>
        tab.eval<boolean>(`Boolean(document.querySelector('[data-workshop-plugin="alpha.worker"]'))`),
      );
      const sawSkeletonWarm = await tab.eval<boolean>(`(() => {
        window.__workshopSkeletonObserver?.disconnect();
        return Boolean(window.__sawWorkshopSkeleton);
      })()`);
      assert.equal(sawSkeletonWarm, false, 'Warm Workshop cache hit must render with 0 skeleton frames');

      // Switch back to Messages, then inject HTTP 500 for background refresh
      await tab.clickElement(TAB_BTN('messages'));
      await until('Back on Messages', () =>
        tab.eval<boolean>(`Boolean(document.querySelector('[data-messages-keep-alive="active"]'))`),
      );

      workshopFailStatus = 500;
      const before500Count = workshopRequests.length;

      await tab.clickElement(TAB_BTN('workshop'));
      await until('Cached Workshop cards still shown immediately', () =>
        tab.eval<boolean>(`Boolean(document.querySelector('[data-workshop-plugin="alpha.worker"]'))`),
      );
      await until('Background refresh attempted and received 500', () =>
        workshopRequests.slice(before500Count).some((r) => r.status === 500),
      );
      await Bun.sleep(250);

      // Verify cached cards are STILL visible (not cleared to blank/error)
      const degradedState = await tab.eval<{ hasAlphaCard: boolean; hasErrorAlert: boolean; hasSkeleton: boolean }>(`(() => ({
        hasAlphaCard: Boolean(document.querySelector('[data-workshop-plugin="alpha.worker"]')),
        hasErrorAlert: Boolean(document.querySelector('[data-workshop-page] [role="alert"]')),
        hasSkeleton: Boolean(document.querySelector('[data-workshop-skeleton="true"]')),
      }))()`);
      assert.equal(degradedState.hasAlphaCard, true, 'Background 500 failure must retain cached Workshop cards');
      assert.equal(degradedState.hasErrorAlert, false, 'Background 500 failure must not wipe or alarm over cached cards');
      assert.equal(degradedState.hasSkeleton, false);
    } finally {
      workshopFailStatus = null;
      await close();
    }
  }, 60000);

  it('isolates Workshop cache across organizations so Org A data never leaks into Org B (counter-example 1)', async () => {
    const { tab, close } = await openWorkspaceTab('org-alpha');
    try {
      // Load Workshop in Org Alpha (populates org-alpha cache)
      await tab.clickElement(TAB_BTN('workshop'));
      await until('Org Alpha Workshop cards loaded', () =>
        tab.eval<boolean>(`Boolean(document.querySelector('[data-workshop-plugin="alpha.worker"]'))`),
      );

      // Return to Messages first so Alpha Workshop is unmounted before switching orgs
      await tab.clickElement(TAB_BTN('messages'));
      await until('Back on Messages before org switch', () =>
        tab.eval<boolean>(`Boolean(document.querySelector('[data-messages-keep-alive="active"]'))`),
      );

      // Hold Org Beta's catalog request so we can observe frame 1 of Org Beta Workshop
      workshopCatalogGate = Promise.withResolvers<void>();

      // Switch organization via Profile menu workspace submenu
      await tab.clickElement('header [data-profile-trigger]');
      await until('Profile menu workspace switcher open', () =>
        tab.eval<boolean>(`Boolean(document.querySelector('[data-profile-menu] [data-workspace-switcher]'))`),
      );
      await hoverElement(tab, '[data-profile-menu] [data-workspace-switcher]');
      await until('Beta Org option visible in workspace submenu', () =>
        tab.eval<boolean>(`Boolean(document.querySelector('[data-profile-org-id="org-beta"]'))`),
      );
      await tab.clickElement('[data-profile-org-id="org-beta"]');
      await until('Active org switched to org-beta', () => activeOrgId === 'org-beta');
      await until('Org Beta workspace ready', () =>
        tab.eval<boolean>(`Boolean(document.querySelector(${JSON.stringify(TAB_BTN('workshop'))}))`),
      );

      // Record if Org Alpha plugin EVER appears on any frame when entering Org Beta Workshop
      await tab.eval<void>(`(() => {
        window.__orgBetaSawAlphaLeak = false;
        window.__orgLeakObserver = new MutationObserver(() => {
          if (document.querySelector('[data-workshop-plugin="alpha.worker"]')) {
            window.__orgBetaSawAlphaLeak = true;
          }
        });
        window.__orgLeakObserver.observe(document.body, { childList: true, subtree: true });
      })()`);

      await tab.clickElement(TAB_BTN('workshop'));

      // Wait until Beta Org Workshop renders cold skeleton (must NOT show Alpha card!)
      await until('Beta Org Workshop renders cold skeleton while loading', () =>
        tab.eval<boolean>(`Boolean(document.querySelector('[data-workshop-page] [data-workshop-skeleton="true"]'))`),
        15000,
      );
      const leakedWhileLoading = await tab.eval<boolean>(`Boolean(window.__orgBetaSawAlphaLeak || document.querySelector('[data-workshop-plugin="alpha.worker"]'))`);
      assert.equal(leakedWhileLoading, false, 'Org Alpha Workshop cache MUST NOT leak into Org Beta');

      // Release Org Beta catalog -> Beta Worker renders cleanly
      workshopCatalogGate.resolve();
      workshopCatalogGate = null;
      await until('Org Beta Workshop plugin rendered', () =>
        tab.eval<boolean>(`Boolean(document.querySelector('[data-workshop-plugin="beta.worker"]'))`),
      );
      const finalLeakState = await tab.eval<{ hasAlpha: boolean; hasBeta: boolean; sawLeak: boolean }>(`(() => {
        window.__orgLeakObserver?.disconnect();
        return {
          hasAlpha: Boolean(document.querySelector('[data-workshop-plugin="alpha.worker"]')),
          hasBeta: Boolean(document.querySelector('[data-workshop-plugin="beta.worker"]')),
          sawLeak: Boolean(window.__orgBetaSawAlphaLeak),
        };
      })()`);
      assert.equal(finalLeakState.hasAlpha, false);
      assert.equal(finalLeakState.hasBeta, true);
      assert.equal(finalLeakState.sawLeak, false);
    } finally {
      workshopCatalogGate?.resolve();
      workshopCatalogGate = null;
      activeOrgId = 'org-alpha';
      api.identity('u-owner', 'org-alpha');
      await close();
    }
  }, 60000);

  it('passes WCAG 2.1 AA with exactly one active <main> and #main-content across Messages, Agents, Workshop, and Activity (counter-example 3)', async () => {
    const { tab, close } = await openWorkspaceTab('org-alpha');
    try {
      const views: Array<{ name: string; trigger?: string; readySelector: string }> = [
        { name: 'Messages', readySelector: '[data-messages-keep-alive="active"]#main-content' },
        { name: 'Agents', trigger: TAB_BTN('agents'), readySelector: '[data-agents-page]#main-content' },
        { name: 'Workshop', trigger: TAB_BTN('workshop'), readySelector: '[data-workshop-page]#main-content [data-workshop-plugin="alpha.worker"]' },
        { name: 'Activity', trigger: ACTIVITY_BTN, readySelector: '[data-active-page-layer="activity"]#main-content [data-activity-panel]' },
      ];

      for (const view of views) {
        if (view.trigger) {
          await tab.clickElement(view.trigger);
        }
        await until(`${view.name} view ready`, () =>
          tab.eval<boolean>(`Boolean(document.querySelector(${JSON.stringify(view.readySelector)}))`),
        );

        const mainIdCount = await tab.eval<number>(`document.querySelectorAll('#main-content').length`);
        assert.equal(mainIdCount, 1, `${view.name}: expected exactly 1 #main-content, found ${mainIdCount}`);

        const landmarks = await auditLandmarksAndHeadings(tab);
        assert.equal(landmarks.mainCount, 1, `${view.name}: expected exactly 1 visible <main> landmark`);

        for (const mode of ['dark', 'light'] as const) {
          await setColorMode(tab, mode);
          const axeRes = await runAxeAudit(tab, { tags: WCAG_TAGS });
          assertNoSeriousAxeViolations(axeRes, `Keep-Alive ${view.name} [${mode}]`);
        }
      }
    } finally {
      await close();
    }
  }, 90000);
});
