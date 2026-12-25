import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, it } from 'bun:test';
import {
  BubaiClient,
  type BotTurnRequestedEvent,
} from '../../packages/chat-client/src/index';
import { resolveServerCommand } from '../helpers/spawn-server';
import {
  assertNoSeriousAxeViolations,
  runAxeAudit,
  setColorMode,
  setViewport,
} from './a11y-audit';
import {
  applyBrowserLocale,
  CHROME_HEADLESS_ISOLATION_ARGS,
  CHROME_NO_KEYCHAIN_ARGS,
  chromeLangArg,
  CdpSession,
  findChromeBinary,
} from './browser-cdp';
import { until } from './channel-history-fixture';

const SERVER_CMD = resolveServerCommand();
const WEB_DIST = path.resolve(import.meta.dir, '../../apps/web/dist');
const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'];
const SCREENSHOT_DIR =
  process.env.MENTION_RELAY_SCREENSHOT_DIR ||
  path.resolve(import.meta.dir, 'artifacts/mention-relay-checkpoint');

function findFreePort(): number {
  const listener = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
  const port = listener.port;
  listener.stop();
  return port;
}

async function saveScreenshot(page: CdpSession, filename: string): Promise<string> {
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
  await page.eval(`(async () => {
    await document.fonts.ready;
    const nextPaint = () => new Promise(resolve =>
      requestAnimationFrame(() => requestAnimationFrame(resolve)));
    await nextPaint();
    await Promise.all(document.getAnimations()
      .filter(animation => animation.playState === 'running' &&
        Number.isFinite(animation.effect?.getComputedTiming().endTime))
      .map(animation => animation.finished.catch(() => {})));
    await nextPaint();
  })()`);
  const { data } = (await page.send('Page.captureScreenshot', { format: 'png' })) as { data: string };
  const outPath = path.join(SCREENSHOT_DIR, filename);
  fs.writeFileSync(outPath, Buffer.from(data, 'base64'));
  return outPath;
}

