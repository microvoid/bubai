import { afterAll, beforeAll, describe, test } from 'bun:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AUTH_DDL, createAuth } from '../../packages/auth/src/index';
import { openChatDatabase } from '../../packages/db/src/index';
import { resolveServerCommand } from '../helpers/spawn-server';
import {
  assertNoSeriousAxeViolations,
  auditLandmarksAndHeadings,
  pressKey,
  runAxeAudit,
  setColorMode,
  setViewport,
} from './a11y-audit';
import { registerTestUser } from './account-mailbox';
import {
  CHROME_HEADLESS_ISOLATION_ARGS,
  CHROME_NO_KEYCHAIN_ARGS,
  CdpSession,
  applyBrowserLocale,
  chromeLangArg,
  findChromeBinary,
} from './browser-cdp';

const AUTH_SECRET = 'e2e-home-waitlist-secret-0123456789abcdef0123456789';
const SERVER_CMD = resolveServerCommand();
const WEB_DIST_DIR = path.resolve(import.meta.dirname, '../../apps/web/dist');
const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'];

function reservePort(): number {
  const srv = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
  const port = srv.port;
  srv.stop();
  return port;
}

async function waitForServerReady(url: string, timeoutMs = 45_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${url}/healthz`);
      if (res.ok) return;
    } catch {
      // booting
    }
    await Bun.sleep(120);
  }
  throw new Error(`Isolated server did not become ready at ${url}`);
}

interface StartedServer {
  port: number;
  baseUrl: string;
  proc: ChildProcess;
  dataDir: string;
  logPath: string;
  readLogs: () => string;
  stop: () => Promise<void>;
}

async function startWaitlistServer(opts: {
  tempDir: string;
  label: string;
  waitlistEnabled: boolean;
  seedPlatformAdmin?: { email: string; password: string; name: string };
}): Promise<StartedServer> {
  const port = reservePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const dataDir = path.join(opts.tempDir, `pglite-${opts.label}`);
  const uploadDir = path.join(opts.tempDir, `uploads-${opts.label}`);
  const logPath = path.join(opts.tempDir, `server-${opts.label}.log`);
  fs.mkdirSync(uploadDir, { recursive: true });

  if (opts.seedPlatformAdmin) {
    const db = await openChatDatabase({
      dataDir,
      databaseUrl: '',
      beforeDdl: AUTH_DDL,
    });
    try {
      const auth = createAuth({
        prisma: db.prisma,
        secret: AUTH_SECRET,
        baseURL: baseUrl,
        emailAndPassword: true,
      });
      await auth.api.signUpEmail({
        body: {
          email: opts.seedPlatformAdmin.email,
          password: opts.seedPlatformAdmin.password,
          name: opts.seedPlatformAdmin.name,
        },
      });
      await db.prisma.user.update({
        where: { email: opts.seedPlatformAdmin.email },
        data: { role: 'admin', emailVerified: true },
      });
    } finally {
      await db.close();
    }
  }

  const proc = spawn(
    'sh',
    [
      '-c',
      'exec "$1" "$2" > "$3" 2>&1',
      `waitlist-${opts.label}`,
      SERVER_CMD.command,
      SERVER_CMD.args[0]!,
      logPath,
    ],
    {
      cwd: opts.tempDir,
      env: {
        ...process.env,
        NODE_ENV: 'test',
        PORT: String(port),
        BUBAI_BIND_HOST: '127.0.0.1',
        DATA_DIR: dataDir,
        UPLOAD_DIR: uploadDir,
        STATIC_DIR: WEB_DIST_DIR,
        DATABASE_URL: '',
        S3_BUCKET: '',
        CLOUDFLARE_ACCOUNT_ID: '',
        CLOUDFLARE_EMAIL_API_TOKEN: '',
        EMAIL_FROM: '',
        BUBAI_AUTH_REQUIRED: 'true',
        BUBAI_EMAIL_PASSWORD_ENABLED: 'true',
        BUBAI_HOME_ENABLED: 'true',
        BUBAI_WAITLIST_ENABLED: opts.waitlistEnabled ? 'true' : 'false',
        BUBAI_WAITLIST_RATE_LIMIT_MAX: '50',
        BUBAI_QUOTA_MODE: 'enforce',
        BUBAI_API_RATE_LIMIT_MAX: '5000',
        BUBAI_AUTH_RATE_LIMIT_MAX: '500',
        BETTER_AUTH_SECRET: AUTH_SECRET,
        BETTER_AUTH_URL: baseUrl,
        PUBLIC_URL: baseUrl,
        BUBAI_BOT_TOKEN: '',
        BOTMUX_DISABLED: 'true',
      },
      stdio: ['ignore', 'ignore', 'ignore'],
    },
  );

  await waitForServerReady(baseUrl);

  return {
    port,
    baseUrl,
    proc,
    dataDir,
    logPath,
    readLogs: () => (fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8') : ''),
    stop: async () => {
      if (!proc.killed) {
        proc.kill('SIGTERM');
        await new Promise((resolve) => {
          proc.once('exit', () => resolve(undefined));
          setTimeout(() => {
            if (!proc.killed) proc.kill('SIGKILL');
            resolve(undefined);
          }, 3000);
        });
      }
    },
  };
}

async function signUpUser(
  server: StartedServer,
  email: string,
  name: string,
  password = 'e2e-password-123456',
) {
  const res = await registerTestUser(server.baseUrl, email, name, password, server.readLogs);
  assert.equal(res.status, 200, `sign-up failed for ${email}: ${await res.clone().text()}`);
  const token = res.headers.get('set-auth-token');
  const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  const sessionCookieRaw =
    setCookies.find((c) => c.startsWith('better-auth.session_token=')) ??
    res.headers.get('set-cookie') ??
    '';
  const cookie = sessionCookieRaw ? sessionCookieRaw.split(';')[0]! : '';
  const data = (await res.json()) as { user: { id: string; email: string; name: string } };
  assert.ok(token, 'Expected Bearer set-auth-token');
  return { user: data.user, token, cookie };
}

async function signInUser(server: StartedServer, email: string, password: string) {
  const res = await fetch(`${server.baseUrl}/api/auth/sign-in/email`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: server.baseUrl,
    },
    body: JSON.stringify({ email, password }),
  });
  assert.equal(res.status, 200, `sign-in failed for ${email}: ${await res.clone().text()}`);
  const token = res.headers.get('set-auth-token');
  const data = (await res.json()) as { user: { id: string; email: string; name: string } };
  assert.ok(token, 'Expected Bearer token on sign-in');
  return { user: data.user, token };
}

async function createOrgAndActivate(
  server: StartedServer,
  token: string,
  name: string,
  slug: string,
) {
  const createRes = await fetch(`${server.baseUrl}/api/auth/organization/create`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      Origin: server.baseUrl,
    },
    body: JSON.stringify({ name, slug }),
  });
  assert.equal(createRes.status, 200, `create org failed: ${await createRes.clone().text()}`);
  const org = (await createRes.json()) as { id: string; name: string; slug: string };

  const activeRes = await fetch(`${server.baseUrl}/api/auth/organization/set-active`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      Origin: server.baseUrl,
    },
    body: JSON.stringify({ organizationId: org.id }),
  });
  assert.equal(activeRes.status, 200, `set-active failed: ${await activeRes.clone().text()}`);
  return org;
}

async function launchChrome(
  tempDir: string,
  profileName: string,
  locale = 'en',
): Promise<{ chrome: ChildProcess; browser: CdpSession; close: () => void }> {
  const chromeBin = findChromeBinary();
  assert.ok(chromeBin, 'Chrome binary is required for real Chrome E2E verification');
  const profileDir = path.join(tempDir, profileName);
  const chrome = spawn(
    chromeBin,
    [
      '--headless=new',
      '--remote-debugging-port=0',
      '--no-first-run',
      '--window-size=1440,900',
      chromeLangArg(locale),
      ...CHROME_NO_KEYCHAIN_ARGS,
      ...CHROME_HEADLESS_ISOLATION_ARGS,
      '--user-data-dir=' + profileDir,
      'about:blank',
    ],
    { stdio: 'ignore' },
  );

  const portFile = path.join(profileDir, 'DevToolsActivePort');
  for (let i = 0; i < 120 && !fs.existsSync(portFile); i += 1) await Bun.sleep(100);
  assert.ok(fs.existsSync(portFile), 'Chrome DevToolsActivePort file did not appear');
  const cdpPort = Number(fs.readFileSync(portFile, 'utf8').split('\n')[0]);
  const browser = await CdpSession.connect(cdpPort);
  await browser.send('Page.enable');
  await browser.send('Runtime.enable');
  await applyBrowserLocale(browser, locale);

  return {
    chrome,
    browser,
    close: () => {
      browser.close();
      if (!chrome.killed) chrome.kill('SIGKILL');
    },
  };
}

async function setControlValue(
  browser: CdpSession,
  selector: string,
  value: string,
  kind: 'input' | 'textarea' = 'input',
): Promise<void> {
  const ctorName = kind === 'textarea' ? 'HTMLTextAreaElement' : 'HTMLInputElement';
  const ok = await browser.eval<boolean>(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return false;
    const proto = Object.getOwnPropertyDescriptor(${ctorName}.prototype, 'value');
    proto?.set?.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`);
  assert.ok(ok, `Failed to set ${kind} value on ${selector}`);
}

