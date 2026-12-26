import { afterAll, beforeAll, describe, test } from 'bun:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BubaiClient } from '../../packages/chat-client/src/index';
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

const AUTH_SECRET = 'e2e-official-llm-gateway-secret-0123456789abcdef0123456789';
const SERVER_CMD = resolveServerCommand();
const WEB_DIST_DIR = path.resolve(import.meta.dirname, '../../apps/web/dist');
const SCREENSHOT_DIR = process.env.OFFICIAL_LLM_E2E_SCREENSHOT_DIR?.trim() || '';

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
  baseUrl: string;
  readLogs: () => string;
  stop: () => Promise<void>;
}

async function startOfficialLlmServer(opts: {
  tempDir: string;
  label: string;
  officialApiKey?: string;
  officialBaseUrl?: string;
}): Promise<StartedServer> {
  const port = reservePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const dataDir = path.join(opts.tempDir, `pglite-${opts.label}`);
  const uploadDir = path.join(opts.tempDir, `uploads-${opts.label}`);
  const logPath = path.join(opts.tempDir, `server-${opts.label}.log`);
  fs.mkdirSync(uploadDir, { recursive: true });

  const proc = spawn(
    'sh',
    ['-c', 'exec "$1" "$2" > "$3" 2>&1', `official-llm-${opts.label}`, SERVER_CMD.command, SERVER_CMD.args[0]!, logPath],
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
        BUBAI_WAITLIST_ENABLED: 'true',
        BUBAI_QUOTA_MODE: 'enforce',
        BUBAI_ASYNC_PUSH: '0',
        BUBAI_OFFICIAL_LLM_API_KEY: opts.officialApiKey ?? '',
        BUBAI_OFFICIAL_LLM_BASE_URL: opts.officialBaseUrl ?? '',
        BUBAI_OFFICIAL_LLM_QUOTA_MODE: 'enforce',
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
    baseUrl,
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

describe('Official DeepSeek LLM Gateway & Desktop Bot E2E (default placeholder turn + real Chrome UI)', () => {
  let tempDir = '';
  let mockDeepSeek: ReturnType<typeof Bun.serve> | undefined;
  let mockUpstreamRequests = 0;
  let officialServer: StartedServer;
  let selfHostServer: StartedServer;

  beforeAll(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bubai-official-llm-e2e-'));
    mockDeepSeek = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname.endsWith('/chat/completions') && req.method === 'POST') {
          mockUpstreamRequests += 1;
          const encoder = new TextEncoder();
          const stream = new ReadableStream<Uint8Array>({
            async start(controller) {
              const frames = [
                { choices: [{ index: 0, delta: { role: 'assistant', content: 'Hello ' }, finish_reason: null }] },
                { choices: [{ index: 0, delta: { content: 'from official DeepSeek!' }, finish_reason: null }] },
                {
                  choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
                  usage: { prompt_tokens: 4200, completion_tokens: 1800, total_tokens: 6000 },
                },
              ];
              for (const frame of frames) {
                controller.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`));
                await Bun.sleep(15);
              }
              controller.enqueue(encoder.encode('data: [DONE]\n\n'));
              controller.close();
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' },
          });
        }
        return new Response('Not Found', { status: 404 });
      },
    });

    officialServer = await startOfficialLlmServer({
      tempDir,
      label: 'official',
      officialApiKey: 'qa-e2e-ds-key',
      officialBaseUrl: mockDeepSeek.url.href.replace(/\/+$/, ''),
    });
    selfHostServer = await startOfficialLlmServer({
      tempDir,
      label: 'selfhost',
      officialApiKey: '',
      officialBaseUrl: '',
    });
  }, 60_000);

  afterAll(async () => {
    await officialServer?.stop();
    await selfHostServer?.stop();
    mockDeepSeek?.stop(true);
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  });

  test('runs default placeholder-running Pi Bot turn (BUBAI_ASYNC_PUSH=0), settles 6K tokens, rejects post-settlement replay & human bypass, and verifies Light/Dark real Chrome UI', async () => {
    // 1. Verify /api/instance capability probe (enabled vs self-host disabled)
    const instEnabled = (await (await fetch(`${officialServer.baseUrl}/api/instance?authOnly=1`)).json()) as {
      officialLlm?: { enabled: boolean; provider: string; defaultModel: string; baseUrl: string };
    };
    assert.equal(instEnabled.officialLlm?.enabled, true);
    assert.equal(instEnabled.officialLlm?.provider, 'bubai');
    assert.equal(instEnabled.officialLlm?.defaultModel, 'bubai-default');
    assert.equal(instEnabled.officialLlm?.baseUrl, '/api/auth/llm/v1');

    const instDisabled = (await (await fetch(`${selfHostServer.baseUrl}/api/instance?authOnly=1`)).json()) as {
      officialLlm?: { enabled: boolean };
    };
    assert.equal(instDisabled.officialLlm?.enabled, false);

    // 2. Register human user and create Free workspace
    const regRes = await registerTestUser(
      officialServer.baseUrl,
      'official-e2e@example.test',
      'Official E2E Owner',
      'e2e-password-123456',
      officialServer.readLogs,
    );
    assert.equal(regRes.status, 200);
    const ownerToken = regRes.headers.get('set-auth-token')!;
    const setCookies = typeof regRes.headers.getSetCookie === 'function' ? regRes.headers.getSetCookie() : [];
    const sessionCookieRaw =
      setCookies.find((c) => c.startsWith('better-auth.session_token=')) ??
      regRes.headers.get('set-cookie') ??
      '';
    const ownerCookie = sessionCookieRaw.split(';')[0]!;
    const regData = (await regRes.json()) as { user: { id: string } };

    const orgRes = await fetch(`${officialServer.baseUrl}/api/auth/organization/create`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ownerToken}`,
        Origin: officialServer.baseUrl,
      },
      body: JSON.stringify({ name: 'Official E2E Studio', slug: 'official-e2e-studio' }),
    });
    assert.equal(orgRes.status, 200);
    const org = (await orgRes.json()) as { id: string };
    const activateRes = await fetch(`${officialServer.baseUrl}/api/auth/organization/set-active`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ownerToken}`,
        Origin: officialServer.baseUrl,
      },
      body: JSON.stringify({ organizationId: org.id }),
    });
    assert.equal(activateRes.status, 200);

    const ownerClient = new BubaiClient({ baseUrl: officialServer.baseUrl, token: ownerToken });
    const boot = await ownerClient.bootstrap(regData.user.id);
    const general = boot.channels[0]!;

    // 3. Provision default-capability Pi Bot (NO async_push!) and connect real /ws/bot gateway
    const provisioned = await ownerClient.provisionAgent({
      externalId: 'pi-official-e2e00001',
      adapterType: 'gateway',
      name: 'BubAI Assistant',
      cliId: 'pi',
      capabilities: ['progress_steps', 'interactive_ask'],
      channelId: general.id,
      issueKey: true,
      keyScope: 'bot',
    });
    assert.ok(provisioned.apiKey?.startsWith('bot_'), 'Expected per-bot API key');
    const botId = provisioned.agent.id;
    const botKey = provisioned.apiKey!;

    const botClient = new BubaiClient({ baseUrl: officialServer.baseUrl, token: botKey });
    let resolveTurn: ((turnId: string) => void) | undefined;
    const turnPromise = new Promise<string>((resolve) => {
      resolveTurn = resolve;
    });

    const gateway = botClient.connectBotGateway({
      agents: [
        {
          id: botId,
          externalId: 'pi-official-e2e00001',
          name: 'BubAI Assistant',
          cliId: 'pi',
          capabilities: ['progress_steps', 'interactive_ask'],
        },
      ],
      onTurnRequested(event) {
        const tid = event.turnId || event.replyTarget.messageId;
        if (tid) resolveTurn?.(tid);
      },
    });

    try {
      await new Promise<void>((resolve, reject) => {
        const deadline = Date.now() + 15_000;
        const poll = async () => {
          while (Date.now() < deadline) {
            const list = await ownerClient.listAgents();
            if (list.agents.some((a) => a.id === botId && a.status === 'online')) {
              resolve();
              return;
            }
            await Bun.sleep(150);
          }
          reject(new Error('Official Pi bot did not come online'));
        };
        void poll();
      });

      // 4. Send real user message over WebSocket mentioning the bot -> receive default placeholder-running turn.requested
      let resolveWsOpen: (() => void) | undefined;
      const wsOpenPromise = new Promise<void>((resolve) => {
        resolveWsOpen = resolve;
      });
      const userWs = ownerClient.connectWebSocket({
        onStateChange(state) {
          if (state === 'open') resolveWsOpen?.();
        },
      });
      await Promise.race([
        wsOpenPromise,
        Bun.sleep(10_000).then(() => {
          throw new Error('User WS did not connect');
        }),
      ]);
      try {
        await userWs.sendMessage({
          messageId: crypto.randomUUID(),
          channelId: general.id,
          senderId: regData.user.id,
          content: '@BubAI Assistant hello from default placeholder turn',
        });
      } finally {
        userWs.close();
      }
      const turnId = await Promise.race([
        turnPromise,
        Bun.sleep(15_000).then(() => {
          throw new Error('Timed out waiting for turn.requested');
        }),
      ]);

      // Counterexample A: human session calling /chat/completions directly -> 403, 0 upstream calls
      const humanDenied = await fetch(`${officialServer.baseUrl}/api/auth/llm/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${ownerToken}`,
          'X-Bubai-Turn-Id': turnId,
        },
        body: JSON.stringify({
          model: 'bubai-default',
          stream: true,
          messages: [{ role: 'user', content: 'bypass attempt' }],
        }),
      });
      assert.equal(humanDenied.status, 403);
      assert.equal(mockUpstreamRequests, 0);

      // 5. Bot calls /api/auth/llm/v1/chat/completions on DEFAULT placeholder turn -> 200 SSE & 6000 tokens settled!
      const llmRes = await fetch(`${officialServer.baseUrl}/api/auth/llm/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${botKey}`,
          'X-Bubai-Turn-Id': turnId,
        },
        body: JSON.stringify({
          model: 'bubai-default',
          stream: true,
          messages: [{ role: 'user', content: 'hello from default placeholder turn' }],
        }),
      });
      assert.equal(llmRes.status, 200, `Expected 200 on default placeholder turn, got ${llmRes.status}: ${await llmRes.clone().text()}`);
      const sseBody = await llmRes.text();
      assert.ok(sseBody.includes('Hello ') && sseBody.includes('from official DeepSeek!'));
      assert.equal(mockUpstreamRequests, 1);

      // Complete the placeholder turn on the server
      await botClient.completeBotTurn(turnId, {
        status: 'completed',
        content: 'Hello from official DeepSeek!',
      });

      // Counterexample B: replaying the same turnId AFTER settlement -> 403 ACTIVE_TURN_REQUIRED, 0 extra upstream calls
      const replayDenied = await fetch(`${officialServer.baseUrl}/api/auth/llm/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${botKey}`,
          'X-Bubai-Turn-Id': turnId,
        },
        body: JSON.stringify({
          model: 'bubai-default',
          stream: true,
          messages: [{ role: 'user', content: 'replay after settlement' }],
        }),
      });
      assert.equal(replayDenied.status, 403);
      assert.equal(mockUpstreamRequests, 1);

      const quotaSnap = await ownerClient.getWorkspaceQuota();
      assert.equal(quotaSnap.limits.maxMembers, 10);
      assert.equal(quotaSnap.usage.members, 2);
      assert.equal(quotaSnap.usage.llmHourly.usedTokens, 6000);
      assert.equal(quotaSnap.usage.llmMonthly.usedTokens, 6000);
    } finally {
      gateway.close();
    }

    // 6. Real Chrome visual & layout verification (Light 1440px Plan & Usage + Dark 390px Local Agents)
    const chromeBin = findChromeBinary();
    assert.ok(chromeBin, 'Chrome binary required for real Chrome E2E verification');
    const profileDir = path.join(tempDir, 'chrome-official-llm');
    let chrome: ChildProcess | undefined;
    let browser: CdpSession | undefined;
    try {
      chrome = spawn(
        chromeBin,
        [
          '--headless=new',
          '--remote-debugging-port=0',
          '--no-first-run',
          '--window-size=1440,900',
          chromeLangArg('en'),
          ...CHROME_NO_KEYCHAIN_ARGS,
          ...CHROME_HEADLESS_ISOLATION_ARGS,
          '--user-data-dir=' + profileDir,
          'about:blank',
        ],
        { stdio: 'ignore' },
      );

      const portFile = path.join(profileDir, 'DevToolsActivePort');
      for (let i = 0; i < 120 && !fs.existsSync(portFile); i += 1) await Bun.sleep(100);
      assert.ok(fs.existsSync(portFile), 'Chrome DevToolsActivePort did not appear');
      const cdpPort = Number(fs.readFileSync(portFile, 'utf8').split('\n')[0]);
      browser = await CdpSession.connect(cdpPort);
      await browser.send('Page.enable');
      await browser.send('Runtime.enable');
      await applyBrowserLocale(browser, 'en');
      await browser.send('Emulation.setDeviceMetricsOverride', {
        width: 1440,
        height: 900,
        deviceScaleFactor: 2,
        mobile: false,
      });

      // Inject mock Tauri internals so Desktop LocalAgentsPanel & DesktopOnboardingWizard can be verified visually
      await browser.send('Page.addScriptToEvaluateOnNewDocument', {
        source: `(() => {
          try { localStorage.setItem('bubai:server_url', ${JSON.stringify(officialServer.baseUrl)}); } catch {}
          const officialBot = {
            id: 'pi-official-e2e00001',
            name: 'BubAI Assistant',
            cli: 'pi',
            cwd: '/Users/alice',
            kind: 'pi',
            origin: 'official-default',
            provider: 'bubai',
            model: 'bubai-default',
            permission: 'workspace-write',
          };
          const codexBot = {
            id: 'direct-codex-1',
            name: 'Code Review',
            cli: 'codex',
            cwd: '/Users/alice/repo',
            permission: 'workspace-write',
          };
          window.__TAURI_INTERNALS__ = {
            invoke: async (cmd, args) => {
              if (cmd === 'auth_save_token' || cmd === 'auth_clear_token') return true;
              if (cmd === 'auth_load_token') return ${JSON.stringify(ownerToken)};
              if (cmd === 'http_fetch') {
                const { url, method, headers, bodyBase64 } = args.req;
                const body = bodyBase64 ? Uint8Array.from(atob(bodyBase64), c => c.charCodeAt(0)) : undefined;
                const response = await fetch(url, { method, headers, body, credentials: 'omit' });
                const bytes = new Uint8Array(await response.arrayBuffer());
                let bin = '';
                for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]);
                return { status: response.status, headers: Array.from(response.headers.entries()), bodyBase64: btoa(bin) };
              }
              if (cmd === 'bridge_start' || cmd === 'bridge_get_status') {
                return { state: 'running', pid: 42424, serverUrl: window.location.origin, lastError: null, restartCount: 0, onlineAgents: 2, logs: [] };
              }
              if (cmd === 'bridge_list_agents') return [officialBot, codexBot];
              if (cmd === 'bridge_discover_cli_bots') return { configPath: '~/.bubai/config.json', cliDaemonRunning: false, cliDaemonPid: null, bots: [] };
              if (cmd === 'bridge_detect_clis') return [];
              if (cmd === 'cli_install_status') return { installed: true, upToDate: true, path: '/usr/local/bin/bub', sidecarPath: '/app/bub', conflictPath: null };
              return null;
            },
            transformCallback: () => 1,
            unregisterCallback: () => {},
          };
        })();`,
      });

      const eqIdx = ownerCookie.indexOf('=');
      await browser.send('Network.setCookie', {
        url: officialServer.baseUrl,
        name: ownerCookie.slice(0, eqIdx),
        value: ownerCookie.slice(eqIdx + 1),
        path: '/',
      });

      // Light 1440px: verify Plan & Usage quota bars (6K/100K hourly + visible non-zero 6K/2M monthly bar!)
      await browser.send('Page.navigate', { url: `${officialServer.baseUrl}/app` });
      await browser.waitFor(
        () => browser!.eval<boolean>(`Boolean(document.querySelector('[data-profile-trigger]'))`),
        20_000,
      );
      // Wait for lazy-loaded Desktop onboarding wizard to finish probing and dismiss it cleanly
      await browser.waitFor(
        () => browser!.eval<boolean>(`Boolean(document.querySelector('[data-onboarding-start-chatting]'))`),
        10_000,
      );
      const onboardAudit = await browser.eval<{ hasReady: boolean; primaryCount: number }>(`(() => ({
        hasReady: Boolean(document.querySelector('[data-onboarding-official-ready]')),
        primaryCount: document.querySelectorAll('[role="dialog"] [data-variant="prominent"]').length,
      }))()`);
      assert.equal(onboardAudit.hasReady, true);
      assert.equal(onboardAudit.primaryCount, 1);
      await browser.clickElement('[data-onboarding-start-chatting]');
      await browser.waitFor(
        () => browser!.eval<boolean>(`!document.querySelector('[data-onboarding-start-chatting]')`),
        5_000,
      );

      await browser.clickElement('[data-profile-trigger]');
      await browser.waitFor(() =>
        browser!.eval<boolean>(`Boolean(document.querySelector('[data-profile-action="settings"]'))`),
      );
      await browser.clickElement('[data-profile-action="settings"]');
      await browser.waitFor(() =>
        browser!.eval<boolean>(`Boolean(document.querySelector('[data-settings-tab="plan"]'))`),
      );
      await browser.clickElement('[data-settings-tab="plan"]');
      await browser.waitFor(() =>
        browser!.eval<boolean>(`Boolean(document.querySelector('[data-quota-row="llm_tokens_monthly"]'))`),
      );
      await Bun.sleep(250);

      const quotaUi = await browser.eval<{
        membersText: string;
        hourlyText: string;
        monthlyText: string;
        hourlyBarWidth: number;
        monthlyBarWidth: number;
        monthlyBarStyleWidth: string;
        overflow: boolean;
      }>(`(() => {
        const row = (k) => document.querySelector('[data-quota-row="' + k + '"]');
        const bar = (k) => row(k)?.querySelector('[role="progressbar"] > div');
        return {
          membersText: (row('members')?.textContent || '').trim(),
          hourlyText: (row('llm_tokens_hourly')?.textContent || '').trim(),
          monthlyText: (row('llm_tokens_monthly')?.textContent || '').trim(),
          hourlyBarWidth: bar('llm_tokens_hourly')?.getBoundingClientRect().width || 0,
          monthlyBarWidth: bar('llm_tokens_monthly')?.getBoundingClientRect().width || 0,
          monthlyBarStyleWidth: bar('llm_tokens_monthly')?.style.width || '',
          overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
        };
      })()`);

      assert.ok(quotaUi.membersText.includes('2 / 10'), `Expected 2 / 10, got ${quotaUi.membersText}`);
      assert.ok(quotaUi.hourlyText.includes('6K / 100K tokens'), `Expected 6K / 100K, got ${quotaUi.hourlyText}`);
      assert.ok(quotaUi.monthlyText.includes('6K / 2M tokens'), `Expected 6K / 2M, got ${quotaUi.monthlyText}`);
      assert.ok(quotaUi.hourlyBarWidth > 5, `Expected visible hourly bar fill, got ${quotaUi.hourlyBarWidth}px`);
      assert.equal(quotaUi.monthlyBarStyleWidth, '2%', 'Expected 2% visible min fill for non-zero 6K/2M monthly usage');
      assert.ok(quotaUi.monthlyBarWidth >= 4, `Expected visible monthly bar fill >= 4px, got ${quotaUi.monthlyBarWidth}px`);
      assert.equal(quotaUi.overflow, false);

      if (SCREENSHOT_DIR) {
        fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
        const shot1 = (await browser.send('Page.captureScreenshot', { format: 'png' })) as { data: string };
        fs.writeFileSync(path.join(SCREENSHOT_DIR, 'official-llm-quota-desktop-light.png'), Buffer.from(shot1.data, 'base64'));
      }

      // Dark 390px Mobile: switch to Local Agents tab + Dark mode -> verify BubAI Assistant is NOT truncated to "B"!
      await browser.waitFor(() =>
        browser!.eval<boolean>(`Boolean(document.querySelector('[data-settings-tab="agents"]'))`),
      );
      await browser.clickElement('[data-settings-tab="agents"]');
      await browser.waitFor(() =>
        browser!.eval<boolean>(`Boolean(document.querySelector('[data-agent-id="pi-official-e2e00001"]'))`),
      );
      await browser.send('Emulation.setEmulatedMedia', {
        features: [{ name: 'prefers-color-scheme', value: 'dark' }],
      });
      await browser.eval(`document.documentElement.setAttribute('data-theme', 'dark')`);
      await browser.send('Emulation.setDeviceMetricsOverride', {
        width: 390,
        height: 844,
        deviceScaleFactor: 2,
        mobile: true,
      });
      await Bun.sleep(250);

      const mobileAgentsUi = await browser.eval<{
        nameText: string;
        nameWidth: number;
        nameScrollWidth: number;
        providerTagText: string;
        providerTagCount: number;
        overflow: boolean;
      }>(`(() => {
        const li = document.querySelector('[data-agent-id="pi-official-e2e00001"]');
        const nameEl = li?.querySelector('[title="BubAI Assistant"]');
        const rect = nameEl?.getBoundingClientRect();
        const tags = Array.from(li?.querySelectorAll('[data-agent-provider-tag]') || []);
        return {
          nameText: (nameEl?.textContent || '').trim(),
          nameWidth: rect?.width || 0,
          nameScrollWidth: nameEl?.scrollWidth || 0,
          providerTagText: (tags[0]?.textContent || '').trim(),
          providerTagCount: tags.length,
          overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
        };
      })()`);

      assert.equal(mobileAgentsUi.nameText, 'BubAI Assistant');
      assert.equal(mobileAgentsUi.providerTagCount, 1);
      assert.ok(mobileAgentsUi.providerTagText.includes('BubAI Official'));
      assert.ok(
        mobileAgentsUi.nameWidth >= 85 && mobileAgentsUi.nameScrollWidth <= mobileAgentsUi.nameWidth + 2,
        `Expected full readable "BubAI Assistant" on 390px mobile (not truncated to "B"), got width=${mobileAgentsUi.nameWidth}px scrollWidth=${mobileAgentsUi.nameScrollWidth}px`,
      );
      assert.equal(mobileAgentsUi.overflow, false);

      if (SCREENSHOT_DIR) {
        const shot2 = (await browser.send('Page.captureScreenshot', { format: 'png' })) as { data: string };
        fs.writeFileSync(path.join(SCREENSHOT_DIR, 'official-llm-local-agents-mobile-dark.png'), Buffer.from(shot2.data, 'base64'));
      }

      assert.equal(browser.consoleErrors.length, 0, `Unexpected Chrome console errors: ${browser.consoleErrors.join('; ')}`);
    } finally {
      browser?.close();
      if (chrome && !chrome.killed) chrome.kill('SIGKILL');
    }
  }, 120_000);
});
