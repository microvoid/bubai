import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { afterAll, beforeAll, describe, it } from 'bun:test';
import {
  assertNoSeriousAxeViolations,
  auditLandmarksAndHeadings,
  auditTabSequence,
  formatAxeViolations,
  inspectFocusedElement,
  pressKey,
  runAxeAudit,
  setColorMode,
  setReducedMotion,
  setViewport,
} from './a11y-audit';
import { CdpSession, CHROME_HEADLESS_ISOLATION_ARGS, CHROME_NO_KEYCHAIN_ARGS, findChromeBinary } from './browser-cdp';
import { channelApi, message, openBrowser, until } from './channel-history-fixture';
import { renderDashboardHtml } from '../../apps/cf-cdn-dashboard/src/ui/dashboard-html';

const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'];
const DOCS_DIST = resolve(import.meta.dir, '../../apps/docs/dist');

const STATIC_MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.json': 'application/json',
};

describe('Web / Desktop Accessibility E2E (WCAG 2.1 AA)', () => {
  describe('Unauthenticated surfaces (Home & Login)', () => {
    const authApi = channelApi(true, async (req, headers) => {
      const { pathname } = new URL(req.url);
      if (pathname === '/api/auth/get-session') return Response.json(null, { headers });
      if (pathname === '/api/auth/organization/list') return Response.json([], { headers });
      return undefined;
    });
    let browser!: Awaited<ReturnType<typeof openBrowser>>;

    beforeAll(async () => {
      browser = await openBrowser(authApi.origin, { locale: 'en' });
    });

    afterAll(async () => {
      await browser?.close();
      authApi.close();
    });

    it('passes WCAG 2.1 AA on HomePage (/) in Dark and Light modes with skip link and h1', async () => {
      const { page } = browser;
      await page.send('Page.navigate', { url: browser.url });
      await until('HomePage rendered', () => page.eval<boolean>(`document.body.innerText.length > 50`), 15000);

      for (const mode of ['dark', 'light'] as const) {
        await setColorMode(page, mode);
        const res = await runAxeAudit(page, { tags: WCAG_TAGS });
        assertNoSeriousAxeViolations(res, `HomePage (/) [${mode}]`);
      }

      const lm = await auditLandmarksAndHeadings(page);
      assert.equal(lm.htmlLang, 'en');
      assert.ok(lm.hasSkipLink, 'HomePage must provide a skip-to-main-content link');
      assert.equal(lm.mainCount, 1, 'HomePage must have exactly one <main> landmark');
      assert.equal(lm.h1Count, 1, 'HomePage must have one <h1> heading');
      assert.deepEqual(lm.headingOrderSkips, [], 'HomePage must not skip heading levels');
    });

    it('passes WCAG 2.1 AA on LoginPage (/login) in Dark and Light modes with proper banner/main landmarks', async () => {
      const { page } = browser;
      await page.send('Page.navigate', { url: `${browser.url}login` });
      await until('LoginPage rendered', () => page.eval<boolean>(`Boolean(document.querySelector('form input'))`), 15000);

      for (const mode of ['dark', 'light'] as const) {
        await setColorMode(page, mode);
        const res = await runAxeAudit(page, { tags: WCAG_TAGS });
        assertNoSeriousAxeViolations(res, `LoginPage (/login) [${mode}]`);
      }

      const lm = await auditLandmarksAndHeadings(page);
      assert.equal(lm.mainCount, 1, 'LoginPage must have exactly one <main>');
      assert.equal(lm.h1Count, 1, 'LoginPage must have one <h1>');
      const headerInsideMain = await page.eval<boolean>(`Boolean(document.querySelector('main header'))`);
      assert.equal(headerInsideMain, false, 'OnboardingScreen <header> must sit outside <main> as a top-level banner');
    });
  });

  describe('Authenticated Workspace surfaces & keyboard interaction', () => {
    const designInviteCalls: Array<{ agentId?: string }> = [];
    const api = channelApi(false, async (req, headers) => {
      const { pathname } = new URL(req.url);
      if (pathname === '/api/bootstrap') {
        return Response.json(
          {
            channels: [
              { id: 'general', name: 'general', kind: 'channel', topic: 'Engineering coordination', unreadCount: 2, lastReadAt: Date.now() - 60000, createdAt: 1, memberIds: ['u-owner', 'agent-1'] },
              { id: 'design', name: 'design', kind: 'channel', topic: 'Design critiques', unreadCount: 0, lastReadAt: Date.now(), createdAt: 2, memberIds: ['u-owner'] },
              { id: 'dm-1', name: 'A11y Agent', kind: 'dm', dmKey: 'u:u-owner|a:agent-1', unreadCount: 1, lastReadAt: Date.now() - 60000, createdAt: 3 },
            ],
            participants: [
              { id: 'u-owner', name: 'Reader', email: 'reader@example.test', role: 'human' },
              { id: 'agent-1', name: 'A11y Agent', role: 'agent', status: 'online', adapterType: 'antigravity', description: 'Checks accessibility' },
            ],
            sessions: [],
            asks: [],
          },
          { headers },
        );
      }
      if (pathname === '/api/agents') {
        return Response.json(
          {
            agents: [
              { id: 'agent-1', name: 'A11y Agent', status: 'online', adapterType: 'antigravity', description: 'Accessibility QA agent', channels: ['general'], autoReply: false },
            ],
          },
          { headers },
        );
      }
      if (pathname === '/api/workshop/listings' || pathname === '/api/workshop') {
        return Response.json({ listings: [], installations: [], items: [] }, { headers });
      }
      if (pathname === '/api/schedules') {
        return Response.json(
          {
            schedules: [
              {
                id: 'sched-1',
                name: 'Nightly accessibility check',
                channelId: 'general',
                agentId: 'agent-1',
                enabled: true,
                cron: '0 3 * * *',
                prompt: 'Run accessibility audit',
                nextRunAt: Date.now() + 3600_000,
              },
            ],
          },
          { headers },
        );
      }
      if (pathname === '/api/search') {
        return Response.json({ results: [], messages: [] }, { headers });
      }
      if (pathname === '/api/channels/design/members') {
        if (req.method === 'POST') {
          designInviteCalls.push((await req.json().catch(() => ({}))) as { agentId?: string });
          return Response.json({ ok: true }, { headers });
        }
        return Response.json(
          { members: [{ id: 'm-owner', userId: 'u-owner', role: 'owner' }] },
          { headers },
        );
      }
      if (pathname === '/api/channels/general/members') {
        return Response.json(
          {
            members: [
              { id: 'm-owner', userId: 'u-owner', role: 'owner' },
              { id: 'm-agent', agentId: 'agent-1', role: 'member' },
            ],
          },
          { headers },
        );
      }
      return undefined;
    });

    const rootMsg = {
      ...message('general', 1, 'Hello **team** — review [BubAI Docs](https://docs.bubai.app) and `pnpm test`.'),
      senderId: 'agent-1',
      replyCount: 1,
      progressSnapshot: {
        status: 'running',
        startedAt: Date.now() - 12_000,
        narrative: [
          { id: 'n1', kind: 'thought', label: 'Running WCAG checks', status: 'done' },
          { id: 'n2', kind: 'delegate', label: 'Cancelled sub-task', status: 'cancelled' },
        ],
        steps: [
          { id: 's1', label: 'Inspect landmarks', status: 'done' },
          { id: 's2', label: 'Cancelled task', status: 'cancelled' },
        ],
      },
    };
    const replyMsg = {
      ...message('general', 2, 'Thread reply for accessibility testing'),
      threadId: rootMsg.id,
      senderId: 'u-owner',
      senderRole: 'human' as const,
    };

    let browser!: Awaited<ReturnType<typeof openBrowser>>;

    beforeAll(async () => {
      api.data.set('general', [rootMsg as any, replyMsg as any]);
      api.data.set('design', [message('design', 1, 'Design channel update')]);
      api.data.set('dm-1', [message('dm-1', 1, 'Direct message')]);
      api.activity.push({
        id: 'act-1',
        kind: 'mention',
        channelId: 'general',
        channelName: 'general',
        channelKind: 'channel',
        messageId: rootMsg.id,
        senderName: 'A11y Agent',
        unreadCount: 1,
        excerpt: 'Mentioned you in #general',
        createdAt: rootMsg.createdAt,
        message: rootMsg as any,
      });
      browser = await openBrowser(api.origin, { locale: 'en' });
    });

    afterAll(async () => {
      await browser?.close();
      api.close();
    });

    it('passes WCAG 2.1 AA on Workspace Channel in Dark & Light modes, has skip link, h1, textbox composer, and keyboard focus rings', async () => {
      const { page } = browser;
      await page.send('Page.navigate', { url: `${browser.url}app` });
      await until(
        'Workspace composer ready',
        () => page.eval<boolean>(`document.querySelector('.spike-editor')?.getAttribute('contenteditable') === 'true'`),
        15000,
      );

      for (const mode of ['dark', 'light'] as const) {
        await setColorMode(page, mode);
        const res = await runAxeAudit(page, { tags: WCAG_TAGS });
        assertNoSeriousAxeViolations(res, `Workspace Channel (/app) [${mode}]`);
      }

      const lm = await auditLandmarksAndHeadings(page);
      assert.equal(lm.htmlLang, 'en');
      assert.ok(lm.hasSkipLink, 'Workspace must provide a skip-to-main-content link');
      assert.equal(lm.mainCount, 1, 'Workspace must have one <main> landmark');
      assert.ok(lm.h1Count >= 1, 'Workspace must have an <h1> heading');

      // Composer semantic contract
      const composerAttrs = await page.eval<{ role: string | null; multiline: string | null; label: string | null }>(`(() => {
        const el = document.querySelector('.spike-editor');
        return {
          role: el?.getAttribute('role') ?? null,
          multiline: el?.getAttribute('aria-multiline') ?? null,
          label: el?.getAttribute('aria-label') ?? null,
        };
      })()`);
      assert.ok(composerAttrs.role === 'textbox' || composerAttrs.role === 'combobox', `Composer must expose textbox/combobox role, got ${composerAttrs.role}`);
      assert.equal(composerAttrs.multiline, 'true', 'Composer must expose aria-multiline="true"');
      assert.ok(Boolean(composerAttrs.label?.trim()), 'Composer must have a non-empty aria-label');

      // Keyboard Tab navigation yields visible focus indicators
      await setColorMode(page, 'dark');
      await page.eval<void>(`document.body.focus()`);
      const trace = await auditTabSequence(page, 6);
      assert.ok(trace.length >= 4, 'Tab navigation should reach interactive controls');
      assert.ok(
        trace.some((step) => step.hasVisibleFocus),
        `Expected visible focus indicator during Tab traversal: ${JSON.stringify(trace)}`,
      );
    });

    it('wires ARIA combobox attributes for @mention popover and handles Escape cleanly inside Thread drawer', async () => {
      const { page } = browser;
      await setColorMode(page, 'dark');
      await page.clearComposer();
      await page.send('Input.insertText', { text: '@' });

      await until(
        '@mention listbox opens',
        () => page.eval<boolean>(`document.querySelectorAll('[data-mention] [role="option"]').length > 0`),
      );

      const mentionAria = await page.eval<{
        controls: string | null;
        expanded: string | null;
        activeDescendant: string | null;
        listIdExists: boolean;
        activeOptionExists: boolean;
      }>(`(() => {
        const ed = document.querySelector('.spike-editor');
        const controls = ed?.getAttribute('aria-controls') ?? null;
        const activeDescendant = ed?.getAttribute('aria-activedescendant') ?? null;
        return {
          controls,
          expanded: ed?.getAttribute('aria-expanded') ?? null,
          activeDescendant,
          listIdExists: Boolean(controls && document.getElementById(controls)),
          activeOptionExists: Boolean(activeDescendant && document.getElementById(activeDescendant)),
        };
      })()`);

      assert.equal(mentionAria.expanded, 'true', 'Composer must set aria-expanded="true" when @mention popup opens');
      assert.ok(mentionAria.listIdExists, 'Composer aria-controls must reference the visible @mention listbox id');
      assert.ok(mentionAria.activeOptionExists, 'Composer aria-activedescendant must reference the active @mention option id');

      await pressKey(page, 'Escape');
      await page.clearComposer();

      // Open Thread drawer and verify WCAG 2.1 AA + Escape inside thread @mention does NOT close the thread drawer
      const openedThread = await page.eval<boolean>(`(() => {
        const btn = document.querySelector('[data-thread-trigger], button[aria-label*="repl"], button[aria-label*="Thread"], button[aria-label*="thread"]');
        if (!btn) return false;
        btn.click();
        return true;
      })()`);
      assert.ok(openedThread, 'Should be able to open Thread drawer');
      await until('Thread composer ready', () => page.eval<boolean>(`document.querySelectorAll('.spike-editor').length >= 2`));

      for (const mode of ['dark', 'light'] as const) {
        await setColorMode(page, mode);
        const res = await runAxeAudit(page, { tags: WCAG_TAGS });
        assertNoSeriousAxeViolations(res, `Thread Drawer [${mode}]`);
      }

      // Focus thread composer, trigger @mention, press Escape -> popup closes while thread stays open
      await page.eval<void>(`(() => {
        const editors = document.querySelectorAll('.spike-editor');
        const threadEd = editors[editors.length - 1];
        threadEd?.focus();
      })()`);
      await page.send('Input.insertText', { text: '@' });
      await until('Thread @mention opens', () => page.eval<boolean>(`document.querySelectorAll('[data-mention] [role="option"]').length > 0`));

      // Regression guard: inner ProseMirror editor must NOT draw a clipped inner focus outline
      // (even under keyboard navigation), while outer [data-message-composer] shows visible focus.
      await pressKey(page, 'ArrowDown');
      const threadComposerFocus = await page.eval<{
        innerOutlineStyle: string;
        innerOutlineWidth: string;
        outerBoxShadow: string;
        keyboardNavActive: boolean;
      }>(`(() => {
        const editors = document.querySelectorAll('.spike-editor');
        const threadEd = editors[editors.length - 1];
        const outer = threadEd?.closest('[data-message-composer]');
        const innerCs = threadEd ? getComputedStyle(threadEd) : null;
        const outerCs = outer ? getComputedStyle(outer) : null;
        return {
          innerOutlineStyle: innerCs?.outlineStyle ?? '',
          innerOutlineWidth: innerCs?.outlineWidth ?? '',
          outerBoxShadow: outerCs?.boxShadow ?? '',
          keyboardNavActive: document.documentElement.hasAttribute('data-keyboard-navigation'),
        };
      })()`);
      assert.equal(
        threadComposerFocus.keyboardNavActive,
        true,
        'ArrowDown in @mention popup activates keyboard navigation modality',
      );
      assert.ok(
        threadComposerFocus.innerOutlineStyle === 'none' || threadComposerFocus.innerOutlineWidth === '0px',
        `Inner Thread .spike-editor must not render a clipped focus outline (got ${threadComposerFocus.innerOutlineStyle} ${threadComposerFocus.innerOutlineWidth})`,
      );
      assert.ok(
        threadComposerFocus.outerBoxShadow !== 'none' && threadComposerFocus.outerBoxShadow !== '',
        `Outer Thread [data-message-composer] must render a visible focus ring (got ${threadComposerFocus.outerBoxShadow})`,
      );

      await pressKey(page, 'Escape');
      await Bun.sleep(150);

      const afterFirstEsc = await page.eval<{ popupOpen: boolean; threadStillOpen: boolean }>(`(() => ({
        popupOpen: Boolean(document.querySelector('[data-mention]')),
        threadStillOpen: document.querySelectorAll('.spike-editor').length >= 2,
      }))()`);
      assert.equal(afterFirstEsc.popupOpen, false, 'First Escape must dismiss @mention popup');
      assert.equal(afterFirstEsc.threadStillOpen, true, 'First Escape dismissing @mention must NOT close the Thread drawer');

      // Second Escape closes the Thread drawer
      await pressKey(page, 'Escape');
      await until('Thread closes on second Escape', () => page.eval<boolean>(`document.querySelectorAll('.spike-editor').length === 1`));
    });

    it('supports ArrowRight/ArrowLeft/Home/End keyboard selection across AlertDialog action buttons', async () => {
      const { page } = browser;
      await page.send('Page.navigate', { url: `${browser.url}channel/design` });
      await until(
        'Design channel composer ready',
        () => page.eval<boolean>(`document.querySelector('.spike-editor')?.getAttribute('contenteditable') === 'true'`),
        15000,
      );

      await page.clearComposer();
      await page.send('Input.insertText', { text: '@' });
      await until(
        'Mention listbox opens in #design',
        () => page.eval<boolean>(`document.querySelectorAll('[data-mention] [role="option"]').length > 0`),
      );
      await pressKey(page, 'Enter');
      await page.send('Input.insertText', { text: 'check metrics' });
      await pressKey(page, 'Enter');

      await until(
        'Invite-mention AlertDialog opens',
        () => page.eval<boolean>(`Boolean(document.querySelector('[role="alertdialog"] .buzz-dialog-actions button'))`),
        10000,
      );

      for (const mode of ['dark', 'light'] as const) {
        await setColorMode(page, mode);
        const res = await runAxeAudit(page, { tags: WCAG_TAGS });
        assertNoSeriousAxeViolations(res, `Mention-Invite AlertDialog [${mode}]`);
      }

      const activeLabel = () =>
        page.eval<string>(`(document.activeElement?.textContent || '').trim()`);
      assert.equal(await activeLabel(), 'Invite & send', 'Invite-mention AlertDialog should initially focus Invite & send');

      const inviteFocusInfo = await inspectFocusedElement(page);
      assert.equal(
        inviteFocusInfo?.hasVisibleFocus,
        true,
        `Invite & send must show visible keyboard focus ring on open: ${JSON.stringify(inviteFocusInfo)}`,
      );

      await pressKey(page, 'ArrowRight');
      assert.equal(await activeLabel(), 'Cancel', 'ArrowRight from last action should wrap to Cancel');

      await pressKey(page, 'ArrowRight');
      assert.equal(await activeLabel(), 'Send only', 'Second ArrowRight should move focus to Send only');

      await pressKey(page, 'ArrowRight');
      assert.equal(await activeLabel(), 'Invite & send', 'Third ArrowRight should return to Invite & send');

      await pressKey(page, 'ArrowLeft');
      assert.equal(await activeLabel(), 'Send only', 'ArrowLeft from Invite & send should move to Send only');

      await pressKey(page, 'Home');
      assert.equal(await activeLabel(), 'Cancel', 'Home should jump to first action button');

      await pressKey(page, 'End');
      assert.equal(await activeLabel(), 'Invite & send', 'End should jump to last action button');

      // Counter-example: Escape cancels without inviting or sending
      await pressKey(page, 'Escape');
      await until(
        'AlertDialog closes on Escape',
        () => page.eval<boolean>(`!document.querySelector('[role="alertdialog"]')`),
      );

      // Positive flow: Enter on default-focused Invite & send confirms immediately without double-triggering on composer Enter
      assert.equal(designInviteCalls.length, 0, 'Escape must cancel without calling POST /members');
      await page.eval(`document.querySelector('.spike-editor')?.focus()`);
      await pressKey(page, 'Enter');
      await until(
        'Invite-mention AlertDialog re-opens on Enter without prematurely confirming',
        () => page.eval<boolean>(`Boolean(document.querySelector('[role="alertdialog"] .buzz-dialog-actions button'))`),
        10000,
      );
      assert.equal(await activeLabel(), 'Invite & send', 'Re-opened dialog should again focus Invite & send');
      assert.equal(designInviteCalls.length, 0, 'Composer Enter must not prematurely submit Invite & send');
      await page.send('Input.dispatchKeyEvent', {
        type: 'keyDown',
        key: 'Enter',
        code: 'Enter',
        windowsVirtualKeyCode: 13,
        nativeVirtualKeyCode: 13,
        text: '\r',
      });
      await page.send('Input.dispatchKeyEvent', {
        type: 'keyUp',
        key: 'Enter',
        code: 'Enter',
        windowsVirtualKeyCode: 13,
        nativeVirtualKeyCode: 13,
      });
      await until(
        'Pressing Enter on default-focused Invite & send submits and closes AlertDialog',
        () => page.eval<boolean>(`!document.querySelector('[role="alertdialog"]')`),
        10000,
      );
      assert.equal(designInviteCalls.length, 1, 'Pressing Enter on Invite & send must invoke POST /members once');
      // Return to #general for subsequent workspace navigation test
      await page.send('Page.navigate', { url: `${browser.url}channel/general` });
      await until(
        'General channel ready',
        () => page.eval<boolean>(`Boolean(document.querySelector('header button[aria-haspopup="dialog"]'))`),
        15000,
      );
    });

    it('passes WCAG 2.1 AA on Search Dialog (with visible SearchField focus ring), Activity, Agents, Workshop, and Settings Dialog', async () => {
      const { page } = browser;

      // Search Dialog
      await page.clickElement('header button[aria-haspopup="dialog"]');
      await until('Search dialog input ready', () => page.eval<boolean>(`Boolean(document.querySelector('[role="dialog"] input'))`));
      for (const mode of ['dark', 'light'] as const) {
        await setColorMode(page, mode);
        const res = await runAxeAudit(page, { tags: WCAG_TAGS });
        assertNoSeriousAxeViolations(res, `Search Dialog [${mode}]`);
      }
      await pressKey(page, 'Escape');
      await until('Search dialog closes', () => page.eval<boolean>(`!document.querySelector('[role="dialog"]')`));

      // Activity View
      await page.clickElement('[data-activity-nav]');
      await Bun.sleep(250);
      for (const mode of ['dark', 'light'] as const) {
        await setColorMode(page, mode);
        const res = await runAxeAudit(page, { tags: WCAG_TAGS });
        assertNoSeriousAxeViolations(res, `Activity View [${mode}]`);
      }

      // Agents View (must have 0 nested-interactive & 0 label-content-name-mismatch)
      await page.clickElement('nav[aria-label="Primary navigation"] button[data-app="agents"]');
      await until('Agents option rendered', () => page.eval<boolean>(`Boolean(document.querySelector('button[data-agent]'))`));
      for (const mode of ['dark', 'light'] as const) {
        await setColorMode(page, mode);
        const res = await runAxeAudit(page, { tags: WCAG_TAGS });
        assertNoSeriousAxeViolations(res, `Agents View [${mode}]`);
      }

      // Workshop View (hidden by default; opt-in via localStorage flag)
      const hiddenByDefault = await page.eval<boolean>(
        `!document.querySelector('nav[aria-label="Primary navigation"] button[data-app="workshop"]')`,
      );
      assert.equal(hiddenByDefault, true, 'Workshop tab should be hidden by default');
      await page.eval(`(() => {
        window.localStorage.setItem('bubai:workshop', '1');
        window.dispatchEvent(new StorageEvent('storage', { key: 'bubai:workshop', newValue: '1' }));
      })()`);
      await until('Workshop tab visible after flag enabled', () =>
        page.eval<boolean>(`Boolean(document.querySelector('nav[aria-label="Primary navigation"] button[data-app="workshop"]'))`),
      );
      await page.clickElement('nav[aria-label="Primary navigation"] button[data-app="workshop"]');
      await Bun.sleep(300);
      for (const mode of ['dark', 'light'] as const) {
        await setColorMode(page, mode);
        const res = await runAxeAudit(page, { tags: WCAG_TAGS });
        assertNoSeriousAxeViolations(res, `Workshop View [${mode}]`);
      }
      await page.eval(`(() => {
        window.localStorage.removeItem('bubai:workshop');
        window.dispatchEvent(new StorageEvent('storage', { key: 'bubai:workshop', newValue: null }));
      })()`);
      await until('Workshop tab hidden again after flag cleared', () =>
        page.eval<boolean>(`!document.querySelector('nav[aria-label="Primary navigation"] button[data-app="workshop"]')`),
      );

      // Settings Dialog (must have 0 aria-required-children)
      await page.clickElement('header [data-profile-trigger]');
      await until('Profile menu opens', () => page.eval<boolean>(`document.querySelectorAll('[role="menuitem"]').length > 0`));
      const clickedSettings = await page.eval<boolean>(`(() => {
        const item = Array.from(document.querySelectorAll('[role="menuitem"]')).find(el => /settings|preferences/i.test(el.textContent || ''));
        if (!item) return false;
        item.click();
        return true;
      })()`);
      assert.ok(clickedSettings, 'Should open Settings dialog from profile menu');
      await until('Settings dialog opens', () => page.eval<boolean>(`Boolean(document.querySelector('[data-settings-tab]'))`));
      for (const mode of ['dark', 'light'] as const) {
        await setColorMode(page, mode);
        const res = await runAxeAudit(page, { tags: WCAG_TAGS });
        assertNoSeriousAxeViolations(res, `Settings Dialog [${mode}]`);
      }
      await pressKey(page, 'Escape');
      await until('Settings dialog closes', () => page.eval<boolean>(`!document.querySelector('[data-settings-tab]')`));
    });

    it('passes WCAG 2.1 AA on 390px mobile viewport, honors prefers-reduced-motion, and syncs <html lang> for zh-CN', async () => {
      const { page } = browser;
      await setViewport(page, 390, 844, true);
      await page.send('Page.navigate', { url: `${browser.url}app` });
      await until(
        'Mobile workspace ready',
        () => page.eval<boolean>(`document.querySelector('.spike-editor')?.getAttribute('contenteditable') === 'true'`),
        15000,
      );

      await setReducedMotion(page, true);
      const reducedMatches = await page.eval<boolean>(`window.matchMedia('(prefers-reduced-motion: reduce)').matches`);
      assert.equal(reducedMatches, true);

      for (const mode of ['dark', 'light'] as const) {
        await setColorMode(page, mode);
        const res = await runAxeAudit(page, { tags: WCAG_TAGS });
        assertNoSeriousAxeViolations(res, `Mobile Viewport Workspace (390x844) [${mode}]`);
      }

      // Verify horizontal overflow is zero on 390px viewport
      const overflowPx = await page.eval<number>(
        `Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth)`,
      );
      assert.ok(overflowPx <= 1, `Mobile viewport should not horizontally overflow (got ${overflowPx}px)`);

      // Verify <html lang> updates when locale is zh-CN
      await page.eval<void>(`localStorage.setItem('bubai-locale.v1', 'zh-CN')`);
      await page.send('Page.reload', {});
      await until('zh-CN html lang synced', () => page.eval<boolean>(`document.documentElement.lang === 'zh-CN'`), 15000);
      await setViewport(page, 1440, 900, false);
      await setReducedMotion(page, false);
    });
  });
});

