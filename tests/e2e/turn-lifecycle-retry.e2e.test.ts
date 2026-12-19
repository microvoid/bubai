import { expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AUTH_DDL } from '../../packages/auth/src/index';
import { openChatDatabase } from '../../packages/db/src/index';
import {
  BubaiClient,
  type BotTurnRequestedEvent,
  type Message,
} from '../../packages/chat-client/src/index';
import {
  openTurnJournal,
  startRuntimeBridge,
  type LocalRuntimeProvider,
  type TurnContext,
} from '../../packages/bot-adapters/src/transports/gateway/index';
import { TurnLimiter } from '../../packages/bot-adapters/src/core/process/index';
import { seedSanitizedRetryChannel } from '../fixtures/sanitized-bubai-retry-channel';
import { resolveServerCommand } from '../helpers/spawn-server';
import { registerTestUser } from './account-mailbox';
import {
  applyBrowserLocale,
  CHROME_HEADLESS_ISOLATION_ARGS,
  CHROME_NO_KEYCHAIN_ARGS,
  chromeLangArg,
  CdpSession,
  findChromeBinary,
} from './browser-cdp';
import { freePort } from './local-services';

const ROOT = path.resolve(import.meta.dir, '../..');
const WEB_DIST = path.join(ROOT, 'apps/web/dist');
const SERVER_CMD = resolveServerCommand();

async function until<T>(
  read: () => T | undefined | Promise<T | undefined>,
  description: string,
  timeout = 45_000,
  pollMs = 150,
): Promise<T> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await read();
    if (value !== undefined) return value;
    await Bun.sleep(pollMs);
  }
  throw new Error(`Timed out waiting for ${description}`);
}

function startApiServer(
  dataDir: string,
  port: number,
  options?: { idleTimeoutMs?: number; maxDurationMs?: number; serveWebDist?: boolean },
) {
  return Bun.spawn([SERVER_CMD.command, ...SERVER_CMD.args], {
    cwd: dataDir,
    env: {
      ...process.env,
      CLOUDFLARE_ACCOUNT_ID: '',
      CLOUDFLARE_EMAIL_API_TOKEN: '',
      EMAIL_FROM: '',
      DATABASE_URL: '',
      DATA_DIR: dataDir,
      S3_BUCKET: '',
      UPLOAD_DIR: path.join(dataDir, 'uploads'),
      STATIC_DIR: options?.serveWebDist ? WEB_DIST : '',
      PORT: String(port),
      BETTER_AUTH_URL: `http://127.0.0.1:${port}`,
      BUBAI_AUTH_REQUIRED: 'true',
      BUBAI_BOT_TURN_TIMEOUT_MS:
        options?.idleTimeoutMs === undefined ? '' : String(options.idleTimeoutMs),
      BUBAI_BOT_TURN_MAX_DURATION_MS:
        options?.maxDurationMs === undefined ? '' : String(options.maxDurationMs),
      BOTMUX_DISABLED: 'true',
      BUBAI_BOT_TOKEN: '',
      NODE_ENV: 'development',
    },
    stdout: Bun.file(path.join(dataDir, 'server.out')),
    stderr: Bun.file(path.join(dataDir, 'server.err')),
  });
}

async function waitForServer(
  server: ReturnType<typeof startApiServer>,
  baseUrl: string,
  dataDir: string,
) {
  await until(async () => {
    if (server.exitCode !== null) {
      const errLog = fs.existsSync(path.join(dataDir, 'server.err'))
        ? fs.readFileSync(path.join(dataDir, 'server.err'), 'utf8')
        : '';
      throw new Error(`Server exited early (${server.exitCode}): ${errLog}`);
    }
    const ok = await fetch(`${baseUrl}/healthz`).then((r) => r.ok).catch(() => false);
    return ok || undefined;
  }, 'BubAI API server healthz', 75_000);
}

function makeDeliverableSvg(title: string): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360" viewBox="0 0 640 360">
  <rect width="100%" height="100%" fill="#111113"/>
  <text x="320" y="180" fill="#f4f4f6" font-family="system-ui, sans-serif" font-size="22" text-anchor="middle">${title}</text>
