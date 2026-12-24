import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BubaiClient, type TurnUsageSnapshot } from '../../packages/chat-client/src/index';
import { resolveServerCommand } from '../helpers/spawn-server';
import { registerTestUser } from './account-mailbox';
import {
  CHROME_HEADLESS_ISOLATION_ARGS,
  CHROME_NO_KEYCHAIN_ARGS,
  CdpSession,
  applyBrowserLocale,
  chromeLangArg,
  findChromeBinary,
} from './browser-cdp';
import { setColorMode } from './a11y-audit';

const AUTH_SECRET = 'e2e-workshop-turn-usage-secret-0123456789abcdef0123456789';
const SERVER_CMD = resolveServerCommand();
const WEB_DIST_DIR = path.resolve(import.meta.dirname, '../../apps/web/dist');
const SCREENSHOT_DIR = process.env.E2E_SCREENSHOT_DIR || '';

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

async function captureScreenshot(cdp: CdpSession, name: string): Promise<void> {
  if (!SCREENSHOT_DIR) return;
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
  const shot = (await cdp.send('Page.captureScreenshot', { format: 'png' })) as { data: string };
  fs.writeFileSync(path.join(SCREENSHOT_DIR, name), Buffer.from(shot.data, 'base64'));
}

async function launchHeadlessChrome(locale: 'en' | 'zh-CN' = 'zh-CN'): Promise<{
  proc: ChildProcess;
  cdp: CdpSession;
  userDataDir: string;
}> {
  const chromeBin = findChromeBinary();
  assert.ok(chromeBin, 'Chrome binary is required for workshop-turn-usage E2E');
  const cdpPort = reservePort();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-turn-usage-e2e-chrome-'));
  const proc = spawn(
    chromeBin,
    [
      '--headless=new',
      '--no-sandbox',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--window-size=1440,900',
      chromeLangArg(locale),
      ...CHROME_HEADLESS_ISOLATION_ARGS,
      ...CHROME_NO_KEYCHAIN_ARGS,
      `--remote-debugging-port=${cdpPort}`,
      `--user-data-dir=${userDataDir}`,
      'about:blank',
    ],
    { stdio: 'ignore' },
  );
  const cdp = await CdpSession.connect(cdpPort);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Network.enable');
  await cdp.send('Page.bringToFront');
  await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true });
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 1440,
    height: 900,
    deviceScaleFactor: 2,
    mobile: false,
  });
  await applyBrowserLocale(cdp, locale);
  return { proc, cdp, userDataDir };
}