describe('Mention relay checkpoint, per-channel limit, loop guard & continue UI (real server + PGlite + Chrome)', () => {
  let dataDir = '';
  let baseUrl = '';
  let server: ReturnType<typeof Bun.spawn> | undefined;
  let chromeProc: ReturnType<typeof Bun.spawn> | undefined;
  let page: CdpSession | undefined;
  let gwA: ReturnType<BubaiClient['connectBotGateway']> | undefined;
  let gwB: ReturnType<BubaiClient['connectBotGateway']> | undefined;
  let humanWs: ReturnType<BubaiClient['connectWebSocket']> | undefined;

  beforeAll(async () => {
    assert.ok(fs.existsSync(path.join(WEB_DIST, 'index.html')), 'Run pnpm --filter @bubai/web build first');
    const chromeBinary = findChromeBinary();
    assert.ok(chromeBinary, 'Install Chrome or set CHROME_PATH');

    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bubai-mention-relay-e2e-'));
    const port = findFreePort();
    baseUrl = `http://127.0.0.1:${port}`;
    const env = { ...process.env };
    delete env.BUBAI_MAX_AGENT_MENTION_HOPS;
    server = Bun.spawn([SERVER_CMD.command, ...SERVER_CMD.args], {
      cwd: dataDir,
      env: {
        ...env,
        CLOUDFLARE_ACCOUNT_ID: '',
        CLOUDFLARE_EMAIL_API_TOKEN: '',
        EMAIL_FROM: '',
        DATABASE_URL: '',
        DATA_DIR: dataDir,
        STATIC_DIR: WEB_DIST,
        PORT: String(port),
        BETTER_AUTH_URL: baseUrl,
        BUBAI_AUTH_REQUIRED: 'false',
        BOTMUX_DISABLED: 'true',
        BUBAI_BOT_TOKEN: '',
        NODE_ENV: 'development',
      },
      stdout: Bun.file(path.join(dataDir, 'server.out')),
      stderr: Bun.file(path.join(dataDir, 'server.err')),
    });
    await until('test server ready', async () => {
      if (server?.exitCode !== null) {
        throw new Error(fs.readFileSync(path.join(dataDir, 'server.err'), 'utf8'));
      }
      return fetch(`${baseUrl}/healthz`).then((r) => r.ok).catch(() => false);
    }, 60_000);

    const profileDir = path.join(dataDir, 'chrome-profile');
    const portFile = path.join(profileDir, 'DevToolsActivePort');
    chromeProc = Bun.spawn(
      [
        chromeBinary,
        '--headless=new',
        '--disable-gpu',
        '--no-sandbox',
        '--no-first-run',
        '--remote-debugging-port=0',
        chromeLangArg('en'),
        ...CHROME_NO_KEYCHAIN_ARGS,
        ...CHROME_HEADLESS_ISOLATION_ARGS,
        '--disable-dev-shm-usage',
        `--user-data-dir=${profileDir}`,
        '--window-size=1440,900',
        'about:blank',
      ],
      { stdout: 'ignore', stderr: 'ignore' },
    );
    const debugPort = Number(
      await until(
        'Chrome debugging port',
        () => fs.existsSync(portFile) && Number(fs.readFileSync(portFile, 'utf8').split('\n')[0]),
        15_000,
      ),
    );
    page = await CdpSession.connect(debugPort);
    await page.send('Page.enable');
    await applyBrowserLocale(page, 'en');
  }, 90_000);

  afterAll(async () => {
    humanWs?.close();
    gwA?.close();
    gwB?.close();
    if (page) {
      await page.send('Browser.close').catch(() => {});
      page.close();
    }
    if (chromeProc && chromeProc.exitCode === null) {
      chromeProc.kill();
      await chromeProc.exited;
    }
    if (server && server.exitCode === null) {
      server.kill();
      await server.exited;
    }
    if (dataDir) {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('pauses on per-channel limit and loop detection, passes WCAG 2.1 AA, and resumes cleanly on Continue click', async () => {
    const owner = new BubaiClient({ baseUrl });
    const created = await owner.createChannel({ name: 'relay-checkpoint', createdByUserId: 'u-owner' });
    const channelId = created.channel.id;
    assert.equal(created.channel.maxAgentMentionHops, null);

    const botAId = 'bot-relay-dev';
    const botBId = 'bot-relay-win';
    const provA = await owner.provisionAgent({
      agentId: botAId,
      name: 'shuihu-game-dev',
      adapterType: 'gateway',
      capabilities: ['progress_steps'],
      channelId,
      autoReply: false,
      issueKey: true,
      keyScope: 'bot',
    });
    const provB = await owner.provisionAgent({
      agentId: botBId,
      name: 'Astra 6.3 中 win',
      adapterType: 'gateway',
      capabilities: ['progress_steps'],
      channelId,
      autoReply: false,
      issueKey: true,
      keyScope: 'bot',
    });

    const turnsA: BotTurnRequestedEvent[] = [];
    const turnsB: BotTurnRequestedEvent[] = [];
    const botAClient = new BubaiClient({ baseUrl, ...(provA.apiKey?.key ? { botToken: provA.apiKey.key } : {}) });
    const botBClient = new BubaiClient({ baseUrl, ...(provB.apiKey?.key ? { botToken: provB.apiKey.key } : {}) });
    let botAConnected = false;
    let botBConnected = false;

    gwA = botAClient.connectBotGateway({
      agents: [{ id: botAId, name: 'shuihu-game-dev', capabilities: ['progress_steps'] }],
      onWelcome: () => { botAConnected = true; },
      onTurnRequested: (evt) => { turnsA.push(evt); },
    });
    gwB = botBClient.connectBotGateway({
      agents: [{ id: botBId, name: 'Astra 6.3 中 win', capabilities: ['progress_steps'] }],
      onWelcome: () => { botBConnected = true; },
      onTurnRequested: (evt) => { turnsB.push(evt); },
    });
    await until('both gateway bots online', () => botAConnected && botBConnected, 15_000);

    // Open real Chrome directly against the server
    await page!.send('Page.navigate', { url: `${baseUrl}/channel/${channelId}` });
    await until('channel loaded in Chrome', () =>
      page!.eval<boolean>(`Boolean(document.querySelector('[data-message-scroller]'))`),
    20_000);

    // Verify Channel Settings dialog renders Agent relay limit defaulting to 50 rounds
    await setViewport(page!, 1440, 900);
    await setColorMode(page!, 'dark');
    await page!.eval(`document.querySelector('button[aria-label="Channel menu"]')?.click()`);
    await until('channel settings menu item visible', () =>
      page!.eval<boolean>(`Array.from(document.querySelectorAll('[role="menuitem"]')).some((el) => el.textContent?.includes('Channel settings'))`),
    5_000);
    await page!.eval(`(() => {
      const item = Array.from(document.querySelectorAll('[role="menuitem"]')).find((el) => el.textContent?.includes('Channel settings'));
      if (item instanceof HTMLElement) item.click();
    })()`);
    await until('channel relay limit select visible', () =>
      page!.eval<boolean>(`Boolean(document.querySelector('[data-testid="channel-settings-relay-limit"]'))`),
    5_000);
    const settingsRelayText = await page!.eval<string>(
      `document.querySelector('[data-testid="channel-settings-relay-limit"]')?.textContent?.trim() || ''`,
    );
    assert.ok(
      settingsRelayText.includes('50'),
      `Expected default 50 rounds in Channel Settings, got: ${settingsRelayText}`,
    );
    await saveScreenshot(page!, 'desktop-dark-channel-settings.png');
    const settingsAudit = await runAxeAudit(page!, {
      tags: WCAG_TAGS,
      includeSelector: '[role="dialog"]',
    });
    assertNoSeriousAxeViolations(settingsAudit, 'channel-settings dialog dark 1440');
    await page!.eval(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    await until('channel settings dialog closed', () =>
      page!.eval<boolean>(`!document.querySelector('[data-testid="channel-settings-relay-limit"]')`),
    5_000);

    // Lower per-channel relay limit to 2 for deterministic fast E2E checkpoint
    const patched = await owner.updateChannelSettings(channelId, {
      userId: 'u-owner',
      maxAgentMentionHops: 2,
    });
    assert.equal(patched.channel.maxAgentMentionHops, 2);

    // Human starts via WebSocket -> hop 0 (Bot A) -> hop 1 (Bot B) -> hop 2 (Bot A mentions Bot B -> paused!)
    let wsReady = false;
    humanWs = owner.connectWebSocket({
      userId: 'u-owner',
      onStateChange: (state) => {
        if (state === 'open') wsReady = true;
      },
    });
    await until('human ws open', () => wsReady, 10_000);
    await humanWs.sendMessage({
      messageId: crypto.randomUUID(),
      channelId,
      senderId: 'u-owner',
      content: '@shuihu-game-dev start batch 1 evidence',
      attachments: [],
      mentions: [{ id: botAId, role: 'agent', name: 'shuihu-game-dev' }],
    });

    const turnA0 = await until('Bot A hop 0 turn', () => turnsA[0], 10_000);
    await botAClient.completeBotTurn(turnA0.turnId, {
      status: 'completed',
      content: '@Astra 6.3 中 win please collect batch 1 logs',
    });

    const turnB1 = await until('Bot B hop 1 turn', () => turnsB[0], 10_000);
    await botBClient.completeBotTurn(turnB1.turnId, {
      status: 'completed',
      content: '@shuihu-game-dev batch 1 logs collected, ready for batch 2',
    });

    const turnA2 = await until('Bot A hop 2 turn', () => turnsA[1], 10_000);
    await botAClient.completeBotTurn(turnA2.turnId, {
      status: 'completed',
      content: '@Astra 6.3 中 win please collect batch 2 logs',
    });

    // Checkpoint bar appears in real Chrome DOM for hop_limit
    await until('paused bar visible in Chrome', () =>
      page!.eval<boolean>(`Boolean(document.querySelector('[data-testid="mention-relay-paused-bar"][data-pause-reason="hop_limit"]'))`),
    10_000);

    // Bot B was NOT dispatched while paused
    await Bun.sleep(250);
    assert.equal(turnsB.length, 1);

    const barMeta = await page!.eval<{
      text: string;
      reason: string | null;
      limit: string | null;
      overflowX: number;
    }>(`(() => {
      const bar = document.querySelector('[data-testid="mention-relay-paused-bar"]');
      return {
        text: bar?.textContent?.trim() || '',
        reason: bar?.getAttribute('data-pause-reason') || null,
        limit: bar?.getAttribute('data-pause-limit') || null,
        overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      };
    })()`);
    assert.equal(barMeta.reason, 'hop_limit');
    assert.equal(barMeta.limit, '2');
    assert.ok(barMeta.text.includes('@Astra 6.3 中 win'), `Unexpected bar text: ${barMeta.text}`);
    assert.ok(barMeta.overflowX <= 1, `Desktop horizontal overflow: ${barMeta.overflowX}`);

    // Desktop 1440 Dark screenshot + WCAG 2.1 AA audit
    await setViewport(page!, 1440, 900);
    await setColorMode(page!, 'dark');
    await saveScreenshot(page!, 'desktop-dark-paused-bar.png');
    const darkAudit = await runAxeAudit(page!, {
      tags: WCAG_TAGS,
      includeSelector: '[data-testid="mention-relay-paused-bar"]',
    });
    assertNoSeriousAxeViolations(darkAudit, 'mention-relay-paused-bar dark 1440');

    // Mobile 390 Light screenshot + overflow check + WCAG 2.1 AA audit
    await setViewport(page!, 390, 844);
    await setColorMode(page!, 'light');
    await saveScreenshot(page!, 'mobile-light-paused-bar.png');
    const mobileOverflow = await page!.eval<number>(
      `document.documentElement.scrollWidth - document.documentElement.clientWidth`,
    );
    assert.ok(mobileOverflow <= 1, `Mobile horizontal overflow: ${mobileOverflow}`);
    const lightAudit = await runAxeAudit(page!, {
      tags: WCAG_TAGS,
      includeSelector: '[data-testid="mention-relay-paused-bar"]',
    });
    assertNoSeriousAxeViolations(lightAudit, 'mention-relay-paused-bar light 390');

    // Restore desktop viewport and click Continue button
    await setViewport(page!, 1440, 900);
    await page!.eval(`document.querySelector('[data-testid="mention-relay-continue-btn"]')?.click()`);

    // Bot B receives the continued turn over Gateway WS, and paused bar disappears
    const turnBResumed = await until('Bot B resumed turn', () => turnsB[1], 10_000);
    assert.ok(turnBResumed.turnId);
    await until('paused bar cleared after continue', () =>
      page!.eval<boolean>(`!document.querySelector('[data-testid="mention-relay-paused-bar"]')`),
    10_000);

    // Reload Chrome and confirm paused bar stays cleared (IndexedDB + server coherence)
    await page!.send('Page.reload');
    await until('reloaded channel visible', () =>
      page!.eval<boolean>(`Boolean(document.querySelector('[data-message-scroller]'))`),
    15_000);
    await Bun.sleep(300);
    const barAfterReload = await page!.eval<boolean>(
      `Boolean(document.querySelector('[data-testid="mention-relay-paused-bar"]'))`,
    );
    assert.equal(barAfterReload, false);

    // Now reset channel back to default (null -> 50) and prove loop_detected pauses an identical echo loop early
    const resetCh = await owner.updateChannelSettings(channelId, {
      userId: 'u-owner',
      maxAgentMentionHops: null,
    });
    assert.equal(resetCh.channel.maxAgentMentionHops, null);

    // Complete Bot B's resumed turn (hop 0) with identical loop phrase
    await botBClient.completeBotTurn(turnBResumed.turnId, {
      status: 'completed',
      content: '@shuihu-game-dev echo loop check',
    });
    const loopA1 = await until('loop A1', () => turnsA[2], 10_000);
    await botAClient.completeBotTurn(loopA1.turnId, {
      status: 'completed',
      content: '@Astra 6.3 中 win echo loop reply',
    });
    const loopB2 = await until('loop B2', () => turnsB[2], 10_000);
    await botBClient.completeBotTurn(loopB2.turnId, {
      status: 'completed',
      content: '@shuihu-game-dev echo loop check',
    });
    const loopA3 = await until('loop A3', () => turnsA[3], 10_000);
    await botAClient.completeBotTurn(loopA3.turnId, {
      status: 'completed',
      content: '@Astra 6.3 中 win echo loop reply',
    });

    await until('loop_detected paused bar visible', () =>
      page!.eval<boolean>(`Boolean(document.querySelector('[data-testid="mention-relay-paused-bar"][data-pause-reason="loop_detected"]'))`),
    10_000);
    await saveScreenshot(page!, 'desktop-light-loop-detected.png');

    // Verify 390px Light thread drawer passes WCAG 2.1 AA (including thread back button accessible name)
    await setViewport(page!, 390, 844);
    await setColorMode(page!, 'light');
    await page!.eval(`(() => {
      const btn = document.querySelector('[data-message-id] button[aria-label*="Reply in thread" i], [data-message-id] [data-thread-summary]');
      if (btn instanceof HTMLElement) btn.click();
    })()`);
    await until('thread drawer visible at 390px', () =>
      page!.eval<boolean>(`Boolean(document.querySelector('[data-thread-history-frame]'))`),
    5_000);
    const threadA11y = await runAxeAudit(page!, { tags: WCAG_TAGS });
    assertNoSeriousAxeViolations(threadA11y, 'thread drawer full-page light 390');
  }, 90_000);
});