async function pressEscape(browser: CdpSession): Promise<void> {
  await browser.send('Input.dispatchKeyEvent', {
    type: 'keyDown',
    key: 'Escape',
    code: 'Escape',
    windowsVirtualKeyCode: 27,
    nativeVirtualKeyCode: 27,
  });
  await browser.send('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key: 'Escape',
    code: 'Escape',
    windowsVirtualKeyCode: 27,
    nativeVirtualKeyCode: 27,
  });
}

describe('Home Join Waitlist + Settings Free Plan Integration + Self-Host Fallback E2E', () => {
  let tempDir = '';
  let waitlistServer: StartedServer;
  let selfHostServer: StartedServer;
  let adminToken = '';

  beforeAll(async () => {
    assert.ok(
      fs.existsSync(path.join(WEB_DIST_DIR, 'index.html')),
      `Expected built web assets at ${WEB_DIST_DIR}. Run pnpm --filter @bubai/web build first.`,
    );
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bubai-waitlist-e2e-'));

    [waitlistServer, selfHostServer] = await Promise.all([
      startWaitlistServer({
        tempDir,
        label: 'cloud-waitlist',
        waitlistEnabled: true,
        seedPlatformAdmin: {
          email: 'wl-platform-admin@example.test',
          password: 'admin-password-123456',
          name: 'Waitlist Admin',
        },
      }),
      startWaitlistServer({
        tempDir,
        label: 'selfhost-default',
        waitlistEnabled: false,
      }),
    ]);

    const adminSession = await signInUser(
      waitlistServer,
      'wl-platform-admin@example.test',
      'admin-password-123456',
    );
    adminToken = adminSession.token;
  }, 60_000);

  afterAll(async () => {
    await Promise.all([waitlistServer?.stop(), selfHostServer?.stop()]);
    if (tempDir) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }, 30_000);

  test('1. Cloud Waitlist mode (BUBAI_WAITLIST_ENABLED=true): HomePage dual cards, responsive layout, WCAG 2.1 AA (Light/Dark), dialog submit & idempotent update', async () => {
    const instanceRes = await fetch(`${waitlistServer.baseUrl}/api/instance?authOnly=1`);
    assert.equal(instanceRes.status, 200);
    const instanceBody = (await instanceRes.json()) as { waitlistEnabled: boolean };
    assert.equal(instanceBody.waitlistEnabled, true);

    const session = await launchChrome(tempDir, 'chrome-waitlist-home', 'en');
    const { browser } = session;
    try {
      await setViewport(browser, 1440, 900);
      await browser.send('Page.navigate', { url: `${waitlistServer.baseUrl}/` });
      await browser.waitFor(
        () => browser.eval<boolean>(`Boolean(document.querySelector('[data-testid="home-choice-waitlist"]'))`),
        20_000,
      );

      // Verify distilled HomePage structure in waitlist mode (zero card-in-card clutter)
      const homeAudit = await browser.eval<{
        hasSelfHostCard: boolean;
        hasWaitlistCard: boolean;
        waitlistCardText: string;
        hasNestedTiersBox: boolean;
        hasLegacyDesktopCard: boolean;
        hasLegacyCliCard: boolean;
        hasSelfHostDocs: boolean;
        selfHostDocsHref: string;
        hasSelfHostCopy: boolean;
        hasHeroWorkspaceLink: boolean;
        byoaHasDesktopDownload: boolean;
        byoaHasCopyPrompt: boolean;
        hasCloseSection: boolean;
        hasCloseWaitlistTrigger: boolean;
        hasLegacySelfHostSection: boolean;
        overflow1440: boolean;
      }>(`(() => {
        const byoa = document.querySelector('[data-testid="home-byoa-section"]');
        const docsEl = document.querySelector('[data-testid="home-selfhost-docs"]');
        const waitlistCard = document.querySelector('[data-testid="home-choice-waitlist"]');
        return {
          hasSelfHostCard: Boolean(document.querySelector('[data-testid="home-choice-selfhost"]')),
          hasWaitlistCard: Boolean(waitlistCard),
          waitlistCardText: (waitlistCard?.textContent || '').trim(),
          hasNestedTiersBox: Boolean(document.querySelector('[data-testid="home-waitlist-tiers"]')),
          hasLegacyDesktopCard: Boolean(document.querySelector('[data-testid="home-choice-desktop"]')),
          hasLegacyCliCard: Boolean(document.querySelector('[data-testid="home-choice-cli"]')),
          hasSelfHostDocs: Boolean(docsEl),
          selfHostDocsHref: docsEl?.getAttribute('href') || '',
          hasSelfHostCopy: Boolean(document.querySelector('[data-testid="home-selfhost-copy"]')),
          hasHeroWorkspaceLink: Boolean(document.querySelector('[data-testid="home-hero-cta"]')),
          byoaHasDesktopDownload: Boolean(byoa?.querySelector('[data-testid="home-desktop-download"]')),
          byoaHasCopyPrompt: Boolean(byoa?.querySelector('[data-testid="home-cli-copy-prompt-trigger"]')),
          hasCloseSection: Boolean(document.querySelector('[data-testid="home-close-section"]')),
          hasCloseWaitlistTrigger: Boolean(document.querySelector('[data-testid="home-close-waitlist-trigger"]')),
          hasLegacySelfHostSection: Boolean(document.querySelector('[data-testid="home-selfhost-section"]')),
          overflow1440: document.documentElement.scrollWidth > window.innerWidth + 1,
        };
      })()`);

      assert.equal(homeAudit.hasSelfHostCard, true);
      assert.equal(homeAudit.hasWaitlistCard, true);
      assert.equal(homeAudit.hasNestedTiersBox, false, 'Hero cards must not nest inner spec cards');
      assert.ok(
        homeAudit.waitlistCardText.includes('10 seats') &&
          homeAudit.waitlistCardText.includes('50 seats') &&
          homeAudit.waitlistCardText.includes('200 seats'),
        `Expected concise Free, Pro, and Ultra specs in waitlist card copy, got: ${homeAudit.waitlistCardText}`,
      );
      assert.equal(homeAudit.hasLegacyDesktopCard, false);
      assert.equal(homeAudit.hasLegacyCliCard, false);
      assert.equal(homeAudit.hasSelfHostDocs, true);
      assert.ok(homeAudit.selfHostDocsHref.includes('docs.bubai.app/self-host'));
      assert.equal(homeAudit.hasSelfHostCopy, true);
      assert.equal(homeAudit.hasHeroWorkspaceLink, true);
      assert.equal(homeAudit.byoaHasDesktopDownload, true);
      assert.equal(homeAudit.byoaHasCopyPrompt, true);
      assert.equal(homeAudit.hasCloseSection, true);
      assert.equal(homeAudit.hasCloseWaitlistTrigger, true);
      assert.equal(homeAudit.hasLegacySelfHostSection, false);
      assert.equal(homeAudit.overflow1440, false, 'HomePage must have zero horizontal overflow at 1440px');

      // Mobile 390px overflow & dual-card natural balance check
      await setViewport(browser, 390, 844);
      await Bun.sleep(150);
      const mobileMetrics = await browser.eval<{
        overflow390: boolean;
        selfHostHeight: number;
        waitlistHeight: number;
      }>(`(() => {
        const left = document.querySelector('[data-testid="home-choice-selfhost"]');
        const right = document.querySelector('[data-testid="home-choice-waitlist"]');
        return {
          overflow390: document.documentElement.scrollWidth > window.innerWidth + 1,
          selfHostHeight: left ? Math.round(left.getBoundingClientRect().height) : 0,
          waitlistHeight: right ? Math.round(right.getBoundingClientRect().height) : 0,
        };
      })()`);
      assert.equal(mobileMetrics.overflow390, false, 'HomePage must have zero horizontal overflow at 390px');
      assert.ok(
        Math.abs(mobileMetrics.selfHostHeight - mobileMetrics.waitlistHeight) < 60,
        `Mobile Hero cards should stay balanced (<60px diff), got selfHost=${mobileMetrics.selfHostHeight}px vs waitlist=${mobileMetrics.waitlistHeight}px`,
      );
      await setViewport(browser, 1440, 900);

      // WCAG 2.1 AA landmarks, heading hierarchy, and axe-core in Light & Dark modes
      const lm = await auditLandmarksAndHeadings(browser);
      assert.equal(lm.mainCount, 1);
      assert.equal(lm.h1Count, 1);
      assert.equal(lm.hasSkipLink, true);
      assert.deepEqual(lm.headingOrderSkips, []);

      for (const mode of ['light', 'dark'] as const) {
        await setColorMode(browser, mode);
        const axeHome = await runAxeAudit(browser, { tags: WCAG_TAGS });
        assertNoSeriousAxeViolations(axeHome, `HomePage waitlist mode [${mode}]`);
      }

      // Also verify zh-CN HomePage passes WCAG 2.1 AA (catches label-content-name-mismatch on localized controls)
      await browser.eval(`localStorage.setItem('bubai-locale.v1', 'zh-CN')`);
      await browser.send('Page.reload', { ignoreCache: true });
      await browser.waitFor(
        () =>
          browser.eval<boolean>(
            `document.documentElement.lang === 'zh-CN' && Boolean(document.querySelector('[data-testid="home-choice-waitlist"]'))`,
          ),
        15_000,
      );
      for (const mode of ['light', 'dark'] as const) {
        await setColorMode(browser, mode);
        const axeHomeZh = await runAxeAudit(browser, { tags: WCAG_TAGS });
        assertNoSeriousAxeViolations(axeHomeZh, `HomePage waitlist mode zh-CN [${mode}]`);
      }
      await browser.eval(`localStorage.setItem('bubai-locale.v1', 'en')`);
      await browser.send('Page.reload', { ignoreCache: true });
      await browser.waitFor(
        () =>
          browser.eval<boolean>(
            `document.documentElement.lang === 'en' && Boolean(document.querySelector('[data-testid="home-choice-waitlist"]'))`,
          ),
        15_000,
      );

      // Open WaitlistDialog from Hero card
      await browser.clickElement('[data-testid="home-waitlist-trigger"]');
      await browser.waitFor(() =>
        browser.eval<boolean>(`Boolean(document.querySelector('[data-testid="waitlist-dialog"]'))`),
      );

      // Run WCAG 2.1 AA on WaitlistDialog in Light & Dark modes
      for (const mode of ['light', 'dark'] as const) {
        await setColorMode(browser, mode);
        const axeDialog = await runAxeAudit(browser, {
          selector: '[data-testid="waitlist-dialog"]',
          tags: WCAG_TAGS,
        });
        assertNoSeriousAxeViolations(axeDialog, `WaitlistDialog [${mode}]`);
      }

      // Invalid email shows inline error
      await setControlValue(browser, '[data-testid="waitlist-email-input"]', 'bad-email');
      await browser.clickElement('[data-testid="waitlist-submit-btn"]');
      const errText = await browser.waitFor(() =>
        browser.eval<string>(`document.querySelector('[data-testid="waitlist-error"]')?.textContent?.trim() || ''`),
      );
      assert.ok(errText.length > 0, 'Expected validation error message for invalid email');

      // Submit valid entry from Home Hero (note is progressively disclosed via toggle)
      const noteInitiallyHidden = await browser.eval<boolean>(
        `!document.querySelector('[data-testid="waitlist-note-input"]') && Boolean(document.querySelector('[data-testid="waitlist-note-toggle"]'))`,
      );
      assert.equal(noteInitiallyHidden, true, 'Note textarea should be hidden behind progressive-disclosure toggle');
      await setControlValue(browser, '[data-testid="waitlist-email-input"]', '  E2E-Lead@Acme.TEST  ');
      await browser.clickElement('[data-testid="waitlist-plan-ultra"]');
      await browser.clickElement('[data-testid="waitlist-note-toggle"]');
      await browser.waitFor(() =>
        browser.eval<boolean>(`Boolean(document.querySelector('[data-testid="waitlist-note-input"]'))`),
      );
      await setControlValue(
        browser,
        '[data-testid="waitlist-note-input"]',
        'Feishu bridge + 10 local coding agents',
        'textarea',
      );
      // Attach a MutationObserver before clicking submit so we verify focus NEVER drops
      // to document.body even at the exact microtask [data-testid="waitlist-success"] mounts.
      await browser.eval(`(() => {
        const dialog = document.querySelector('[data-testid="waitlist-dialog"]');
        window.__waitlistFocusAtSuccessInsert = null;
        if (!dialog) return;
        const obs = new MutationObserver(() => {
          const success = dialog.querySelector('[data-testid="waitlist-success"]');
          if (!success) return;
          const active = document.activeElement;
          window.__waitlistFocusAtSuccessInsert = {
            insideDialog: Boolean(active && dialog.contains(active)),
            activeTag: active ? active.tagName : '',
            activeTestId: active ? (active.getAttribute('data-testid') || '') : '',
            isBody: active === document.body,
          };
          obs.disconnect();
        });
        obs.observe(dialog, { childList: true, subtree: true });
      })()`);

      await browser.clickElement('[data-testid="waitlist-submit-btn"]');

      const firstSuccessText = await browser.waitFor(() =>
        browser.eval<string>(`document.querySelector('[data-testid="waitlist-success"]')?.textContent?.trim() || ''`),
      );
      assert.ok(
        firstSuccessText.includes('e2e-lead@acme.test'),
        `Expected registered normalized email in success banner, got: ${firstSuccessText}`,
      );
      assert.ok(
        firstSuccessText.toLowerCase().includes('self-host'),
        `Expected self-host secondary link in success banner, got: ${firstSuccessText}`,
      );

      // A11y regression: at the exact instant success mounts (MutationObserver), focus MUST already be inside waitlist-dialog
      const focusAtInsert = await browser.eval<{
        insideDialog: boolean;
        activeTag: string;
        activeTestId: string;
        isBody: boolean;
      } | null>(`window.__waitlistFocusAtSuccessInsert`);
      assert.ok(focusAtInsert, 'MutationObserver must observe waitlist-success insertion');
      assert.equal(
        focusAtInsert.insideDialog,
        true,
        `Focus must stay inside dialog on success mount (got tag=${focusAtInsert.activeTag}, testId=${focusAtInsert.activeTestId})`,
      );
      assert.equal(focusAtInsert.isBody, false, 'Focus must never transiently drop to document.body');
      assert.equal(
        focusAtInsert.activeTestId,
        'waitlist-done-btn',
        'Success state must synchronously focus waitlist-done-btn',
      );

      // Verify Tab and Shift+Tab remain trapped inside success dialog
      await pressKey(browser, 'Tab');
      const afterTabInDialog = await browser.eval<boolean>(
        `Boolean(document.querySelector('[data-testid="waitlist-dialog"]')?.contains(document.activeElement))`,
      );
      assert.equal(afterTabInDialog, true, 'Tab inside success dialog must remain trapped within dialog');
      await pressKey(browser, 'Tab', { shift: true });
      const afterShiftTabInDialog = await browser.eval<boolean>(
        `Boolean(document.querySelector('[data-testid="waitlist-dialog"]')?.contains(document.activeElement))`,
      );
      assert.equal(afterShiftTabInDialog, true, 'Shift+Tab inside success dialog must remain trapped within dialog');

      // Verify persisted in real PGlite via admin API
      const listAfterFirstRes = await fetch(`${waitlistServer.baseUrl}/api/admin/waitlist`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      assert.equal(listAfterFirstRes.status, 200);
      const listAfterFirst = (await listAfterFirstRes.json()) as {
        items: Array<{
          email: string;
          teamSize: string;
          planInterest: string;
          note: string;
          source: string;
          status: string;
        }>;
        total: number;
      };
      assert.equal(listAfterFirst.total, 1);
      assert.equal(listAfterFirst.items[0]?.email, 'e2e-lead@acme.test');
      assert.equal(listAfterFirst.items[0]?.teamSize, null);
      assert.equal(listAfterFirst.items[0]?.planInterest, 'ultra');
      assert.equal(listAfterFirst.items[0]?.note, 'Feishu bridge + 10 local coding agents');
      assert.equal(listAfterFirst.items[0]?.source, 'home_hero');
      assert.equal(listAfterFirst.items[0]?.status, 'pending');

      // Close via Escape, re-open from Section 3 close trigger, and re-submit same email (idempotent update)
      await pressEscape(browser);
      await browser.waitFor(() =>
        browser.eval<boolean>(`!document.querySelector('[data-testid="waitlist-dialog"]')`),
      );

      await browser.clickElement('[data-testid="home-close-waitlist-trigger"]');
      await browser.waitFor(() =>
        browser.eval<boolean>(`Boolean(document.querySelector('[data-testid="waitlist-dialog"]'))`),
      );
      await setControlValue(browser, '[data-testid="waitlist-email-input"]', 'e2e-lead@ACME.test');
      await browser.clickElement('[data-testid="waitlist-plan-enterprise"]');
      await browser.clickElement('[data-testid="waitlist-submit-btn"]');

      const secondSuccessText = await browser.waitFor(() =>
        browser.eval<string>(`document.querySelector('[data-testid="waitlist-success"]')?.textContent?.trim() || ''`),
      );
      assert.ok(
        secondSuccessText.toLowerCase().includes('updated'),
        `Expected updated hint on duplicate submission, got: ${secondSuccessText}`,
      );

      const listAfterSecondRes = await fetch(`${waitlistServer.baseUrl}/api/admin/waitlist`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      const listAfterSecond = (await listAfterSecondRes.json()) as {
        items: Array<{ email: string; planInterest: string; source: string }>;
        total: number;
      };
      assert.equal(listAfterSecond.total, 1, 'Duplicate email must remain a single row');
      assert.equal(listAfterSecond.items[0]?.planInterest, 'enterprise');
      assert.equal(listAfterSecond.items[0]?.source, 'home_footer');
    } finally {
      session.close();
    }
  }, 90_000);

  test('2. Settings Free Plan integration: prefills email, Escape only closes WaitlistDialog leaving Settings open, records userId, and hides button after Pro upgrade', async () => {
    const owner = await signUpUser(waitlistServer, 'wl-free-owner@example.test', 'Free Owner');
    const org = await createOrgAndActivate(
      waitlistServer,
      owner.token,
      'Waitlist Free Org',
      'wl-free-org',
    );

    const session = await launchChrome(tempDir, 'chrome-waitlist-settings', 'en');
    const { browser } = session;
    try {
      const eqIdx = owner.cookie.indexOf('=');
      const installed = await browser.send('Network.setCookie', {
        url: waitlistServer.baseUrl,
        name: owner.cookie.slice(0, eqIdx),
        value: owner.cookie.slice(eqIdx + 1),
        path: '/',
      });
      assert.ok(installed.success, 'Failed to set Chrome auth cookie');

      await browser.send('Page.navigate', { url: `${waitlistServer.baseUrl}/app` });
      await browser.waitFor(
        () => browser.eval<boolean>(`Boolean(document.querySelector('[data-profile-trigger]'))`),
        20_000,
      );

      // Open Settings -> Plan & Usage
      await browser.clickElement('[data-profile-trigger]');
      await browser.waitFor(() =>
        browser.eval<boolean>(`Boolean(document.querySelector('[data-profile-action="settings"]'))`),
      );
      await browser.clickElement('[data-profile-action="settings"]');
      await browser.waitFor(() =>
        browser.eval<boolean>(`Boolean(document.querySelector('[data-settings-tab="plan"]'))`),
      );
      await browser.clickElement('[data-settings-tab="plan"]');
      await browser.waitFor(() =>
        browser.eval<boolean>(
          `document.querySelector('[data-workspace-quota-panel] [data-quota-plan-badge]')?.getAttribute('data-quota-plan-badge') === 'free'`,
        ),
      );

      // Verify Free waitlist button is shown and opens WaitlistDialog stacked above Settings
      const hasQuotaBtn = await browser.eval<boolean>(
        `Boolean(document.querySelector('[data-testid="quota-join-waitlist-btn"]'))`,
      );
      assert.equal(hasQuotaBtn, true, 'Free plan with waitlistEnabled=true must show quota-join-waitlist-btn');

      await browser.clickElement('[data-testid="quota-join-waitlist-btn"]');
      await browser.waitFor(() =>
        browser.eval<boolean>(`Boolean(document.querySelector('[data-testid="waitlist-dialog"]'))`),
      );

      const overlayAudit = await browser.eval<{
        prefilledEmail: string;
        waitlistZ: number;
        settingsZ: number;
        inBody: boolean;
      }>(`(() => {
        const wlDialog = document.querySelector('[data-testid="waitlist-dialog"]');
        const wlBackdrop = wlDialog?.parentElement;
        const settingsDialog = document.querySelector('.buzz-dialog');
        const emailInput = document.querySelector('[data-testid="waitlist-email-input"]');
        return {
          prefilledEmail: emailInput ? emailInput.value : '',
          waitlistZ: wlBackdrop ? Number(getComputedStyle(wlBackdrop).zIndex) || 0 : 0,
          settingsZ: settingsDialog ? Number(getComputedStyle(settingsDialog).zIndex) || 0 : 0,
          inBody: wlBackdrop?.parentElement === document.body,
        };
      })()`);

      assert.equal(overlayAudit.prefilledEmail, 'wl-free-owner@example.test');
      assert.equal(overlayAudit.inBody, true, 'WaitlistDialog must portal directly into document.body');
      assert.ok(
        overlayAudit.waitlistZ > overlayAudit.settingsZ,
        `WaitlistDialog z-index (${overlayAudit.waitlistZ}) must be above Settings Dialog (${overlayAudit.settingsZ})`,
      );

      // Anti-example 5: pressing Escape MUST close ONLY WaitlistDialog and leave Settings open!
      await pressEscape(browser);
      await browser.waitFor(() =>
        browser.eval<boolean>(`!document.querySelector('[data-testid="waitlist-dialog"]')`),
      );
      await Bun.sleep(150);
      const settingsStillOpen = await browser.eval<boolean>(
        `Boolean(document.querySelector('[data-settings-tab="plan"]') && document.querySelector('[data-workspace-quota-panel]'))`,
      );
      assert.equal(
        settingsStillOpen,
        true,
        'Pressing Escape on stacked WaitlistDialog must NOT close underlying Settings dialog',
      );

      // Re-open WaitlistDialog and submit using prefilled email -> captures source=settings_quota + userId
      await browser.clickElement('[data-testid="quota-join-waitlist-btn"]');
      await browser.waitFor(() =>
        browser.eval<boolean>(`Boolean(document.querySelector('[data-testid="waitlist-dialog"]'))`),
      );
      await browser.clickElement('[data-testid="waitlist-submit-btn"]');
      await browser.waitFor(() =>
        browser.eval<boolean>(`Boolean(document.querySelector('[data-testid="waitlist-success"]'))`),
      );

      const adminListRes = await fetch(`${waitlistServer.baseUrl}/api/admin/waitlist`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      const adminList = (await adminListRes.json()) as {
        items: Array<{ email: string; source: string; userId: string | null }>;
      };
      const settingsEntry = adminList.items.find((i) => i.email === 'wl-free-owner@example.test');
      assert.ok(settingsEntry, 'Expected Settings waitlist submission to persist in DB');
      assert.equal(settingsEntry.source, 'settings_quota');
      assert.equal(settingsEntry.userId, owner.user.id);

      // Upgrade workspace to Pro -> reload -> Settings Plan & Usage must hide quota-join-waitlist-btn
      const upgradeRes = await fetch(
        `${waitlistServer.baseUrl}/api/admin/workspaces/${encodeURIComponent(org.id)}/plan`,
        {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${adminToken}`,
          },
          body: JSON.stringify({ plan: 'pro' }),
        },
      );
      assert.equal(upgradeRes.status, 200);

      await browser.send('Page.reload', { ignoreCache: true });
      await browser.waitFor(
        () => browser.eval<boolean>(`Boolean(document.querySelector('[data-profile-trigger]'))`),
        20_000,
      );
      await browser.clickElement('[data-profile-trigger]');
      await browser.waitFor(() =>
        browser.eval<boolean>(`Boolean(document.querySelector('[data-profile-action="settings"]'))`),
      );
      await browser.clickElement('[data-profile-action="settings"]');
      await browser.waitFor(() =>
        browser.eval<boolean>(`Boolean(document.querySelector('[data-settings-tab="plan"]'))`),
      );
      await browser.clickElement('[data-settings-tab="plan"]');
      await browser.waitFor(() =>
        browser.eval<boolean>(
          `document.querySelector('[data-workspace-quota-panel] [data-quota-plan-badge]')?.getAttribute('data-quota-plan-badge') === 'pro'`,
        ),
      );

      const hasBtnOnPro = await browser.eval<boolean>(
        `Boolean(document.querySelector('[data-testid="quota-join-waitlist-btn"]'))`,
      );
      assert.equal(hasBtnOnPro, false, 'Pro workspace must hide quota-join-waitlist-btn');
    } finally {
      session.close();
    }
  }, 90_000);

  test('3. Self-Host default fallback (BUBAI_WAITLIST_ENABLED=false): POST /api/waitlist returns 404, HomePage keeps Desktop/CLI cards, Settings hides waitlist CTA', async () => {
    const instanceRes = await fetch(`${selfHostServer.baseUrl}/api/instance?authOnly=1`);
    assert.equal(instanceRes.status, 200);
    const instanceBody = (await instanceRes.json()) as { waitlistEnabled: boolean };
    assert.equal(instanceBody.waitlistEnabled, false);

    const disabledPostRes = await fetch(`${selfHostServer.baseUrl}/api/waitlist`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'selfhost-blocked@example.test' }),
    });
    assert.equal(disabledPostRes.status, 404);
    const disabledBody = (await disabledPostRes.json()) as {
      statusCode: number;
      code: string;
      message: string;
    };
    assert.equal(disabledBody.statusCode, 404);
    assert.equal(disabledBody.code, 'WAITLIST_DISABLED');
    assert.ok(disabledBody.message.length > 0);

    const owner = await signUpUser(selfHostServer, 'sh-owner@example.test', 'SelfHost Owner');
    await createOrgAndActivate(selfHostServer, owner.token, 'SelfHost Org', 'sh-org');

    const session = await launchChrome(tempDir, 'chrome-selfhost-fallback', 'en');
    const { browser } = session;
    try {
      await browser.send('Page.navigate', { url: `${selfHostServer.baseUrl}/` });
      await browser.waitFor(
        () => browser.eval<boolean>(`Boolean(document.querySelector('[data-testid="home-choice-desktop"]'))`),
        20_000,
      );

      const fallbackHomeAudit = await browser.eval<{
        hasDesktopCard: boolean;
        hasCliCard: boolean;
        hasSelfHostSection: boolean;
        hasWaitlistCard: boolean;
        hasWaitlistTrigger: boolean;
        hasCloseSection: boolean;
      }>(`(() => ({
        hasDesktopCard: Boolean(document.querySelector('[data-testid="home-choice-desktop"]')),
        hasCliCard: Boolean(document.querySelector('[data-testid="home-choice-cli"]')),
        hasSelfHostSection: Boolean(document.querySelector('[data-testid="home-selfhost-section"]')),
        hasWaitlistCard: Boolean(document.querySelector('[data-testid="home-choice-waitlist"]')),
        hasWaitlistTrigger: Boolean(document.querySelector('[data-testid="home-waitlist-trigger"]')),
        hasCloseSection: Boolean(document.querySelector('[data-testid="home-close-section"]')),
      }))()`);

      assert.equal(fallbackHomeAudit.hasDesktopCard, true);
      assert.equal(fallbackHomeAudit.hasCliCard, true);
      assert.equal(fallbackHomeAudit.hasSelfHostSection, true);
      assert.equal(fallbackHomeAudit.hasWaitlistCard, false);
      assert.equal(fallbackHomeAudit.hasWaitlistTrigger, false);
      assert.equal(fallbackHomeAudit.hasCloseSection, false);

      // Verify Settings Plan & Usage hides waitlist button when waitlistEnabled=false
      const eqIdx = owner.cookie.indexOf('=');
      const installed = await browser.send('Network.setCookie', {
        url: selfHostServer.baseUrl,
        name: owner.cookie.slice(0, eqIdx),
        value: owner.cookie.slice(eqIdx + 1),
        path: '/',
      });
      assert.ok(installed.success);

      await browser.send('Page.navigate', { url: `${selfHostServer.baseUrl}/app` });
      await browser.waitFor(
        () => browser.eval<boolean>(`Boolean(document.querySelector('[data-profile-trigger]'))`),
        20_000,
      );
      await browser.clickElement('[data-profile-trigger]');
      await browser.waitFor(() =>
        browser.eval<boolean>(`Boolean(document.querySelector('[data-profile-action="settings"]'))`),
      );
      await browser.clickElement('[data-profile-action="settings"]');
      await browser.waitFor(() =>
        browser.eval<boolean>(`Boolean(document.querySelector('[data-settings-tab="plan"]'))`),
      );
      await browser.clickElement('[data-settings-tab="plan"]');
      await browser.waitFor(() =>
        browser.eval<boolean>(
          `document.querySelector('[data-workspace-quota-panel] [data-quota-plan-badge]')?.getAttribute('data-quota-plan-badge') === 'free'`,
        ),
      );

      const hasWaitlistInSelfHostSettings = await browser.eval<boolean>(
        `Boolean(document.querySelector('[data-testid="quota-join-waitlist-btn"]'))`,
      );
      assert.equal(
        hasWaitlistInSelfHostSettings,
        false,
        'Self-hosted instance (waitlistEnabled=false) must NOT show quota-join-waitlist-btn',
      );
    } finally {
      session.close();
    }
  }, 90_000);
});