</svg>`;
}

test(
  'sanitized #bubai channel E2E: UI retry on 51.4h-old turn survives real 30s reaper via startedAt + bridge activeTurnIds, and server-reaped timeouts recover on late completion + upload',
  async () => {
    if (!fs.existsSync(path.join(WEB_DIST, 'index.html'))) {
      throw new Error(`Missing built web bundle at ${WEB_DIST}; run pnpm --filter @bubai/web build first`);
    }
    const chromeBinary = findChromeBinary();
    if (!chromeBinary) {
      throw new Error('Chrome binary not found; set CHROME_PATH');
    }

    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bubai-retry-lifecycle-e2e-'));
    const bridgeStateDir = path.join(dataDir, 'bridge-state');
    const chromeUserData = path.join(dataDir, 'chrome-profile');
    fs.mkdirSync(bridgeStateDir, { recursive: true });

    const port = freePort();
    const chromePort = freePort();
    const baseUrl = `http://127.0.0.1:${port}`;

    let server: ReturnType<typeof startApiServer> | undefined;
    let chromeProc: ReturnType<typeof Bun.spawn> | undefined;
    let page: CdpSession | undefined;
    let bridge: Awaited<ReturnType<typeof startRuntimeBridge>> | undefined;
    let secondaryGateway: ReturnType<BubaiClient['connectBotGateway']> | undefined;
    let ownerChatWs: ReturnType<BubaiClient['connectWebSocket']> | undefined;

    try {
      // Phase 1: Boot real API to register owner, org, channel, and provisioned bots via real endpoints.
      server = startApiServer(dataDir, port, { serveWebDist: true });
      await waitForServer(server, baseUrl, dataDir);

      const signup = await registerTestUser(
        baseUrl,
        'alex@example.com',
        'Alex',
        'Sanitized-Pass-2026!',
        () => fs.readFileSync(path.join(dataDir, 'server.out'), 'utf8'),
      );
      expect(signup.ok).toBe(true);
      const identity = (await signup.json()) as { token?: string; user: { id: string } };
      const ownerToken = signup.headers.get('set-auth-token') ?? identity.token;
      if (!ownerToken) throw new Error('Missing owner auth token');

      const setCookies = signup.headers.getSetCookie();
      const authHeaders = {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ownerToken}`,
        Origin: baseUrl,
      };
      const orgRes = await fetch(`${baseUrl}/api/auth/organization/create`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ name: 'Demo Workspace', slug: 'demo-workspace' }),
      });
      expect(orgRes.status).toBe(200);
      const { id: orgId } = (await orgRes.json()) as { id: string };
      const activeOrgRes = await fetch(`${baseUrl}/api/auth/organization/set-active`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ organizationId: orgId }),
      });
      expect(activeOrgRes.status).toBe(200);

      const owner = new BubaiClient({ baseUrl, token: ownerToken });
      const { channel } = await owner.createChannel({ name: 'project-main' });
      const lead = await owner.provisionAgent({
        name: 'Lead Bot',
        channelId: channel.id,
        issueKey: true,
      });
      const other = await owner.provisionAgent({
        name: 'Other Bot',
        channelId: channel.id,
        issueKey: true,
      });
      if (!lead.apiKey || !other.apiKey) throw new Error('Bot API keys were not issued');

      // Stop API briefly so we can seed the sanitized 51.4h-old multi-day channel directly in real PGlite.
      server.kill('SIGTERM');
      await server.exited;
      server = undefined;

      const db = await openChatDatabase({
        dataDir,
        databaseUrl: '',
        beforeDdl: AUTH_DDL,
      });
      const seeded = await seedSanitizedRetryChannel(db.prisma, {
        channelId: channel.id,
        humanUserId: identity.user.id,
        agentId: lead.agent.id,
        agentName: lead.agent.name,
      });
      await db.close();

      // Phase 2: Restart real API with short idle/max caps so the real 30s expiration scheduler exercises both!
      // - idleTimeoutMs = 4_000 (4s): proves activeTurnIds keeps an active bridge turn alive even with HTTP heartbeats disabled.
      // - maxDurationMs = 300_000 (5m): far shorter than the 51.4h-old `created_at` of seeded.timedOutMessageId, proving `card.startedAt` is used!
      const serverStartedAt = Date.now();
      server = startApiServer(dataDir, port, {
        idleTimeoutMs: 4_000,
        maxDurationMs: 300_000,
        serveWebDist: true,
      });
      await waitForServer(server, baseUrl, dataDir);

      // Connect real startRuntimeBridge for Lead Bot with fast WS ping (500ms) and HTTP turn heartbeats disabled (0)
      // so ONLY `bot.ping` activeTurnIds protects the running turn across the real 30s reaper sweep!
      let currentTurnMode: 'retry-hold' | 'outage-hold' = 'retry-hold';
      let releaseHeldTurn: (() => void) | undefined;
      const startedTurns: string[] = [];
      let bridgeReady = false;

      const provider: LocalRuntimeProvider = {
        discoverAgents: async () => [
          {
            id: lead.agent.id,
            name: lead.agent.name,
            cliId: 'antigravity',
            capabilities: ['progress_steps'],
          },
        ],
        prepareTurn(event: BotTurnRequestedEvent) {
          return {
            stage: 'direct',
            messageId: event.replyTarget.messageId,
            agentId: event.botId,
            bindingKey: `${event.botId}:${event.channel.id}`,
            startedAt: Date.now(),
            deadline: Date.now() + 300_000,
          };
        },
        async executeTurn(ctx: TurnContext) {
          const turnId = ctx.initial.messageId;
          startedTurns.push(turnId);
          await ctx.progress({
            toolCount: 2,
            steps: [
              { id: 'r1', kind: 'read', label: 'demo-static-serve-plan.md', status: 'done' },
              { id: 'r2', kind: 'shell', label: 'Run full E2E verification', status: 'running' },
            ],
            activeLabel: 'Running end-to-end verification',
          });

          if (currentTurnMode === 'retry-hold') {
            await new Promise<void>((resolve) => {
              releaseHeldTurn = resolve;
              ctx.signal?.addEventListener('abort', () => resolve(), { once: true });
            });
            if (ctx.signal?.aborted) {
              return { status: 'interrupted', content: 'Aborted' };
            }
            if (ctx.files?.output) {
              const svg = makeDeliverableSvg('Retry E2E Verified Deliverable');
              fs.writeFileSync(path.join(ctx.files.output, 'acceptance-demo.svg'), svg, 'utf8');
              ctx.files.artifacts.push({
                path: 'acceptance-demo.svg',
                name: 'acceptance-demo.svg',
                mimeType: 'image/svg+xml',
              });
            }
            return {
              status: 'completed',
              content: '已完成重试验证：51.4 小时前消息未误触发超时，已交付最终验收产物。',
            };
          }

          // outage-hold: stay blocked until bridge stops/aborts to simulate disconnect outage
          await new Promise<void>((resolve) => {
            ctx.signal?.addEventListener('abort', () => resolve(), { once: true });
          });
          return { status: 'interrupted', content: 'Disconnected during outage' };
        },
        stop() {},
      };

      const journal = openTurnJournal(baseUrl, 'e2e-retry', bridgeStateDir);
      bridge = await startRuntimeBridge(
        {
          stateDir: bridgeStateDir,
          limiter: new TurnLimiter(2),
          serverUrl: baseUrl,
          botToken: lead.apiKey,
          gatewayHeartbeatMs: 500,
          turnHeartbeatIntervalMs: 0,
          turnIdleTimeoutMs: 0,
          onReady: () => {
            bridgeReady = true;
          },
        },
        provider,
        journal,
      );
      await until(() => (bridgeReady ? true : undefined), 'real Lead Bot gateway bridge ready', 15_000);

      // Phase 3: Open real headless Chrome (no keychain access!) with real session cookie on the sanitized channel.
      chromeProc = Bun.spawn(
        [
          chromeBinary,
          '--headless=new',
          '--disable-gpu',
          '--no-first-run',
          '--no-sandbox',
          ...CHROME_NO_KEYCHAIN_ARGS,
          ...CHROME_HEADLESS_ISOLATION_ARGS,
          chromeLangArg('en'),
          '--window-size=1440,960',
          `--remote-debugging-port=${chromePort}`,
          `--user-data-dir=${chromeUserData}`,
          'about:blank',
        ],
        { stdout: 'ignore', stderr: 'ignore' },
      );
      page = await CdpSession.connect(chromePort);
      await applyBrowserLocale(page, 'en');
      await page.send('Page.enable');
      await page.send('Runtime.enable');
      for (const rawCookie of setCookies) {
        const pair = rawCookie.split(';')[0] ?? '';
        const eq = pair.indexOf('=');
        if (eq > 0) {
          await page.send('Network.setCookie', {
            url: baseUrl,
            name: pair.slice(0, eq).trim(),
            value: pair.slice(eq + 1).trim(),
            path: '/',
          });
        }
      }

      await page.send('Page.navigate', { url: `${baseUrl}/channel/${channel.id}` });

      // Confirm sanitized multi-day channel rendered: long planning message + 51.4h-old timed-out card + Retry button.
      await until(
        async () => {
          const ready = await page!.eval<boolean>(`(() => {
            const row = document.querySelector('[data-message-id="${seeded.timedOutMessageId}"]');
            const planRow = document.querySelector('[data-message-id="${seeded.longPlanningMessageId}"]');
            const retryBtn = row?.querySelector('[data-retry-agent-turn]');
            return Boolean(row && planRow && retryBtn && row.innerText.includes('等待回复超时') && row.innerText.includes('Timed out'));
          })()`);
          return ready || undefined;
        },
        'sanitized #project-main channel and 51.4h-old timed-out card in real Chrome',
        30_000,
      );

      // === SCENARIO 1: Click real Retry button in Chrome on the 51.4h-old card ===
      await page.eval(`(() => {
        const btn = document.querySelector('[data-message-id="${seeded.timedOutMessageId}"] [data-retry-agent-turn]');
        if (!btn) throw new Error('Retry button not found');
        btn.click();
      })()`);

      await until(
        () => (startedTurns.includes(seeded.timedOutMessageId) ? true : undefined),
        'bridge to receive retried turn dispatch',
        15_000,
      );

      // Wait until strictly past the real 30s BotmuxTurnPollScheduler sweep (30s after serverStartedAt + 4s margin)
      // AND at least 10s since retry started (exceeding idleTimeoutMs=4s!).
      const sweepDeadline = Math.max(serverStartedAt + 34_500, Date.now() + 10_000);
      const waitMs = Math.max(0, sweepDeadline - Date.now());
      if (waitMs > 0) await Bun.sleep(waitMs);

      // Assert both API and live Chrome DOM show the retried card is STILL running (NOT killed as 等待回复超时!).
      const midMessages = (await owner.getChannelMessages(channel.id)).messages;
      const midCard = midMessages.find((m) => m.id === seeded.timedOutMessageId);
      expect(midCard?.card?.status).toBe('running');
      expect(midCard?.content).toBe('');

      const chromeStillRunning = await page.eval<boolean>(`(() => {
        const row = document.querySelector('[data-message-id="${seeded.timedOutMessageId}"]');
        return Boolean(row && !row.innerText.includes('等待回复超时') && !row.innerText.includes('Timed out'));
      })()`);
      expect(chromeStillRunning).toBe(true);

      // Now let the bridge finish and upload acceptance-demo.svg via real POST /api/uploads + completeBotTurn.
      releaseHeldTurn?.();

      await until(
        async () => {
          const settledInChrome = await page!.eval<boolean>(`(() => {
            const row = document.querySelector('[data-message-id="${seeded.timedOutMessageId}"]');
            if (!row) return false;
            const hasImg = Boolean(row.querySelector('img[alt="acceptance-demo.svg"]')) || row.innerHTML.includes('acceptance-demo.svg');
            return (
              row.innerText.includes('已完成重试验证：51.4 小时前消息未误触发超时') &&
              hasImg &&
              !row.innerText.includes('等待回复超时')
            );
          })()`);
          return settledInChrome || undefined;
        },
        'retried turn completion and attachment rendered live in Chrome',
        20_000,
      );

      const afterRetry = (await owner.getChannelMessages(channel.id)).messages.find(
        (m) => m.id === seeded.timedOutMessageId,
      );
      expect(afterRetry?.card?.status).toBe('completed');
      expect(afterRetry?.attachments?.some((a) => a.name === 'acceptance-demo.svg')).toBe(true);

      // === SCENARIO 2: Bridge outage -> server reaps to timeout -> late completion + upload recovers in Chrome ===
      let ownerWsOpen = false;
      ownerChatWs = owner.connectWebSocket({
        userId: identity.user.id,
        onStateChange: (state) => {
          ownerWsOpen = state === 'open';
        },
        onEvent: () => {},
      });
      await until(() => (ownerWsOpen ? true : undefined), 'owner chat WebSocket open', 15_000);

      currentTurnMode = 'outage-hold';
      const countBeforeOutage = startedTurns.length;
      ownerChatWs.send({
        type: 'message.send',
        payload: {
          channelId: channel.id,
          senderId: identity.user.id,
          content: `@${lead.agent.name} 模拟断连后的迟到成果挽回`,
        },
      });

      const outageTurnId = await until(
        () => (startedTurns.length > countBeforeOutage ? startedTurns.at(-1) : undefined),
        'bridge to pick up outage scenario turn',
        15_000,
      );

      // Disconnect bridge completely so server reaper genuinely sees it offline & idle > 4s.
      bridge.stop();
      bridge = undefined;

      // Wait for real 30s expiration scheduler to reap the offline turn to server timeout (`等待回复超时`).
      const reaped = await until<Message>(
        async () => {
          const msgs = (await owner.getChannelMessages(channel.id)).messages;
          return msgs.find(
            (m) => m.id === outageTurnId && m.card?.status === 'timeout',
          );
        },
        'real 30s reaper to expire offline outage turn',
        40_000,
        500,
      );
      expect(reaped.content).toBe('等待回复超时');
      expect((reaped.card as { timedOutBy?: string } | undefined)?.timedOutBy).toBe('server');

      await until(
        async () => {
          const shown = await page!.eval<boolean>(`(() => {
            const row = document.querySelector('[data-message-id="${outageTurnId}"]');
            return Boolean(row && row.innerText.includes('等待回复超时') && row.innerText.includes('Timed out'));
          })()`);
          return shown || undefined;
        },
        'server-reaped timeout rendered in Chrome',
        15_000,
      );

      // Counterexample A: Other Bot cannot upload or complete Lead Bot's timed-out turn (403 Forbidden).
      const leadBotClient = new BubaiClient({ baseUrl, token: lead.apiKey });
      const otherBotClient = new BubaiClient({ baseUrl, token: other.apiKey });
      const makeSvgForm = (filename: string, label: string) => {
        const f = new FormData();
        f.set('file', new File([makeDeliverableSvg(label)], filename, { type: 'image/svg+xml' }));
        return f;
      };
      await expect(
        otherBotClient.uploadFile(makeSvgForm('hijack.svg', 'Hijack'), { turnId: outageTurnId }),
      ).rejects.toThrow('403');
      await expect(
        otherBotClient.completeBotTurn(outageTurnId, {
          status: 'completed',
          content: 'Unauthorized overwrite',
        }),
      ).rejects.toMatchObject({ status: 403 });

      // Owner bot recovers the server-reaped timeout with a fresh deliverable upload + completed reply!
      const recoveredUpload = await leadBotClient.uploadFile(
        makeSvgForm('recovery-artifact.svg', 'Recovered Deliverable'),
        { turnId: outageTurnId },
      );
      expect(recoveredUpload.name).toBe('recovery-artifact.svg');

      const recoveredRes = await leadBotClient.completeBotTurn(outageTurnId, {
        status: 'completed',
        content: '断连恢复后已自动挽回最终交付与附件。',
        attachments: [recoveredUpload],
      });
      expect(recoveredRes.settled).toBe(true);
      expect(recoveredRes.message.card?.status).toBe('completed');

      // Real Chrome updates that exact card live in place from `等待回复超时` -> completed content + attachment!
      await until(
        async () => {
          const updatedInChrome = await page!.eval<boolean>(`(() => {
            const row = document.querySelector('[data-message-id="${outageTurnId}"]');
            if (!row) return false;
            const hasImg = Boolean(row.querySelector('img[alt="recovery-artifact.svg"]')) || row.innerHTML.includes('recovery-artifact.svg');
            return (
              row.innerText.includes('断连恢复后已自动挽回最终交付与附件。') &&
              hasImg &&
              !row.innerText.includes('等待回复超时')
            );
          })()`);
          return updatedInChrome || undefined;
        },
        'late-recovered completion rendered live in Chrome',
        15_000,
      );

      // Counterexample B: Duplicate completion cannot overwrite the already-completed message.
      const dupRes = await leadBotClient.completeBotTurn(outageTurnId, {
        status: 'completed',
        content: 'Duplicate should be ignored',
      });
      expect(dupRes.settled).toBe(false);
      expect(dupRes.message.content).toBe('断连恢复后已自动挽回最终交付与附件。');

      // === SCENARIO 3 (Counterexample C): Explicit agent-settled timeout is NOT overwritten by late completion ===
      let explicitTimeoutTurnId: string | undefined;
      let secondConnected = false;
      secondaryGateway = leadBotClient.connectBotGateway({
        agents: [{ id: lead.agent.id, name: lead.agent.name }],
        onWelcome: () => {
          secondConnected = true;
        },
        onTurnRequested: (evt) => {
          explicitTimeoutTurnId = evt.replyTarget.messageId;
        },
      });
      await until(() => (secondConnected ? true : undefined), 'secondary gateway registration', 15_000);

      ownerChatWs.send({
        type: 'message.send',
        payload: {
          channelId: channel.id,
          senderId: identity.user.id,
          content: `@${lead.agent.name} 测试显式 Agent 超时不误覆盖`,
        },
      });
      const agentTimeoutId = await until(
        () => explicitTimeoutTurnId,
        'third turn dispatched for explicit agent timeout check',
        15_000,
      );

      const agentTimeoutRes = await leadBotClient.completeBotTurn(agentTimeoutId, {
        status: 'timeout',
        content: 'Explicit agent tool timeout',
      });
      expect(agentTimeoutRes.settled).toBe(true);
      expect(agentTimeoutRes.message.card?.status).toBe('timeout');

      await expect(
        leadBotClient.uploadFile(makeSvgForm('blocked.svg', 'Blocked'), { turnId: agentTimeoutId }),
      ).rejects.toThrow('403');
      const lateAfterAgentTimeout = await leadBotClient.completeBotTurn(agentTimeoutId, {
        status: 'completed',
        content: 'Must not overwrite explicit agent timeout',
      });
      expect(lateAfterAgentTimeout.settled).toBe(false);
      expect(lateAfterAgentTimeout.message.card?.status).toBe('timeout');
      expect(lateAfterAgentTimeout.message.content).toBe('Explicit agent tool timeout');
    } finally {
      ownerChatWs?.close();
      secondaryGateway?.close();
      if (bridge) bridge.stop();
      page?.close();
      if (chromeProc) {
        chromeProc.kill('SIGTERM');
        await chromeProc.exited.catch(() => {});
      }
      if (server) {
        server.kill('SIGTERM');
        await server.exited.catch(() => {});
      }
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  },
  180_000,
);