describe('Workshop bub.turn-usage full-stack E2E', () => {
  let tempDir = '';
  let mainPort = 0;
  let mainOrigin = '';
  let serverProc: ChildProcess | null = null;
  let serverLogPath = '';
  let chromeProc: ChildProcess | null = null;
  let chromeUserDataDir = '';
  let cdp: CdpSession | null = null;

  let ownerToken = '';
  let ownerCookie = '';
  let memberToken = '';
  let orgId = '';
  let channelId = '';
  let botAId = '';
  let botAApiKey = '';
  let botBId = '';
  let botBApiKey = '';
  let msgAId = '';
  let msgBId = '';
  let msgDirtyId = '';
  let installationId = '';

  const readServerLogs = () =>
    serverLogPath && fs.existsSync(serverLogPath) ? fs.readFileSync(serverLogPath, 'utf8') : '';

  beforeAll(async () => {
    assert.ok(
      fs.existsSync(path.join(WEB_DIST_DIR, 'index.html')),
      `Expected built web bundle at ${WEB_DIST_DIR}. Run pnpm --filter @bubai/web build first.`,
    );
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-turn-usage-e2e-'));
    mainPort = reservePort();
    mainOrigin = `http://127.0.0.1:${mainPort}`;

    const dataDir = path.join(tempDir, 'pglite');
    const uploadDir = path.join(tempDir, 'uploads');
    serverLogPath = path.join(tempDir, 'server.log');
    fs.mkdirSync(uploadDir, { recursive: true });

    serverProc = spawn(
      'sh',
      ['-c', 'exec "$1" "$2" > "$3" 2>&1', 'turn-usage-e2e', SERVER_CMD.command, SERVER_CMD.args[0]!, serverLogPath],
      {
        cwd: tempDir,
        env: {
          ...process.env,
          NODE_ENV: 'test',
          PORT: String(mainPort),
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
          BUBAI_HOME_ENABLED: 'false',
          BUBAI_QUOTA_MODE: 'enforce',
          BUBAI_API_RATE_LIMIT_MAX: '5000',
          BUBAI_AUTH_RATE_LIMIT_MAX: '500',
          BETTER_AUTH_SECRET: AUTH_SECRET,
          BETTER_AUTH_URL: mainOrigin,
          PUBLIC_URL: mainOrigin,
          BUBAI_BOT_TOKEN: '',
          BOTMUX_DISABLED: 'true',
        },
        stdio: ['ignore', 'ignore', 'ignore'],
      },
    );

    await waitForServerReady(mainOrigin);

    // 1. Register Owner + Standard Member
    const ownerRes = await registerTestUser(
      mainOrigin,
      'usage-owner@example.test',
      'Usage Owner',
      'e2e-password-123456',
      readServerLogs,
    );
    assert.equal(ownerRes.status, 200, `owner register failed: ${await ownerRes.clone().text()}`);
    ownerToken = ownerRes.headers.get('set-auth-token') || '';
    const setCookies =
      typeof ownerRes.headers.getSetCookie === 'function' ? ownerRes.headers.getSetCookie() : [];
    const sessionCookieRaw =
      setCookies.find((c) => c.startsWith('better-auth.session_token=')) ??
      ownerRes.headers.get('set-cookie') ??
      '';
    ownerCookie = sessionCookieRaw.split(';')[0] || '';
    assert.ok(ownerToken && ownerCookie, 'Expected owner auth token and session cookie');

    const createOrgRes = await fetch(`${mainOrigin}/api/auth/organization/create`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ownerToken}`,
        Cookie: ownerCookie,
      },
      body: JSON.stringify({ name: 'Usage Lab', slug: `usage-lab-${Date.now()}` }),
    });
    assert.equal(createOrgRes.status, 200, `create org failed: ${await createOrgRes.clone().text()}`);
    orgId = ((await createOrgRes.json()) as { id: string }).id;

    await fetch(`${mainOrigin}/api/auth/organization/set-active`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ownerToken}`,
        Cookie: ownerCookie,
      },
      body: JSON.stringify({ organizationId: orgId }),
    });

    const memberRes = await registerTestUser(
      mainOrigin,
      'usage-member@example.test',
      'Standard Member',
      'e2e-password-123456',
      readServerLogs,
    );
    assert.equal(memberRes.status, 200);
    memberToken = memberRes.headers.get('set-auth-token') || '';
    const inviteRes = await fetch(`${mainOrigin}/api/auth/organization/invite-member`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({ organizationId: orgId, email: 'usage-member@example.test', role: 'member' }),
    });
    assert.equal(inviteRes.status, 200);
    const inviteJson = (await inviteRes.json()) as { id: string };
    const acceptRes = await fetch(`${mainOrigin}/api/auth/organization/accept-invitation`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${memberToken}` },
      body: JSON.stringify({ invitationId: inviteJson.id }),
    });
    assert.equal(acceptRes.status, 200);

    await fetch(`${mainOrigin}/api/auth/organization/set-active`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${memberToken}` },
      body: JSON.stringify({ organizationId: orgId }),
    });

    // 2. Provision Bot A, Bot B, plus 6 filler bots so workspace hits Free 10/10 member seats!
    const sdk = new BubaiClient({ baseUrl: mainOrigin, token: ownerToken });
    const boot = await sdk.bootstrap();
    channelId = boot.channels[0]!.id;

    const botA = await sdk.provisionAgent({
      agentId: 'agent-usage-deepseek',
      adapterType: 'gateway',
      externalId: 'agent-usage-deepseek',
      name: 'DeepSeek Coder',
      cliId: 'dsh',
      channelId,
      issueKey: true,
      keyScope: 'bot',
    });
    botAId = botA.agent.id;
    botAApiKey = botA.apiKey || '';

    const botB = await sdk.provisionAgent({
      agentId: 'agent-usage-claude',
      adapterType: 'gateway',
      externalId: 'agent-usage-claude',
      name: 'Claude Analyst',
      cliId: 'claude',
      channelId,
      issueKey: true,
      keyScope: 'bot',
    });
    botBId = botB.agent.id;
    botBApiKey = botB.apiKey || '';

    for (let i = 1; i <= 6; i += 1) {
      await sdk.provisionAgent({
        agentId: `agent-usage-filler-${i}`,
        adapterType: 'gateway',
        externalId: `agent-usage-filler-${i}`,
        name: `Seat Filler ${i}`,
        cliId: 'codex',
        channelId,
      });
    }

    // 3. Seed realistic bot messages with real API endpoints:
    //    - Bot A via POST + completeBotTurn (standard full DeepSeek Harness breakdown)
    //    - Bot B via POST + PATCH /usage (explicit --kind final backfill flow)
    //    - Bot A dirty payload (invalid negative totalTokens -> dropped cleanly)
    const botASdk = new BubaiClient({ baseUrl: mainOrigin, token: botAApiKey });
    const botBSdk = new BubaiClient({ baseUrl: mainOrigin, token: botBApiKey });

    const deepseekUsage: TurnUsageSnapshot = {
      v: 1,
      provider: 'deepseek-official',
      model: 'deepseek-flash',
      totalTokens: 85_933,
      uncachedInputTokens: 21_084,
      cacheReadTokens: 62_080,
      cacheWriteTokens: 0,
      outputTokens: 2_769,
      cacheHitRate: 62_080 / (21_084 + 62_080),
      durationMs: 17_600,
      outputTokensPerSec: 157.3,
      costUsd: 0.014,
      contextWindowTokens: 128_000,
      contextUsageRate: 0.65,
      llmCalls: 3,
      source: 'cli_dsh',
    };

    const postedA = await botASdk.sendBotMessage({
      botId: botAId,
      channelId,
      content: '已定位到构建脚本里的缓存命中率瓶颈，并同步输出了优化补丁。',
    });
    msgAId = postedA.message.id;
    await botASdk.patchBotTurnUsage(msgAId, deepseekUsage);

    const postedB = await botBSdk.sendBotMessage({
      botId: botBId,
      channelId,
      content: '已完成 PR 代码审计，未发现安全边界回归。',
    });
    msgBId = postedB.message.id;
    await botBSdk.patchBotTurnUsage(msgBId, {
      v: 1,
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      totalTokens: 42_500,
      uncachedInputTokens: 8_200,
      cacheReadTokens: 31_000,
      cacheWriteTokens: 1_500,
      outputTokens: 1_800,
      durationMs: 9_400,
      outputTokensPerSec: 191.5,
      source: 'cli_claude',
    });

    const postedDirty = await botASdk.sendBotMessage({
      botId: botAId,
      channelId,
      content: '这条回复携带无效的负值用量上报，不应渲染任何用量胶囊。',
    });
    msgDirtyId = postedDirty.message.id;
    const dirtyPatchRes = await fetch(`${mainOrigin}/api/bot/messages/${msgDirtyId}/usage`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${botAApiKey}`,
      },
      body: JSON.stringify({ usage: { v: 1, totalTokens: -100, outputTokens: 37, source: 'cli_dsh' } }),
    });
    expect(dirtyPatchRes.status).toBe(400);

    // 4. Launch real headless Chrome with mandatory no-keychain & isolation args
    const launched = await launchHeadlessChrome('zh-CN');
    chromeProc = launched.proc;
    chromeUserDataDir = launched.userDataDir;
    cdp = launched.cdp;

    const [cookieName, ...cookieValParts] = ownerCookie.split('=');
    await cdp.send('Network.setCookie', {
      name: cookieName!,
      value: cookieValParts.join('='),
      url: mainOrigin,
      path: '/',
      httpOnly: true,
    });
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `(() => {
        try {
          localStorage.setItem('bubai:workshop', '1');
          if (!localStorage.getItem('bubai-locale.v1')) {
            localStorage.setItem('bubai-locale.v1', 'zh-CN');
          }
        } catch {}
      })();`,
    });
  }, 90_000);

  afterAll(async () => {
    try {
      cdp?.close();
    } catch {
      // ignore
    }
    if (chromeProc && !chromeProc.killed) {
      chromeProc.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 300));
    }
    if (serverProc && !serverProc.killed) {
      serverProc.kill('SIGTERM');
      await new Promise((resolve) => {
        serverProc!.once('exit', () => resolve(undefined));
        setTimeout(() => {
          if (serverProc && !serverProc.killed) serverProc.kill('SIGKILL');
          resolve(undefined);
        }, 3000);
      });
    }
    if (chromeUserDataDir) fs.rmSync(chromeUserDataDir, { recursive: true, force: true });
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  });

  test('1. Before installing bub.turn-usage, server strips card.usage and UI renders zero usage chips', async () => {
    assert.ok(cdp);
    const apiRes = await fetch(`${mainOrigin}/api/channels/${channelId}/messages?limit=20`, {
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    expect(apiRes.status).toBe(200);
    const data = (await apiRes.json()) as { messages: Array<{ id: string; card?: { usage?: unknown } }> };
    const target = data.messages.find((m) => m.id === msgAId);
    expect(target).toBeDefined();
    expect(target?.card?.usage).toBeUndefined();

    await cdp.send('Page.navigate', { url: `${mainOrigin}/channel/${channelId}` });
    await cdp.waitFor(
      () => cdp!.eval<boolean>(`document.body.innerText.includes('已定位到构建脚本里的缓存命中率瓶颈')`),
      20_000,
    );
    const chipCount = await cdp.eval<number>(
      `document.querySelectorAll('[data-testid="turn-usage-chip"]').length`,
    );
    expect(chipCount).toBe(0);
  }, 30_000);

  test('2. 1-step Workshop install at 10/10 seats -> inline chips + Light & Dark popover breakdown + Escape dismiss', async () => {
    assert.ok(cdp);
    await cdp.send('Page.navigate', { url: `${mainOrigin}/workshop?plugin=bub.turn-usage` });
    await cdp.waitFor(
      () => cdp!.eval<boolean>(`Boolean(document.querySelector('[data-testid="workshop-turn-usage-form"]'))`),
      15_000,
    );

    const formCheck = await cdp.eval<{
      hasStepBadge: boolean;
      enableBtnText: string;
    }>(`(() => ({
      hasStepBadge: document.body.innerText.includes('1 / 2'),
      enableBtnText: document.querySelector('[data-testid="workshop-enable-turn-usage"]')?.textContent?.trim() || '',
    }))()`);
    expect(formCheck.hasStepBadge).toBe(false);
    expect(formCheck.enableBtnText.length).toBeGreaterThan(0);

    // Click Enable -> installs cleanly with 0 seats consumed (already 10/10!)
    await cdp.clickElement('[data-testid="workshop-enable-turn-usage"]');
    await cdp.waitFor(
      () => cdp!.eval<boolean>(`Boolean(document.querySelector('[data-testid="workshop-turn-usage-overview"]'))`),
      15_000,
    );

    const currentHref = await cdp.eval<string>('window.location.href');
    installationId = new URL(currentHref).searchParams.get('installation') || '';
    assert.ok(installationId, `Expected installation query param in ${currentHref}`);

    // Verify 0 member seats consumed
    const quotaRes = await fetch(`${mainOrigin}/api/workspaces/quota`, {
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    const quota = (await quotaRes.json()) as { usage: { members: number } };
    expect(quota.usage.members).toBe(10);

    // Overview displays 7-day stats (85,933 + 42,500 = 128,433 -> compact '128K') & bot breakdown + Run check
    await cdp.waitFor(
      () =>
        cdp!.eval<boolean>(
          `(document.querySelector('[data-testid="workshop-turn-usage-summary-stats"]')?.textContent || '').includes('128K')`,
        ),
      10_000,
    );
    await cdp.clickElement('[data-testid="workshop-turn-usage-test-btn"]');
    await cdp.waitFor(
      () =>
        cdp!.eval<boolean>(
          `document.querySelectorAll('[data-testid="workshop-test-checks"] [data-state="pass"]').length >= 3`,
        ),
      10_000,
    );
    await captureScreenshot(cdp, 'workshop-turn-usage-overview-light.png');

    // Navigate back to channel -> chips appear for Bot A and Bot B, but NOT for dirty message
    await cdp.send('Page.navigate', { url: `${mainOrigin}/channel/${channelId}` });
    const chipsText = await cdp.waitFor(
      () =>
        cdp!.eval<string[] | null>(`(() => {
          const chips = Array.from(document.querySelectorAll('[data-testid="turn-usage-chip"]'));
          if (chips.length !== 2) return null;
          return chips.map((c) => (c.textContent || '').trim());
        })()`),
      15_000,
    );
    expect(chipsText.some((t) => t.includes('85.9K') && t.includes('$0.014'))).toBe(true);
    expect(chipsText.some((t) => t.includes('42.5K'))).toBe(true);

    // Click Bot A's chip (85.9K) -> inspect exact popover breakdown in Light mode
    await cdp.eval(`(() => {
      const chip = Array.from(document.querySelectorAll('[data-testid="turn-usage-chip"]'))
        .find((el) => (el.textContent || '').includes('85.9K'));
      if (chip) chip.click();
    })()`);

    const popoverData = await cdp.waitFor(
      () =>
        cdp!.eval<{
          total: string;
          model: string;
          cacheHit: string;
          uncached: string;
          cacheRead: string;
          cacheWrite: string;
          output: string;
          latency: string;
          cost: string;
          context: string;
        } | null>(`(() => {
          const pop = document.querySelector('[data-testid="turn-usage-popover"]');
          if (!pop) return null;
          const q = (id) => (pop.querySelector('[data-testid="' + id + '"]')?.textContent || '').trim();
          return {
            total: q('turn-usage-total'),
            model: q('turn-usage-model'),
            cacheHit: q('turn-usage-cache-hit'),
            uncached: q('turn-usage-uncached-input'),
            cacheRead: q('turn-usage-cache-read'),
            cacheWrite: q('turn-usage-cache-write'),
            output: q('turn-usage-output'),
            latency: q('turn-usage-latency'),
            cost: q('turn-usage-cost'),
            context: q('turn-usage-context'),
          };
        })()`),
      10_000,
    );

    expect(popoverData.total).toBe('85,933 tok');
    expect(popoverData.model).toBe('deepseek-official/deepseek-flash');
    expect(popoverData.cacheHit).toBe('74.6%');
    expect(popoverData.uncached).toBe('21,084 tok');
    expect(popoverData.cacheRead).toBe('62,080 tok');
    expect(popoverData.cacheWrite).toBe('0 tok');
    expect(popoverData.output).toBe('2,769 tok');
    expect(popoverData.latency).toContain('17.6s');
    expect(popoverData.latency).toContain('157.3 tok/s');
    expect(popoverData.cost).toBe('$0.014');
    expect(popoverData.context).toBe('65.0%');

    // Wait for popover entrance transition to settle and assert zero horizontal clipping
    await Bun.sleep(250);
    const clipCheck = await cdp.eval<{
      popupWidth: number;
      popupScrollWidth: number;
      totalWithinPopup: boolean;
      modelWithinPopup: boolean;
      modelUntruncated: boolean;
    }>(`(() => {
      const pop = document.querySelector('[data-testid="turn-usage-popover"]');
      const total = pop?.querySelector('[data-testid="turn-usage-total"]');
      const model = pop?.querySelector('[data-testid="turn-usage-model"]');
      const pRect = pop.getBoundingClientRect();
      const tRect = total.getBoundingClientRect();
      const mRect = model.getBoundingClientRect();
      return {
        popupWidth: Math.round(pRect.width),
        popupScrollWidth: Math.round(pop.scrollWidth),
        totalWithinPopup: tRect.right <= pRect.right + 1,
        modelWithinPopup: mRect.right <= pRect.right + 1,
        modelUntruncated: model.scrollWidth <= model.clientWidth + 1,
      };
    })()`);
    expect(clipCheck.popupWidth).toBeGreaterThanOrEqual(340);
    expect(clipCheck.popupScrollWidth).toBeLessThanOrEqual(clipCheck.popupWidth + 2);
    expect(clipCheck.totalWithinPopup).toBe(true);
    expect(clipCheck.modelWithinPopup).toBe(true);
    expect(clipCheck.modelUntruncated).toBe(true);

    await captureScreenshot(cdp, 'turn-usage-popover-light.png');

    // Switch to English + Dark mode: verify model name STILL fits untruncated (regression guard for EN 'Provider / Model')
    await setColorMode(cdp, 'dark');
    await cdp.eval(`(() => { localStorage.setItem('bubai-locale.v1', 'en'); })()`);
    await cdp.send('Page.reload');
    await cdp.waitFor(
      () =>
        cdp!.eval<boolean>(`(() => {
          const chip = Array.from(document.querySelectorAll('[data-testid="turn-usage-chip"]'))
            .find((el) => (el.textContent || '').includes('85.9K'));
          if (!chip) return false;
          chip.click();
          return true;
        })()`),
      15_000,
    );
    await cdp.waitFor(
      () => cdp!.eval<boolean>(`Boolean(document.querySelector('[data-testid="turn-usage-popover"]'))`),
      10_000,
    );
    await Bun.sleep(250);
    const enModelCheck = await cdp.eval<{ text: string; untruncated: boolean }>(`(() => {
      const model = document.querySelector('[data-testid="turn-usage-model"]');
      return {
        text: (model?.textContent || '').trim(),
        untruncated: Boolean(model && model.scrollWidth <= model.clientWidth + 1),
      };
    })()`);
    expect(enModelCheck.text).toBe('deepseek-official/deepseek-flash');
    expect(enModelCheck.untruncated).toBe(true);
    await captureScreenshot(cdp, 'turn-usage-popover-dark.png');

    // Verify English Workshop Overview has zero Chinese leak & proper singular '1 turn'
    await cdp.send('Page.navigate', { url: `${mainOrigin}/workshop?installation=${installationId}&plugin=bub.turn-usage` });
    const enOverviewText = await cdp.waitFor(
      () =>
        cdp!.eval<string | null>(`(() => {
          const el = document.querySelector('[data-testid="workshop-turn-usage-bot-stats"]');
          if (!el) return null;
          const aside = el.closest('aside');
          const txt = aside?.textContent || '';
          return txt.includes('DeepSeek Coder') ? txt : null;
        })()`),
      12_000,
    );
    expect(enOverviewText).toContain('1 turn');
    expect(enOverviewText).not.toContain('1 turns');
    expect(enOverviewText).not.toContain('对话用量');
    await cdp.clickElement('[data-testid="workshop-turn-usage-test-btn"]');
    await cdp.waitFor(
      () =>
        cdp!.eval<boolean>(
          `document.querySelectorAll('[data-testid="workshop-test-checks"] [data-state="pass"]').length >= 3`,
        ),
      10_000,
    );
    const enChecksText = await cdp.eval<string>(
      `document.querySelector('[data-testid="workshop-test-checks"]')?.textContent || ''`,
    );
    expect(enChecksText).toContain('2 turns');
    expect(enChecksText).not.toContain('turn(s)');
    await captureScreenshot(cdp, 'workshop-turn-usage-overview-en-dark.png');

    // Restore zh-CN + Light mode and navigate back to channel for Test 3
    await setColorMode(cdp, 'light');
    await cdp.eval(`(() => { localStorage.setItem('bubai-locale.v1', 'zh-CN'); })()`);
    await cdp.send('Page.navigate', { url: `${mainOrigin}/channel/${channelId}` });
    await cdp.waitFor(
      () => cdp!.eval<boolean>(`document.querySelectorAll('[data-testid="turn-usage-chip"]').length === 2`),
      15_000,
    );
    await cdp.eval(`(() => {
      const chip = document.querySelector('[data-testid="turn-usage-chip"]');
      if (chip) chip.click();
    })()`);
    await cdp.waitFor(
      () => cdp!.eval<boolean>(`Boolean(document.querySelector('[data-testid="turn-usage-popover"]'))`),
      8_000,
    );

    // Press Escape -> popover dismisses cleanly
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await cdp.waitFor(
      () => cdp!.eval<boolean>(`!document.querySelector('[data-testid="turn-usage-popover"]')`),
      8_000,
    );
  }, 45_000);

  test('3. Counterexamples: audience=admins hard-strip, selected_bots scope, disable/re-enable, cross-bot PATCH 403', async () => {
    assert.ok(cdp);
    assert.ok(installationId);

    // Counterexample A: Cross-bot PATCH /usage must return 403
    const crossBotPatch = await fetch(`${mainOrigin}/api/bot/messages/${msgAId}/usage`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${botBApiKey}`,
      },
      body: JSON.stringify({ usage: { v: 1, totalTokens: 999, source: 'cli_claude' } }),
    });
    expect(crossBotPatch.status).toBe(403);

    // Counterexample B: Switch audience to 'admins' -> Standard Member HTTP payload strips card.usage!
    const patchAdmins = await fetch(`${mainOrigin}/api/workshop/installations/${installationId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({ config: { audience: 'admins' } }),
    });
    expect(patchAdmins.status).toBe(200);

    const memberMsgsRes = await fetch(`${mainOrigin}/api/channels/${channelId}/messages?limit=20`, {
      headers: { Authorization: `Bearer ${memberToken}` },
    });
    const memberMsgs = (await memberMsgsRes.json()) as { messages: Array<{ id: string; card?: { usage?: unknown } }> };
    expect(memberMsgs.messages.find((m) => m.id === msgAId)?.card?.usage).toBeUndefined();

    const ownerMsgsRes = await fetch(`${mainOrigin}/api/channels/${channelId}/messages?limit=20`, {
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    const ownerMsgs = (await ownerMsgsRes.json()) as { messages: Array<{ id: string; card?: { usage?: { totalTokens?: number } } }> };
    expect(ownerMsgs.messages.find((m) => m.id === msgAId)?.card?.usage?.totalTokens).toBe(85_933);

    // Counterexample C: Scope to selected_bots = [botAId] -> Bot B chip disappears, Bot A remains
    const patchSelected = await fetch(`${mainOrigin}/api/workshop/installations/${installationId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({ config: { audience: 'all', scope: 'selected_bots', botIds: [botAId] } }),
    });
    expect(patchSelected.status).toBe(200);

    await cdp.send('Page.reload');
    const singleChip = await cdp.waitFor(
      () =>
        cdp!.eval<string[] | null>(`(() => {
          const chips = Array.from(document.querySelectorAll('[data-testid="turn-usage-chip"]'));
          if (chips.length !== 1) return null;
          return chips.map((c) => (c.textContent || '').trim());
        })()`),
      15_000,
    );
    expect(singleChip[0]).toContain('85.9K');

    // Counterexample D: Pause plugin -> 0 chips; Re-enable -> 1 chip returns immediately
    await fetch(`${mainOrigin}/api/workshop/installations/${installationId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({ enabled: false }),
    });
    await cdp.waitFor(
      () => cdp!.eval<boolean>(`document.querySelectorAll('[data-testid="turn-usage-chip"]').length === 0`),
      10_000,
    );

    await fetch(`${mainOrigin}/api/workshop/installations/${installationId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({ enabled: true }),
    });
    await cdp.waitFor(
      () => cdp!.eval<boolean>(`document.querySelectorAll('[data-testid="turn-usage-chip"]').length === 1`),
      10_000,
    );
  }, 40_000);
});
