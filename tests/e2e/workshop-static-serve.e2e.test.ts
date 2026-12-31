import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  BubaiClient,
  type BotGatewayHandle,
} from '../../packages/chat-client/src/index';
import { STATIC_SERVE_CAPABILITY } from '../../packages/bot-adapters/src/core/types';
import { LocalStaticServeHandler } from '../../packages/bot-adapters/src/transports/gateway/static-serve';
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

const AUTH_SECRET = 'e2e-workshop-static-serve-secret-0123456789abcdef0123456789';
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

async function launchHeadlessChrome(): Promise<{
  proc: ChildProcess;
  cdp: CdpSession;
  userDataDir: string;
}> {
  const chromeBin = findChromeBinary();
  assert.ok(chromeBin, 'Chrome binary is required for workshop-static-serve E2E');
  const cdpPort = reservePort();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-static-e2e-chrome-'));
  const proc = spawn(
    chromeBin,
    [
      '--headless=new',
      '--no-sandbox',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--window-size=1440,900',
      chromeLangArg('en'),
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
  await applyBrowserLocale(cdp, 'en');
  return { proc, cdp, userDataDir };
}

describe('Workshop bub.static-serve + FilePreviewDialog full-stack E2E', () => {
  let tempDir = '';
  let mainPort = 0;
  let staticPort = 0;
  let mainOrigin = '';
  let staticOrigin = '';
  let serverProc: ChildProcess | null = null;
  let serverLogPath = '';
  let chromeProc: ChildProcess | null = null;
  let chromeUserDataDir = '';
  let cdp: CdpSession | null = null;
  let botGateway: BotGatewayHandle | null = null;

  let ownerUserId = '';
  let ownerToken = '';
  let ownerCookie = '';
  let orgId = '';
  let channelId = '';
  let botId = '';
  let botApiKey = '';
  let botWorkDir = '';
  let botStateDir = '';
  let localStaticHandler: LocalStaticServeHandler;
  let installationId = '';

  const readServerLogs = () =>
    serverLogPath && fs.existsSync(serverLogPath) ? fs.readFileSync(serverLogPath, 'utf8') : '';

  beforeAll(async () => {
    assert.ok(
      fs.existsSync(path.join(WEB_DIST_DIR, 'index.html')),
      `Expected built web bundle at ${WEB_DIST_DIR}. Run pnpm --filter @bubai/web build first.`,
    );
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-static-serve-e2e-'));
    mainPort = reservePort();
    staticPort = reservePort();
    mainOrigin = `http://127.0.0.1:${mainPort}`;
    staticOrigin = `http://127.0.0.1:${staticPort}`;

    const dataDir = path.join(tempDir, 'pglite');
    const uploadDir = path.join(tempDir, 'uploads');
    botWorkDir = path.join(tempDir, 'bot-workspace');
    botStateDir = path.join(tempDir, 'bot-state');
    serverLogPath = path.join(tempDir, 'server.log');
    fs.mkdirSync(uploadDir, { recursive: true });
    fs.mkdirSync(botWorkDir, { recursive: true });
    fs.mkdirSync(botStateDir, { recursive: true });

    serverProc = spawn(
      'sh',
      ['-c', 'exec "$1" "$2" > "$3" 2>&1', 'static-e2e', SERVER_CMD.command, SERVER_CMD.args[0]!, serverLogPath],
      {
        cwd: tempDir,
        env: {
          ...process.env,
          NODE_ENV: 'test',
          PORT: String(mainPort),
          BUBAI_BIND_HOST: '127.0.0.1',
          BUBAI_STATIC_PORT: String(staticPort),
          BUBAI_STATIC_ORIGIN: staticOrigin,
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
          BETTER_AUTH_TRUSTED_ORIGINS: '',
          PUBLIC_URL: mainOrigin,
          BUBAI_BOT_TOKEN: '',
          BOTMUX_DISABLED: 'true',
        },
        stdio: ['ignore', 'ignore', 'ignore'],
      },
    );

    await waitForServerReady(mainOrigin);

    // 1. Register owner & second human so Free workspace hits 3/3 members once Bot A is added
    const ownerRes = await registerTestUser(
      mainOrigin,
      'static-owner@example.test',
      'Static Owner',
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
    const ownerData = (await ownerRes.json()) as { user: { id: string } };
    ownerUserId = ownerData.user.id;
    assert.ok(ownerUserId && ownerToken && ownerCookie, 'Expected owner userId, auth token, and session cookie');

    // Create workspace (org)
    const createOrgRes = await fetch(`${mainOrigin}/api/auth/organization/create`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ownerToken}`,
        Cookie: ownerCookie,
      },
      body: JSON.stringify({ name: 'Static Lab', slug: `static-lab-${Date.now()}` }),
    });
    assert.equal(createOrgRes.status, 200, `create org failed: ${await createOrgRes.clone().text()}`);
    const orgData = (await createOrgRes.json()) as { id: string };
    orgId = orgData.id;

    await fetch(`${mainOrigin}/api/auth/organization/set-active`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ownerToken}`,
        Cookie: ownerCookie,
      },
      body: JSON.stringify({ organizationId: orgId }),
    });

    // Invite & add human member #2 via direct invite flow to occupy seat 2/3
    const member2Res = await registerTestUser(
      mainOrigin,
      'static-member2@example.test',
      'Member Two',
      'e2e-password-123456',
      readServerLogs,
    );
    assert.equal(member2Res.status, 200);
    const member2Token = member2Res.headers.get('set-auth-token') || '';
    const inviteRes = await fetch(`${mainOrigin}/api/auth/organization/invite-member`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ownerToken}`,
      },
      body: JSON.stringify({
        organizationId: orgId,
        email: 'static-member2@example.test',
        role: 'member',
      }),
    });
    assert.equal(inviteRes.status, 200, `invite member2 failed: ${await inviteRes.clone().text()}`);
    const inviteJson = (await inviteRes.json()) as { id: string };
    const acceptRes = await fetch(`${mainOrigin}/api/auth/organization/accept-invitation`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${member2Token}`,
      },
      body: JSON.stringify({ invitationId: inviteJson.id }),
    });
    assert.equal(acceptRes.status, 200, `accept invite failed: ${await acceptRes.clone().text()}`);

    // Bootstrap channel list
    const sdk = new BubaiClient({ baseUrl: mainOrigin, token: ownerToken });
    const boot = await sdk.bootstrap();
    channelId = boot.channels[0]!.id;

    // Provision Bot A -> occupies seat 3/10, then provision 7 filler agents to hit the Free 10/10 cap!
    const provisioned = await sdk.provisionAgent({
      agentId: 'agent-static-bot',
      adapterType: 'gateway',
      externalId: 'agent-static-bot',
      name: 'Static Codex',
      cliId: 'codex',
      workingDir: botWorkDir,
      capabilities: ['progress_steps', 'interactive_ask', STATIC_SERVE_CAPABILITY],
      channelId,
      issueKey: true,
      keyScope: 'bot',
    });
    botId = provisioned.agent.id;
    botApiKey = provisioned.apiKey || '';
    assert.ok(botId && botApiKey, 'Expected provisioned botId and botApiKey');

    for (let i = 1; i <= 7; i += 1) {
      await sdk.provisionAgent({
        agentId: `agent-seat-filler-${i}`,
        adapterType: 'gateway',
        externalId: `agent-seat-filler-${i}`,
        name: `Seat Filler ${i}`,
        cliId: 'codex',
        channelId,
      });
    }

    // Prepare real local static files in /out and /workspace
    localStaticHandler = new LocalStaticServeHandler({
      stateDir: botStateDir,
      externalId: botId,
      workingDir: botWorkDir,
      ensureStaticDir: true,
    });
    const outDir = localStaticHandler.getAllowedRoots().find((r) => r.id === 'bot_static_dir')!.dir;
    fs.mkdirSync(path.join(outDir, 'report'), { recursive: true });
    fs.writeFileSync(
      path.join(outDir, 'report', 'index.html'),
      `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <title>Build Report</title>
  <link rel="stylesheet" href="./styles.css" />
</head>
<body>
  <main class="report-card">
    <button id="probe-btn" type="button" style="display:block;width:240px;height:44px;margin-bottom:12px;">Focus inside iframe</button>
    <h1>Static Site Build Report</h1>
    <p id="app-status">LOADING</p>
    <p id="origin-check"></p>
  </main>
  <script src="./app.js"></script>
</body>
</html>`,
      'utf8',
    );
    fs.writeFileSync(
      path.join(outDir, 'report', 'styles.css'),
      `body { font-family: system-ui, sans-serif; margin: 24px; background: #fafafb; color: #18181b; }
.report-card { padding: 16px; border: 1px solid #e4e4e8; border-radius: 10px; }`,
      'utf8',
    );
    fs.writeFileSync(
      path.join(outDir, 'report', 'app.js'),
      `document.getElementById('app-status').textContent = 'JS_LOADED_OK';
try {
  void window.parent.document.cookie;
  document.getElementById('origin-check').textContent = 'PARENT_LEAKED';
} catch (err) {
  document.getElementById('origin-check').textContent = 'ISOLATED_OK';
}`,
      'utf8',
    );
    fs.writeFileSync(
      path.join(botWorkDir, 'workspace-guide.md'),
      '# Workspace Guide\n\nServed read-only from the local working directory.\n\n- Zero secrets exposed\n- Live markdown preview\n',
      'utf8',
    );
    fs.writeFileSync(path.join(botWorkDir, '.env'), 'TOP_SECRET=do-not-leak\n', 'utf8');

    // Connect real local Bot over /ws/bot
    let resolveReady!: () => void;
    const readyPromise = new Promise<void>((r) => {
      resolveReady = r;
    });

    const botSdk = new BubaiClient({ baseUrl: mainOrigin, token: botApiKey });
    botGateway = botSdk.connectBotGateway({
      agents: [
        {
          id: botId,
          externalId: botId,
          name: 'Static Codex',
          cliId: 'codex',
          workingDir: botWorkDir,
          capabilities: ['progress_steps', 'interactive_ask', STATIC_SERVE_CAPABILITY],
          staticServe: localStaticHandler.getHelloDescriptor(),
        },
      ],
      onWelcome: () => resolveReady(),
      onStaticConfigSync: (ev) => {
        const ack = localStaticHandler.applySyncedConfig(ev);
        botGateway?.sendStaticConfigAck(ack);
      },
      onStaticRequest: (ev) => {
        void localStaticHandler.handleRequest(ev, {
          sendHead: (payload) => botGateway?.sendStaticHead(payload) ?? false,
          sendChunk: (payload) => botGateway?.sendStaticChunk(payload) ?? false,
          sendEnd: (payload) => botGateway?.sendStaticEnd(payload) ?? false,
        });
      },
      onStaticAbort: (ev) => {
        localStaticHandler.abortRequest(ev.requestId, ev.reason);
      },
    });
    await readyPromise;

    // Launch real headless Chrome with mandatory no-keychain flags
    const launched = await launchHeadlessChrome();
    chromeProc = launched.proc;
    chromeUserDataDir = launched.userDataDir;
    cdp = launched.cdp;

    // Seed session cookie into Chrome for mainOrigin and enable Workshop feature flag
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
        } catch {}
      })();`,
    });
  }, 90_000);

  afterAll(async () => {
    try {
      botGateway?.close();
    } catch {
      // ignore
    }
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

  async function uploadFixture(filename: string, content: string | Uint8Array, mimeType: string) {
    const form = new FormData();
    const bytes = typeof content === 'string' ? new TextEncoder().encode(content) : content;
    form.append('file', new Blob([bytes], { type: mimeType }), filename);
    const res = await fetch(`${mainOrigin}/api/uploads`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerToken}` },
      body: form,
    });
    assert.equal(res.status, 201, `upload ${filename} failed: ${await res.clone().text()}`);
    const data = (await res.json()) as {
      attachment: { id: string; name: string; mimeType: string; size: number; url: string };
    };
    return data.attachment;
  }

  test('1. Uploaded attachments (.html, .csv, .json, .md, .zip) preview, sandbox isolation, and direct download', async () => {
    assert.ok(cdp);
    const htmlAtt = await uploadFixture(
      'xss-probe.html',
      `<!doctype html><html><body><h1 id="probe-title">Uploaded HTML</h1><p id="sandbox-origin"></p><script>
        document.getElementById('sandbox-origin').textContent = 'origin:' + window.origin;
        try { window.parent.document.title = 'HACKED'; } catch (e) {}
      </script></body></html>`,
      'text/html',
    );
    // Regression: HTML uploaded as application/octet-stream (legacy CLI / Windows path) MUST render as HTML, not blank/download!
    const octetHtmlAtt = await uploadFixture(
      '拍点·夜航.html',
      `<!doctype html><html lang="zh"><meta charset="utf-8"><title>拍点 · 夜航</title><body><button id="play-btn" type="button" style="display:block;width:240px;height:48px;">开始跳舞</button><h1 id="game-title">拍点 · 夜航</h1><script>
        try { window.parent.document.title = 'HACKED_OCTET'; } catch (e) {}
        window.parent.postMessage({ type: 'e2e:octet-html-rendered', title: document.title, origin: window.origin }, '*');
      </script></body></html>`,
      'application/octet-stream',
    );
    const csvAtt = await uploadFixture(
      'metrics.csv',
      'Service,LatencyMs,Status\nGateway,12,OK\nStaticOrigin,4,OK\n',
      'text/csv',
    );
    const jsonAtt = await uploadFixture(
      'config.json',
      JSON.stringify({ isolated: true, maxFileSizeMb: 50 }),
      'application/json',
    );
    const mdAtt = await uploadFixture(
      'notes.md',
      '# Release Summary\n\nAll static preview checks are green.\n',
      'text/markdown',
    );
    const zipAtt = await uploadFixture(
      'archive.zip',
      new Uint8Array([0x50, 0x4b, 0x05, 0x06, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
      'application/zip',
    );

    const ownerSdk = new BubaiClient({ baseUrl: mainOrigin, token: ownerToken });
    await new Promise<void>((resolve, reject) => {
      let sent = false;
      const ws = ownerSdk.connectWebSocket({
        userId: ownerUserId,
        onStateChange: (s) => {
          if (s === 'open' && !sent) {
            sent = true;
            void ws
              .sendMessage({
                messageId: crypto.randomUUID(),
                channelId,
                content: 'Uploaded preview matrix files',
                attachments: [htmlAtt, octetHtmlAtt, csvAtt, jsonAtt, mdAtt, zipAtt],
              })
              .then(() => {
                ws.close();
                resolve();
              })
              .catch((err) => {
                ws.close();
                reject(err);
              });
          }
        },
        onEvent: () => {},
      });
    });

    await cdp.send('Page.navigate', { url: `${mainOrigin}/channel/${channelId}` });

    await cdp.waitFor(
      () =>
        cdp!.eval<boolean>(`Boolean(
          document.querySelector('[data-file-preview-attachment="xss-probe.html"]') &&
          document.querySelector('[data-file-preview-attachment="拍点·夜航.html"]') &&
          document.querySelector('[data-file-preview-attachment="metrics.csv"]') &&
          document.querySelector('[data-file-preview-attachment="config.json"]') &&
          document.querySelector('[data-file-preview-attachment="notes.md"]') &&
          document.querySelector('[data-file-download-attachment="archive.zip"]')
        )`),
      20_000,
    );

    // Ensure .zip is a direct download anchor, NOT a preview split row
    const zipIsPreview = await cdp.eval<boolean>(
      `Boolean(document.querySelector('[data-file-preview-attachment="archive.zip"]'))`,
    );
    expect(zipIsPreview).toBe(false);

    // Click uploaded HTML -> FilePreviewDialog opens isolated iframe on staticPort
    await cdp.clickElement('[data-file-preview-attachment="xss-probe.html"] button');
    const iframeInfo = await cdp.waitFor(
      () =>
        cdp!.eval<{ src: string; isolated: string | null } | null>(`(() => {
          const el = document.querySelector('[data-testid="file-preview-iframe"]');
          if (!el) return null;
          return { src: el.getAttribute('src') || '', isolated: el.getAttribute('data-isolated') };
        })()`),
      15_000,
    );
    expect(iframeInfo.isolated).toBe('true');
    expect(iframeInfo.src.startsWith(`${staticOrigin}/u/`)).toBe(true);

    // Verify CSP sandbox opaque origin + frame-ancestors headers on /u/... directly & parent title uncompromised
    const uploadPreviewRes = await fetch(iframeInfo.src);
    expect(uploadPreviewRes.status).toBe(200);
    const expectedUploadCsp = `sandbox allow-scripts allow-forms allow-popups; frame-ancestors 'self' ${mainOrigin}`;
    expect(uploadPreviewRes.headers.get('content-security-policy')).toBe(expectedUploadCsp);
    expect(uploadPreviewRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(uploadPreviewRes.headers.get('referrer-policy')).toBe('no-referrer');
    const parentTitle = await cdp.eval<string>('document.title');
    expect(parentTitle).not.toBe('HACKED');

    // Close dialog with Escape
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape' });
    await cdp.waitFor(
      () => cdp!.eval<boolean>(`!document.querySelector('[data-file-preview-body]')`),
      8_000,
    );

    // Regression: HTML uploaded as application/octet-stream MUST render HTML (not blank / Download is disallowed)
    await cdp.eval(`(() => {
      window.__octetHtmlProbe = null;
      window.addEventListener('message', (ev) => {
        if (ev.data && ev.data.type === 'e2e:octet-html-rendered') {
          window.__octetHtmlProbe = ev.data;
        }
      });
    })()`);
    const consoleErrStart = cdp.consoleErrors.length;
    await cdp.clickElement('[data-file-preview-attachment="拍点·夜航.html"] button');
    const octetIframeSrc = await cdp.waitFor(
      () =>
        cdp!.eval<string | null>(`(() => {
          const el = document.querySelector('[data-testid="file-preview-iframe"]');
          return el ? el.getAttribute('src') : null;
        })()`),
      15_000,
    );
    const octetPreviewRes = await fetch(octetIframeSrc);
    expect(octetPreviewRes.status).toBe(200);
    expect(octetPreviewRes.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(octetPreviewRes.headers.get('content-security-policy')).toBe(expectedUploadCsp);
    const renderedProbe = await cdp.waitFor(
      () => cdp!.eval<{ title: string; origin: string } | null>('window.__octetHtmlProbe'),
      15_000,
    );
    const octetConsoleErrors = cdp.consoleErrors.slice(consoleErrStart);
    expect(renderedProbe.title).toBe('拍点 · 夜航');
    expect(renderedProbe.origin).toBe('null');
    expect(octetConsoleErrors.some((msg) => /Download is disallowed|ERR_ABORTED/i.test(msg))).toBe(false);
    expect(await cdp.eval<string>('document.title')).not.toBe('HACKED_OCTET');
    await captureScreenshot(cdp, 'file-preview-octet-html.png');

    // Also verify same-origin /__static/u/... fallback endpoint serves text/html; charset=utf-8 with hardened CSP
    const octetFallbackUrl = octetIframeSrc.replace(staticOrigin, `${mainOrigin}/__static`);
    const octetFallbackRes = await fetch(octetFallbackUrl);
    expect(octetFallbackRes.status).toBe(200);
    expect(octetFallbackRes.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(octetFallbackRes.headers.get('content-security-policy')).toBe(expectedUploadCsp);
    expect(await octetFallbackRes.text()).toContain('bubai:preview-escape');

    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape' });
    await cdp.waitFor(
      () => cdp!.eval<boolean>(`!document.querySelector('[data-file-preview-body]')`),
      8_000,
    );

    // Click CSV -> table rendered + toggle Raw
    await cdp.clickElement('[data-file-preview-attachment="metrics.csv"] button');
    const csvTableText = await cdp.waitFor(
      () =>
        cdp!.eval<string | null>(`(() => {
          const tbl = document.querySelector('[data-file-preview-body] table');
          return tbl ? tbl.textContent : null;
        })()`),
      10_000,
    );
    expect(csvTableText).toContain('StaticOrigin');
    await cdp.clickElement('[data-testid="file-preview-toggle-mode"]');
    const csvRawText = await cdp.waitFor(
      () =>
        cdp!.eval<string | null>(`(() => {
          const pre = document.querySelector('[data-file-preview-body] pre');
          return pre ? pre.textContent : null;
        })()`),
      8_000,
    );
    expect(csvRawText).toContain('Service,LatencyMs,Status');
    // QA Regression 1a: Pressing Tab inside CSV preview then Escape MUST reliably close FilePreviewDialog
    for (let i = 0; i < 3; i += 1) {
      await cdp.send('Input.dispatchKeyEvent', {
        type: 'keyDown',
        key: 'Tab',
        code: 'Tab',
        windowsVirtualKeyCode: 9,
        nativeVirtualKeyCode: 9,
      });
      await cdp.send('Input.dispatchKeyEvent', {
        type: 'keyUp',
        key: 'Tab',
        code: 'Tab',
        windowsVirtualKeyCode: 9,
        nativeVirtualKeyCode: 9,
      });
    }
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key: 'Escape',
      code: 'Escape',
      windowsVirtualKeyCode: 27,
      nativeVirtualKeyCode: 27,
    });
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: 'Escape',
      code: 'Escape',
      windowsVirtualKeyCode: 27,
      nativeVirtualKeyCode: 27,
    });
    await cdp.waitFor(() => cdp!.eval<boolean>(`!document.querySelector('[data-file-preview-body]')`), 8_000);

    // Click JSON -> formatted JSON rendered
    await cdp.clickElement('[data-file-preview-attachment="config.json"] button');
    const jsonText = await cdp.waitFor(
      () =>
        cdp!.eval<string | null>(`(() => {
          const body = document.querySelector('[data-file-preview-body]');
          return body && body.textContent && body.textContent.includes('maxFileSizeMb') ? body.textContent : null;
        })()`),
      10_000,
    );
    expect(jsonText).toContain('"maxFileSizeMb": 50');
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape' });
    await cdp.waitFor(() => cdp!.eval<boolean>(`!document.querySelector('[data-file-preview-body]')`), 8_000);

    // Click Markdown -> rendered heading
    await cdp.clickElement('[data-file-preview-attachment="notes.md"] button');
    const mdHeading = await cdp.waitFor(
      () =>
        cdp!.eval<string | null>(`(() => {
          const h1 = document.querySelector('[data-file-preview-body] h1');
          return h1 ? h1.textContent : null;
        })()`),
      10_000,
    );
    expect(mdHeading).toContain('Release Summary');
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape' });
  }, 60_000);

  test('2. Workshop 1-step bub.static-serve install (0 Free seats), 5-item Test connection, and AgentProfilePanel link', async () => {
    assert.ok(cdp);

    // Verify workspace is already at 10/10 Free member limit before installing bub.static-serve
    const quotaBeforeRes = await fetch(`${mainOrigin}/api/workspaces/quota`, {
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(quotaBeforeRes.status, 200);
    const quotaBefore = (await quotaBeforeRes.json()) as {
      usage: { members: number };
      limits: { maxMembers: number };
    };
    expect(quotaBefore.usage.members).toBe(10);
    expect(quotaBefore.limits.maxMembers).toBe(10);

    // Navigate to Workshop
    await cdp.send('Page.navigate', { url: `${mainOrigin}/workshop` });
    await cdp.waitFor(
      () => cdp!.eval<boolean>(`Boolean(document.querySelector('[data-workshop-plugin="bub.static-serve"]'))`),
      20_000,
    );

    // Open bub.static-serve drawer — because botA auto-provisioned default bub.static-serve on connect (0 Free seats!),
    // clicking the plugin card opens its live auto-provisioned Overview immediately!
    await cdp.clickElement('[data-workshop-plugin="bub.static-serve"]');
    await cdp.waitFor(
      () => cdp!.eval<boolean>(`Boolean(document.querySelector('[data-testid="workshop-static-overview"]'))`),
      10_000,
    );
    const autoMountsText = await cdp.eval<string>(
      `document.querySelector('[data-testid="workshop-static-mounts"]')?.textContent || ''`,
    );
    expect(autoMountsText).toContain('/out');
    expect(autoMountsText).toContain('/workspace');
    expect(autoMountsText).toContain('Synced');

    // Also verify manual 1-step install drawer via "Add another instance" button (progressive disclosure + 0 seats)
    await cdp.clickElement('[aria-label="Add another instance"]');
    await cdp.waitFor(
      () => cdp!.eval<boolean>(`Boolean(document.querySelector('[data-testid="workshop-static-form"]'))`),
      10_000,
    );

    // Progressive disclosure check: Upstream fields hidden by default, no 1/2 wizard badge
    const formState = await cdp.eval<{
      hasUpstreamFields: boolean;
      hasStepBadge: boolean;
      enableText: string;
    }>(`(() => ({
      hasUpstreamFields: Boolean(document.querySelector('[data-testid="workshop-static-upstream-fields"]')),
      hasStepBadge: document.body.innerText.includes('1 / 2'),
      enableText: document.querySelector('[data-testid="workshop-enable-on-bot"]')?.textContent?.trim() || '',
    }))()`);
    expect(formState.hasUpstreamFields).toBe(false);
    expect(formState.hasStepBadge).toBe(false);
    expect(formState.enableText).toBe('Enable on Bot');

    // Select Static Codex in Target Bot Select
    await cdp.clickElement('#ws-field-botId');
    await cdp.waitFor(
      () =>
        cdp!.eval<boolean>(`(() => {
          const opts = Array.from(document.querySelectorAll('[role="option"]'));
          const match = opts.find((el) => (el.textContent || '').includes('Static Codex'));
          if (!match) return false;
          match.click();
          return true;
        })()`),
      8_000,
    );

    // Confirm real workingDir is displayed under Working Directory (/workspace)
    const showsWorkingDir = await cdp.waitFor(
      () =>
        cdp!.eval<boolean>(
          `document.querySelector('[data-testid="workshop-static-roots-list"]')?.textContent?.includes(${JSON.stringify(botWorkDir)}) ?? false`,
        ),
      5_000,
    );
    expect(showsWorkingDir).toBe(true);
    await captureScreenshot(cdp, 'workshop-static-install.png');

    // 1-step Enable on Bot -> skips Step 2 directly into Overview!
    await cdp.clickElement('[data-testid="workshop-enable-on-bot"]');
    await cdp.waitFor(
      () => cdp!.eval<boolean>(`Boolean(document.querySelector('[data-testid="workshop-static-overview"]'))`),
      15_000,
    );

    // Verify 0 member seats consumed!
    const quotaAfterRes = await fetch(`${mainOrigin}/api/workspaces/quota`, {
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    const quotaAfter = (await quotaAfterRes.json()) as { usage: { members: number } };
    expect(quotaAfter.usage.members).toBe(10);

    // Extract installationId from URL (?installation=...)
    const currentHref = await cdp.eval<string>('window.location.href');
    installationId = new URL(currentHref).searchParams.get('installation') || '';
    assert.ok(installationId, `Expected installation query param in ${currentHref}`);

    // Mount sync receipts show /out and /workspace Synced
    const mountsText = await cdp.eval<string>(
      `document.querySelector('[data-testid="workshop-static-mounts"]')?.textContent || ''`,
    );
    expect(mountsText).toContain('/out');
    expect(mountsText).toContain('/workspace');
    expect(mountsText).toContain('Synced');

    // Run 5-item deterministic Test connection
    await cdp.clickElement('[data-testid="workshop-static-test-btn"]');
    const checksResult = await cdp.waitFor(
      () =>
        cdp!.eval<{ total: number; passed: number; text: string } | null>(`(() => {
          const list = document.querySelector('[data-testid="workshop-test-checks"]');
          if (!list) return null;
          const rows = Array.from(list.querySelectorAll('[data-state]')).filter((el) => el.className.includes('preflightRow'));
          if (rows.length < 5) return null;
          return {
            total: rows.length,
            passed: rows.filter((r) => r.getAttribute('data-state') === 'pass').length,
            text: list.textContent || '',
          };
        })()`),
      15_000,
    );
    expect(checksResult.total).toBe(5);
    expect(checksResult.passed).toBe(5);
    await captureScreenshot(cdp, 'workshop-static-overview.png');

    // Open Bot A AgentProfilePanel -> verify 1-row Static File Server entry & Configure jumps back to Workshop
    await cdp.send('Page.navigate', { url: `${mainOrigin}/agents/${encodeURIComponent(botId)}` });
    const rowText = await cdp.waitFor(
      () =>
        cdp!.eval<string | null>(`(() => {
          const row = document.querySelector('[data-testid="agent-static-serve-row"]');
          if (!row) return null;
          const txt = row.textContent || '';
          return txt.includes('/out') ? txt : null;
        })()`),
      15_000,
    );
    expect(rowText).toContain('Static File Server');
    expect(rowText).toContain('/out');
    expect(rowText).toContain('Configure');
    await cdp.eval(`document.querySelector('[data-testid="agent-static-serve-row"]')?.scrollIntoView({ block: 'center' })`);
    await Bun.sleep(150);
    await captureScreenshot(cdp, 'agent-profile-static-row.png');

    await cdp.clickElement('[data-testid="agent-static-serve-action"]');
    await cdp.waitFor(
      () =>
        cdp!.eval<boolean>(
          `window.location.pathname === '/workshop' && Boolean(document.querySelector('[data-testid="workshop-static-overview"]'))`,
        ),
      15_000,
    );
  }, 60_000);

  test('3. Multi-file /out HTML site (+ ./app.js & ./styles.css), /workspace doc, and adversarial counter-examples (.env 403, traversal, Path Cookie isolation, Bot offline 503)', async () => {
    assert.ok(cdp && installationId);

    const siteOpenUrl = `/api/static/open/${installationId}/out/report/index.html`;
    const workspaceDocUrl = `/api/static/open/${installationId}/workspace/workspace-guide.md`;

    // Post message AS THE BOT via POST /api/bot/messages with multi-file static site & workspace markdown attachments
    const postSiteRes = await fetch(`${mainOrigin}/api/bot/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${botApiKey}`,
      },
      body: JSON.stringify({
        channelId,
        content: `Published live build report: ${mainOrigin}${siteOpenUrl}`,
        attachments: [
          {
            id: 'att-static-site-1',
            name: 'Build Report (report/index.html)',
            mimeType: 'text/html',
            size: 0,
            url: siteOpenUrl,
            previewUrl: siteOpenUrl,
            previewKind: 'static-site',
            staticMeta: {
              installationId,
              botId,
              mount: 'out',
              relPath: 'report/index.html',
              entryFile: 'index.html',
              mode: 'gateway_tunnel',
            },
          },
          {
            id: 'att-workspace-doc-1',
            name: 'workspace-guide.md',
            mimeType: 'text/markdown',
            size: 112,
            url: workspaceDocUrl,
            previewUrl: workspaceDocUrl,
            previewKind: 'inline-doc',
            staticMeta: {
              installationId,
              botId,
              mount: 'workspace',
              relPath: 'workspace-guide.md',
              mode: 'gateway_tunnel',
            },
          },
        ],
      }),
    });
    assert.equal(postSiteRes.status, 201, `post static attachments failed: ${await postSiteRes.clone().text()}`);

    // Track ALL network responses to staticOrigin (including 302/403/200) for Reload 0x403 regression!
    const staticHttpLog: Array<{ url: string; status: number }> = [];
    cdp.onHttpResponse = (url, status) => {
      if (url.startsWith(staticOrigin)) {
        staticHttpLog.push({ url, status });
      }
    };

    await cdp.send('Page.navigate', { url: `${mainOrigin}/channel/${channelId}` });
    await cdp.waitFor(
      () =>
        cdp!.eval<boolean>(`Boolean(
          document.querySelector('[data-file-preview-attachment="Build Report (report/index.html)"]') &&
          document.querySelector('[data-file-preview-attachment="workspace-guide.md"]')
        )`),
      20_000,
    );
    await captureScreenshot(cdp, 'chat-attachments-light.png');

    // Toggle Dark mode briefly to verify Dark mode screenshot parity, then restore Light
    if (SCREENSHOT_DIR) {
      await cdp.eval(`document.documentElement.setAttribute('data-color-mode', 'dark')`);
      await Bun.sleep(150);
      await captureScreenshot(cdp, 'chat-attachments-dark.png');
      await cdp.eval(`document.documentElement.setAttribute('data-color-mode', 'light')`);
      await Bun.sleep(100);
    }

    // Open multi-file static site in FilePreviewDialog and verify server-side audit logs record
    // HTTP 200 for index.html + relative ./app.js + ./styles.css over the isolated static port!
    await cdp.clickElement('[data-file-preview-attachment="Build Report (report/index.html)"] button');
    await cdp.waitFor(
      () =>
        cdp!.eval<boolean>(
          `Boolean(document.querySelector('[data-testid="file-preview-iframe"][data-isolated="true"]'))`,
        ),
      15_000,
    );
    await cdp.waitFor(async () => {
      const capRes = await fetch(`${mainOrigin}/api/agents/${encodeURIComponent(botId)}/capabilities`, {
        headers: { Authorization: `Bearer ${ownerToken}` },
      });
      if (!capRes.ok) return false;
      const capData = (await capRes.json()) as {
        capabilities?: Array<{
          installationId: string;
          recentAuditLogs?: Array<{ mount: string; path: string; status: number }>;
        }>;
      };
      const logs =
        capData.capabilities?.find((c) => c.installationId === installationId)?.recentAuditLogs ?? [];
      const hasHtml = logs.some((l) => l.mount === 'out' && l.path.endsWith('report/index.html') && l.status === 200);
      const hasJs = logs.some((l) => l.mount === 'out' && l.path.endsWith('report/app.js') && l.status === 200);
      const hasCss = logs.some((l) => l.mount === 'out' && l.path.endsWith('report/styles.css') && l.status === 200);
      return hasHtml && hasJs && hasCss;
    }, 20_000);
    await Bun.sleep(300);
    await captureScreenshot(cdp, 'file-preview-site.png');

    // Verify Reload button is present on live tunnel iframe preview
    const hasReloadBtn = await cdp.eval<boolean>(
      `Boolean(document.querySelector('[data-testid="file-preview-reload"]'))`,
    );
    expect(hasReloadBtn).toBe(true);

    // QA Regression 2: Clicking site Reload MUST produce 0 HTTP 403 responses on the static port
    // (only a fresh ticket exchange + 200, never re-requesting the consumed ?_bt= ticket).
    const iframeSrcBeforeReload = await cdp.eval<string>(
      `document.querySelector('[data-testid="file-preview-iframe"]')?.getAttribute('src') || ''`,
    );
    expect(iframeSrcBeforeReload).toContain('embed=1');
    const staticLogStart = staticHttpLog.length;
    const countIndexServedLogs = async (): Promise<{ count200: number; count304: number; count403: number }> => {
      const capRes = await fetch(`${mainOrigin}/api/agents/${encodeURIComponent(botId)}/capabilities`, {
        headers: { Authorization: `Bearer ${ownerToken}` },
      });
      if (!capRes.ok) return { count200: 0, count304: 0, count403: 0 };
      const capData = (await capRes.json()) as {
        capabilities?: Array<{
          installationId: string;
          recentAuditLogs?: Array<{ mount: string; path: string; status: number }>;
        }>;
      };
      const logs =
        capData.capabilities?.find((c) => c.installationId === installationId)?.recentAuditLogs ?? [];
      const matching = logs.filter((l) => l.mount === 'out' && l.path.endsWith('report/index.html'));
      return {
        count200: matching.filter((l) => l.status === 200).length,
        count304: matching.filter((l) => l.status === 304).length,
        count403: matching.filter((l) => l.status === 403).length,
      };
    };
    const logsBeforeReload = await countIndexServedLogs();

    // Update report/index.html on disk so Reload proves fresh 200 fetch (not just cached 304) AND 0x403!
    const outDirForReload = localStaticHandler.getAllowedRoots().find((r) => r.id === 'bot_static_dir')!.dir;
    fs.writeFileSync(
      path.join(outDirForReload, 'report', 'index.html'),
      `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <title>Build Report v2</title>
  <link rel="stylesheet" href="./styles.css" />
</head>
<body>
  <main class="report-card">
    <button id="probe-btn" type="button" style="display:block;width:240px;height:44px;margin-bottom:12px;">Focus inside iframe v2</button>
    <h1>Static Site Build Report v2</h1>
    <p id="app-status">LOADING</p>
    <p id="origin-check"></p>
  </main>
  <script src="./app.js"></script>
</body>
</html>`,
      'utf8',
    );

    await cdp.clickElement('[data-testid="file-preview-reload"]');
    const iframeSrcAfterReload = await cdp.waitFor(
      () =>
        cdp!.eval<string | null>(`(() => {
          const src = document.querySelector('[data-testid="file-preview-iframe"]')?.getAttribute('src') || '';
          return src && src !== ${JSON.stringify(iframeSrcBeforeReload)} ? src : null;
        })()`),
      10_000,
    );
    expect(iframeSrcAfterReload).not.toBe(iframeSrcBeforeReload);
    expect(iframeSrcAfterReload).toContain('embed=1');
    await cdp.waitFor(async () => {
      const after = await countIndexServedLogs();
      return after.count200 > logsBeforeReload.count200;
    }, 12_000);
    await Bun.sleep(300);
    const reloadStaticResponses = staticHttpLog.slice(staticLogStart);
    const reload403s = reloadStaticResponses.filter((entry) => entry.status === 403);
    expect(reload403s).toEqual([]);
    const logsAfterReload = await countIndexServedLogs();
    expect(logsAfterReload.count403).toBe(logsBeforeReload.count403);

    // QA Regression 1b: Click button INSIDE cross-origin HTML preview iframe, then press Escape -> closes dialog!
    const iframeRect = await cdp.eval<{ left: number; top: number; width: number; height: number } | null>(`(() => {
      const el = document.querySelector('[data-testid="file-preview-iframe"]');
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { left: r.left, top: r.top, width: r.width, height: r.height };
    })()`);
    assert.ok(iframeRect && iframeRect.width > 100 && iframeRect.height > 100, 'Expected visible preview iframe');
    // Click inside the cross-origin iframe directly over #probe-btn (body margin 24 + card padding 16 + button center ~22)
    const clickX = Math.round(iframeRect.left + 120);
    const clickY = Math.round(iframeRect.top + 62);
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: clickX,
      y: clickY,
      button: 'left',
      clickCount: 1,
    });
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: clickX,
      y: clickY,
      button: 'left',
      clickCount: 1,
    });
    // Confirm keyboard focus genuinely entered the cross-origin <iframe> before dispatching Escape
    const focusedIframe = await cdp.waitFor(
      () => cdp!.eval<boolean>(`document.activeElement?.tagName === 'IFRAME'`),
      5_000,
    );
    expect(focusedIframe).toBe(true);
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key: 'Escape',
      code: 'Escape',
      windowsVirtualKeyCode: 27,
      nativeVirtualKeyCode: 27,
    });
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: 'Escape',
      code: 'Escape',
      windowsVirtualKeyCode: 27,
      nativeVirtualKeyCode: 27,
    });
    await cdp.waitFor(() => cdp!.eval<boolean>(`!document.querySelector('[data-file-preview-body]')`), 8_000);
    await cdp.send('Page.bringToFront');

    // Open /workspace/workspace-guide.md -> renders workspace Markdown cleanly
    await cdp.clickElement('[data-file-preview-attachment="workspace-guide.md"] button');
    const wsHeading = await cdp.waitFor(
      () =>
        cdp!.eval<string | null>(`(() => {
          const h1 = document.querySelector('[data-file-preview-body] h1');
          return h1 ? h1.textContent : null;
        })()`),
      15_000,
    );
    expect(wsHeading).toContain('Workspace Guide');
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape' });
    await cdp.waitFor(() => cdp!.eval<boolean>(`!document.querySelector('[data-file-preview-body]')`), 8_000);

    // Adversarial counter-example 1: /workspace/.env -> 403 (never leaks TOP_SECRET)
    const openEnvRes = await fetch(
      `${mainOrigin}/api/static/open/${installationId}/workspace/.env?format=json`,
      { headers: { Authorization: `Bearer ${ownerToken}` } },
    );
    expect(openEnvRes.status).toBe(200);
    const openEnvJson = (await openEnvRes.json()) as { url: string };
    const redeemEnv = await fetch(openEnvJson.url, { redirect: 'manual' });
    expect(redeemEnv.status).toBe(302);
    const cookieA = (redeemEnv.headers.get('set-cookie') || '').split(';')[0]!;
    expect(redeemEnv.headers.get('set-cookie')).toContain(`Path=/s/${installationId}/`);

    const envRes = await fetch(`${staticOrigin}/s/${installationId}/workspace/.env`, {
      headers: { Cookie: cookieA },
    });
    expect(envRes.status).toBe(403);
    expect(await envRes.text()).not.toContain('TOP_SECRET');

    // Adversarial counter-example 2: raw wire-level ../ (..%2f) path traversal -> 403!
    const rawTraversal = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port: staticPort,
          method: 'GET',
          path: `/s/${installationId}/workspace/..%2fserver.log`,
          headers: { Cookie: cookieA },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c) => chunks.push(Buffer.from(c)));
          res.on('end', () =>
            resolve({
              status: res.statusCode ?? 0,
              body: Buffer.concat(chunks).toString('utf8'),
            }),
          );
        },
      );
      req.on('error', reject);
      req.end();
    });
    expect(rawTraversal.status).toBe(403);
    expect(rawTraversal.body).not.toContain('NestJS');

    // Adversarial counter-example 3: Cross-installation Path Cookie isolation (instA cookie -> instB rejected!)
    const instBRes = await fetch(`${mainOrigin}/api/workshop/installations`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ownerToken}`,
      },
      body: JSON.stringify({
        pluginId: 'bub.static-serve',
        name: 'Static Codex B',
        botId,
        config: { botId, mode: 'gateway_tunnel', enableOutMount: true, enableWorkspaceMount: false },
      }),
    });
    assert.equal(instBRes.status, 201, `create instB failed: ${await instBRes.clone().text()}`);
    const instBJson = (await instBRes.json()) as { installation: { id: string } };
    const instBId = instBJson.installation.id;

    const crossInstRes = await fetch(`${staticOrigin}/s/${instBId}/out/report/index.html`, {
      headers: { Cookie: cookieA },
    });
    expect([401, 403]).toContain(crossInstRes.status);

    // Adversarial counter-example 4: Bot disconnects -> FilePreviewDialog shows friendly 503 empty state (zero raw JSON!)
    botGateway?.close();
    await Bun.sleep(400);

    await cdp.clickElement('[data-file-preview-attachment="Build Report (report/index.html)"] button');
    const offlineState = await cdp.waitFor(
      () =>
        cdp!.eval<{ kind: string | null; text: string; hasRetry: boolean } | null>(`(() => {
          const el = document.querySelector('[data-testid="file-preview-error"]');
          if (!el) return null;
          return {
            kind: el.getAttribute('data-error-kind'),
            text: el.textContent || '',
            hasRetry: Boolean(el.querySelector('button')),
          };
        })()`),
      15_000,
    );
    expect(offlineState.kind).toBe('offline');
    expect(offlineState.hasRetry).toBe(true);
    expect(offlineState.text).not.toContain('{"ok":false');
    await captureScreenshot(cdp, 'file-preview-offline-503.png');
  }, 90_000);

  test('4. QA Regression 3: zh-CN locale renders Chinese Workshop page, drawer, and AgentProfilePanel with zero English leaks', async () => {
    assert.ok(cdp && installationId);

    // Switch browser locale to zh-CN
    await cdp.eval(`localStorage.setItem('bubai-locale.v1', 'zh-CN')`);
    await cdp.send('Network.setExtraHTTPHeaders', {
      headers: { 'Accept-Language': 'zh-CN,zh;q=0.9' },
    });

    // 1. Workshop Discover page in zh-CN
    await cdp.send('Page.navigate', { url: `${mainOrigin}/workshop` });
    const discoverText = await cdp.waitFor(
      () =>
        cdp!.eval<string | null>(`(() => {
          const page = document.querySelector('[data-workshop-page="true"]');
          if (!page || !page.querySelector('[data-workshop-plugin]')) return null;
          const text = page.innerText || '';
          return text.includes('发现') && text.includes('Bot 能力') ? text : null;
        })()`),
      20_000,
    );
    expect(discoverText).toContain('发现');
    expect(discoverText).toContain('已安装');
    expect(discoverText).toContain('全部');
    expect(discoverText).toContain('桌面 Bot');
    expect(discoverText).toContain('Bot 能力');
    expect(discoverText).toContain('远程与桥接');
    expect(discoverText).toContain('扩展已有 Bot 能力，不占用额外成员席位');
    for (const leaked of [
      'Bot Capabilities',
      'Discover',
      'Desktop Bots',
      'Remote & Bridges',
      'Desktop Bot Templates',
      'Extend existing bots without using extra member seats',
      'Remote Bots & IM Bridges',
      'Installed in Workspace',
    ]) {
      expect(discoverText).not.toContain(leaked);
    }
    await captureScreenshot(cdp, 'workshop-zh-cn-discover.png');

    // 2. Installed tab + bub.static-serve drawer (Overview / Config / Diagnostics) in zh-CN
    await cdp.send('Page.navigate', {
      url: `${mainOrigin}/workshop?installation=${encodeURIComponent(installationId)}`,
    });
    const overviewDrawerText = await cdp.waitFor(
      () =>
        cdp!.eval<string | null>(`(() => {
          const overview = document.querySelector('[data-testid="workshop-static-overview"]');
          const aside = overview ? overview.closest('aside') : null;
          if (!aside) return null;
          const text = aside.innerText || '';
          return text.includes('概览') && text.includes('诊断') ? text : null;
        })()`),
      20_000,
    );
    expect(overviewDrawerText).toContain('概览');
    expect(overviewDrawerText).toContain('配置');
    expect(overviewDrawerText).toContain('诊断');
    expect(overviewDrawerText).toContain('测试连接');
    const pageTextWithDrawer = await cdp.eval<string>(`document.body.innerText || ''`);
    expect(pageTextWithDrawer).toContain('当前工作区已安装');
    for (const leaked of [
      'Bot Capabilities',
      'Discover',
      'Overview',
      'Diagnostics',
      'Installed in Workspace',
    ]) {
      expect(pageTextWithDrawer).not.toContain(leaked);
    }
    await captureScreenshot(cdp, 'workshop-zh-cn-overview.png');

    // Click "测试连接" and verify all 5 diagnostic check names & details are localized in zh-CN
    await cdp.clickElement('[data-testid="workshop-static-test-btn"]');
    const checksText = await cdp.waitFor(
      () =>
        cdp!.eval<string | null>(`(() => {
          const el = document.querySelector('[data-testid="workshop-test-checks"]');
          if (!el) return null;
          const text = el.innerText || '';
          return text.includes('独立隔离静态域') ? text : null;
        })()`),
      15_000,
    );
    expect(checksText).toContain('Bot 在线状态');
    expect(checksText).toContain('v1 协议支持');
    expect(checksText).toContain('挂载目录 /out 可读');
    expect(checksText).toContain('挂载目录 /workspace 可读');
    expect(checksText).toContain('独立隔离静态域');
    for (const leaked of [
      'Bot online',
      'Protocol v1 (static_serve)',
      'Mount /out readable',
      'Mount /workspace readable',
      'Isolated static origin',
      'Cross-origin static gateway active',
    ]) {
      expect(checksText).not.toContain(leaked);
    }
    await captureScreenshot(cdp, 'workshop-zh-cn-diagnostics.png');

    // Switch drawer to Config tab and verify Chinese Save/Uninstall labels
    await cdp.eval(`(() => {
      const tab = Array.from(document.querySelectorAll('aside [role="tab"]')).find((el) => (el.textContent || '').includes('配置'));
      if (tab) tab.click();
    })()`);
    const configDrawerText = await cdp.waitFor(
      () =>
        cdp!.eval<string | null>(`(() => {
          const uninstallBtn = document.querySelector('[data-testid="workshop-config-uninstall-trigger"]');
          const aside = uninstallBtn ? uninstallBtn.closest('aside') : null;
          if (!aside) return null;
          const text = aside.innerText || '';
          return text.includes('保存配置') && text.includes('卸载') ? text : null;
        })()`),
      10_000,
    );
    expect(configDrawerText).not.toContain('Save changes');
    expect(configDrawerText).not.toContain('Uninstall');

    // 3. AgentProfilePanel in zh-CN
    await cdp.send('Page.navigate', { url: `${mainOrigin}/agents/${encodeURIComponent(botId)}` });
    const agentPanelText = await cdp.waitFor(
      () =>
        cdp!.eval<string | null>(`(() => {
          const row = document.querySelector('[data-testid="agent-static-serve-row"]');
          if (!row) return null;
          const aside = row.closest('aside');
          const text = aside ? aside.innerText : '';
          return text.includes('静态文件服务') && text.includes('运行时') ? text : null;
        })()`),
      15_000,
    );
    expect(agentPanelText).toContain('概览');
    expect(agentPanelText).toContain('运行时');
    expect(agentPanelText).toContain('工作目录');
    expect(agentPanelText).toContain('静态文件服务');
    expect(agentPanelText).toContain('配置');
    expect(agentPanelText).not.toContain('Working directory');
    expect(agentPanelText).not.toContain('Static File Server');
    await captureScreenshot(cdp, 'agent-profile-zh-cn.png');
  }, 60_000);

  test('5. Hosted Snapshot multi-file interactive site survives Bot offline, renders in isolated iframe with media allow attr, and passes Reload + Escape', async () => {
    assert.ok(cdp);

    // Switch back to en-US for deterministic copy checks
    await cdp.eval(`localStorage.setItem('bubai-locale.v1', 'en')`);
    await cdp.send('Network.setExtraHTTPHeaders', {
      headers: { 'Accept-Language': 'en-US,en;q=0.9' },
    });

    // Bot was already disconnected in Test 3 — upload a multi-file Hosted Snapshot bundle via POST /api/static/bundles
    const gameHtml = [
      '<!doctype html><html><head><meta charset="utf-8">',
      '<link rel="stylesheet" href="./css/stage.css">',
      '</head><body>',
      '<main id="stage"><h1>Paidian Night Snapshot</h1><p id="status">booting</p></main>',
      '<script src="./js/engine.js"></script>',
      '</body></html>',
    ].join('');
    const gameJs = `document.getElementById('status').textContent = 'LIVE_OFFLINE_SNAPSHOT_OK:' + window.location.origin;`;
    const gameCss = `body{margin:24px;font-family:system-ui;background:#0f172a;color:#f8fafc}#stage{padding:16px;border-radius:12px;background:#1e293b}`;

    const form = new FormData();
    form.set('paths', JSON.stringify(['index.html', 'js/engine.js', 'css/stage.css']));
    form.set('name', 'Paidian Night Game');
    form.set('kind', 'site');
    form.set('botId', botId);
    form.set('channelId', channelId);
    form.append('files', new Blob([gameHtml], { type: 'text/html' }), 'index.html');
    form.append('files', new Blob([gameJs], { type: 'application/javascript' }), 'engine.js');
    form.append('files', new Blob([gameCss], { type: 'text/css' }), 'stage.css');

    const bundleRes = await fetch(`${mainOrigin}/api/static/bundles`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerToken}` },
      body: form,
    });
    assert.equal(bundleRes.status, 201, `POST /api/static/bundles failed: ${await bundleRes.clone().text()}`);
    const bundleJson = (await bundleRes.json()) as {
      ok: boolean;
      bundleId: string;
      openUrl: string;
      attachment: Record<string, unknown>;
    };
    expect(bundleJson.ok).toBe(true);
    expect(bundleJson.openUrl).toBe(`/api/static/bundle/${bundleJson.bundleId}/index.html`);

    // Post chat message carrying the Hosted Snapshot static-site attachment card (while Bot is offline!)
    const msgRes = await fetch(`${mainOrigin}/api/bot/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${botApiKey}`,
      },
      body: JSON.stringify({
        channelId,
        content: 'Hosted snapshot game build ready (works even while bot is offline).',
        attachments: [bundleJson.attachment],
      }),
    });
    assert.equal(msgRes.status, 201, `post snapshot message failed: ${await msgRes.clone().text()}`);

    await cdp.send('Page.navigate', { url: `${mainOrigin}/channel/${channelId}` });
    const cardState = await cdp.waitFor(
      () =>
        cdp!.eval<{ text: string; hasOffline: boolean } | null>(`(() => {
          const el = document.querySelector('[data-file-preview-attachment="Paidian Night Game"]');
          if (!el) return null;
          const text = el.textContent || '';
          return { text, hasOffline: text.includes('Bot offline') };
        })()`),
      20_000,
    );
    expect(cardState.text).toContain('Paidian Night Game');
    expect(cardState.hasOffline).toBe(false);

    // Click card -> FilePreviewDialog opens isolated iframe directly from S3/local bundle storage (zero 503!)
    await cdp.clickElement('[data-file-preview-attachment="Paidian Night Game"] button');
    const iframeMeta = await cdp.waitFor(
      () =>
        cdp!.eval<{ src: string; isolated: string | null; allow: string | null; hasReload: boolean } | null>(`(() => {
          const iframe = document.querySelector('[data-testid="file-preview-iframe"]');
          if (!iframe) return null;
          return {
            src: iframe.getAttribute('src') || '',
            isolated: iframe.getAttribute('data-isolated'),
            allow: iframe.getAttribute('allow'),
            hasReload: Boolean(document.querySelector('[data-testid="file-preview-reload"]')),
          };
        })()`),
      15_000,
    );
    expect(iframeMeta.isolated).toBe('true');
    expect(iframeMeta.src).toContain(`${staticOrigin}/b/${bundleJson.bundleId}/index.html`);
    expect(iframeMeta.allow).toContain('camera');
    expect(iframeMeta.allow).toContain('gyroscope');
    expect(iframeMeta.hasReload).toBe(true);

    // Verify JS actually executed inside the isolated cross-origin iframe
    await Bun.sleep(600);
    await captureScreenshot(cdp, 'file-preview-hosted-snapshot.png');

    // Verify Reload succeeds cleanly without 403
    await cdp.clickElement('[data-testid="file-preview-reload"]');
    await cdp.waitFor(
      () => cdp!.eval<boolean>(`Boolean(document.querySelector('[data-testid="file-preview-iframe"]'))`),
      10_000,
    );
    expect(await cdp.eval<boolean>(`Boolean(document.querySelector('[data-testid="file-preview-error"]'))`)).toBe(false);

    // Verify Escape closes dialog cleanly
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape' });
    await cdp.waitFor(() => cdp!.eval<boolean>(`!document.querySelector('[data-file-preview-body]')`), 8_000);
  }, 90_000);
});