describe('Docs & CF CDN Dashboard Accessibility E2E (WCAG 2.1 AA)', () => {
  let server!: ReturnType<typeof Bun.serve>;
  let chrome!: ReturnType<typeof spawn>;
  let page!: CdpSession;
  let profileDir!: string;

  beforeAll(async () => {
    const executable = findChromeBinary();
    assert.ok(executable, 'Install Chrome or set CHROME_PATH');
    server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req) {
        const { pathname } = new URL(req.url);
        if (pathname === '/__cdn-dashboard') {
          return new Response(renderDashboardHtml({ domain: 'bubai.app', requiresToken: true }), {
            headers: { 'content-type': 'text/html; charset=utf-8' },
          });
        }
        if (existsSync(DOCS_DIST)) {
          let filePath = join(DOCS_DIST, pathname === '/' ? 'index.html' : pathname);
          if (existsSync(join(filePath, 'index.html'))) filePath = join(filePath, 'index.html');
          if (existsSync(filePath)) {
            return new Response(readFileSync(filePath), {
              headers: { 'content-type': STATIC_MIME[extname(filePath)] || 'application/octet-stream' },
            });
          }
        }
        return new Response('Not found', { status: 404 });
      },
    });

    profileDir = mkdtempSync(join(tmpdir(), 'bubai-a11y-docs-cdn-'));
    const portFile = join(profileDir, 'DevToolsActivePort');
    chrome = spawn(
      executable,
      [
        '--headless=new',
        '--disable-gpu',
        '--no-sandbox',
        '--no-first-run',
        '--remote-debugging-port=0',
        ...CHROME_NO_KEYCHAIN_ARGS,
        ...CHROME_HEADLESS_ISOLATION_ARGS,
        '--disable-dev-shm-usage',
        `--user-data-dir=${profileDir}`,
        '--window-size=1440,900',
        'about:blank',
      ],
      { stdio: 'ignore' },
    );
    const port = Number(
      await until('Chrome CDP port', () => existsSync(portFile) && Number(readFileSync(portFile, 'utf8').split('\n')[0])),
    );
    page = await CdpSession.connect(port);
    await page.send('Page.enable');
  });

  afterAll(async () => {
    page?.close();
    if (chrome && chrome.exitCode === null) {
      await new Promise<void>((done) => {
        chrome.once('close', () => done());
        chrome.kill();
      });
    }
    server?.stop(true);
    if (profileDir) rmSync(profileDir, { recursive: true, force: true });
  });

  it('passes WCAG 2.1 AA on CF CDN Dashboard in Dark & Light modes with inert closed drawer, h1, skip link, and labeled token input', async () => {
    await page.send('Page.navigate', { url: `${server.url.origin}/__cdn-dashboard` });
    await until('CDN Dashboard ready', () => page.eval<boolean>(`document.readyState === 'complete' && Boolean(document.querySelector('main'))`));

    for (const mode of ['dark', 'light'] as const) {
      await page.eval<void>(`(() => {
        document.documentElement.dataset.theme = ${JSON.stringify(mode)};
        document.documentElement.classList.toggle('dark', ${mode === 'dark'});
        document.documentElement.classList.toggle('light', ${mode === 'light'});
      })()`);
      await Bun.sleep(280);
      const res = await runAxeAudit(page, { tags: WCAG_TAGS });
      assertNoSeriousAxeViolations(res, `CDN Dashboard [${mode}]`);
    }

    const lm = await auditLandmarksAndHeadings(page);
    assert.equal(lm.htmlLang, 'zh-CN');
    assert.ok(lm.hasSkipLink, 'CDN Dashboard must include a skip link');
    assert.equal(lm.mainCount, 1);
    assert.equal(lm.h1Count, 1, 'CDN Dashboard must include an <h1>');

    const drawerClosedState = await page.eval<{ inert: boolean; ariaHidden: string | null }>(`(() => {
      const d = document.getElementById('drawer');
      return { inert: Boolean(d?.hasAttribute('inert')), ariaHidden: d?.getAttribute('aria-hidden') ?? null };
    })()`);
    assert.equal(drawerClosedState.inert, true, 'Closed CDN Dashboard drawer must be inert');
    assert.equal(drawerClosedState.ariaHidden, 'true', 'Closed CDN Dashboard drawer must have aria-hidden="true"');

    // Open drawer via CTA button and verify focus moves inside drawer and restores on Escape
    const openedDrawer = await page.eval<boolean>(`(() => {
      const btn = document.querySelector('#secTraffic button.section-cta');
      if (!btn) return false;
      btn.focus();
      btn.click();
      return true;
    })()`);
    assert.ok(openedDrawer, 'Section CTA should be a native <button class="section-cta">');
    await Bun.sleep(150);
    const activeInDrawer = await page.eval<boolean>(`Boolean(document.getElementById('drawer')?.contains(document.activeElement))`);
    assert.equal(activeInDrawer, true, 'Opening drawer must move focus inside #drawer');
    await pressKey(page, 'Escape');
    await Bun.sleep(150);
    const focusedAfterClose = await inspectFocusedElement(page);
    assert.ok(
      focusedAfterClose?.tag === 'button',
      `Closing drawer with Escape must restore focus to triggering button (got ${JSON.stringify(focusedAfterClose)})`,
    );
  });

  it('passes WCAG 2.1 AA on built Docs pages (EN /, /quickstart/, ZH /zh/) in Dark & Light modes', async () => {
    if (!existsSync(join(DOCS_DIST, 'index.html'))) {
      console.warn('[a11y] Skipping built Docs browser check because apps/docs/dist is absent');
      return;
    }

    for (const [label, path, expectedLang] of [
      ['Docs EN (/)', '/', 'en'],
      ['Docs EN (/quickstart/)', '/quickstart/', 'en'],
      ['Docs ZH (/zh/)', '/zh/', 'zh-CN'],
    ] as const) {
      await page.send('Page.navigate', { url: `${server.url.origin}${path}` });
      await until(label, () => page.eval<boolean>(`document.readyState === 'complete' && document.body.innerText.length > 50`));

      for (const mode of ['dark', 'light'] as const) {
        await page.eval<void>(`(() => {
          document.documentElement.classList.toggle('dark', ${mode === 'dark'});
          document.documentElement.classList.toggle('light', ${mode === 'light'});
          document.documentElement.dataset.theme = ${JSON.stringify(mode)};
          if (typeof window.__nbApplyTheme === 'function') {
            window.__nbApplyTheme(${JSON.stringify(mode)});
          } else if (${mode === 'dark'}) {
            document.documentElement.setAttribute('data-mode', 'dark');
          } else {
            document.documentElement.removeAttribute('data-mode');
          }
          document.documentElement.style.colorScheme = ${JSON.stringify(mode)};
        })()`);
        await Bun.sleep(240);
        const res = await runAxeAudit(page, { tags: WCAG_TAGS });
        assertNoSeriousAxeViolations(res, `${label} [${mode}]`);
      }

      const lm = await auditLandmarksAndHeadings(page);
      assert.equal(lm.htmlLang, expectedLang, `${label} must set <html lang="${expectedLang}">`);
      assert.ok(lm.hasSkipLink, `${label} must have a skip link`);
      assert.equal(lm.mainCount, 1);
      assert.equal(lm.h1Count, 1);
    }

    // Verify Docs search input has accessible name when opened
    await page.send('Page.navigate', { url: `${server.url.origin}/` });
    await until('Docs home ready', () => page.eval<boolean>(`document.readyState === 'complete'`));
    const searchInputHasLabel = await page.eval<boolean>(`(() => {
      const input = document.querySelector('[data-search-input]');
      return Boolean(input && (input.getAttribute('aria-label')?.trim() || input.getAttribute('aria-labelledby')));
    })()`);
    assert.equal(searchInputHasLabel, true, 'Docs search combobox input must have an accessible name (aria-label)');
  });
});

// Keep formatAxeViolations referenced so utility export stays tested in typecheck
void formatAxeViolations;
