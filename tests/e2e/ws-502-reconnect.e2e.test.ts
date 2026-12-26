import assert from 'node:assert/strict';
import { afterAll, beforeAll, beforeEach, describe, it } from 'bun:test';
import { channelApi, openBrowser, until } from './channel-history-fixture';

describe('WebSocket 502/503 outage recovery and bootstrap auto-retry', () => {
  let sessionStatus = 200;
  let bootstrapStatus = 200;
  let sessionProbeCount = 0;
  let bootstrapCallCount = 0;

  const api = channelApi(true, (req, headers) => {
    const { pathname } = new URL(req.url);
    if (pathname === '/api/auth/get-session') {
      sessionProbeCount += 1;
      if (sessionStatus !== 200) {
        return new Response(JSON.stringify({ error: 'Upstream unavailable' }), {
          status: sessionStatus,
          headers: { ...headers, 'Content-Type': 'application/json' },
        });
      }
      return undefined;
    }
    if (pathname === '/api/bootstrap' || pathname === '/api/startup') {
      if (pathname === '/api/bootstrap') bootstrapCallCount += 1;
      if (bootstrapStatus !== 200) {
        return new Response(JSON.stringify({ error: 'Upstream unavailable' }), {
          status: bootstrapStatus,
          headers: { ...headers, 'Content-Type': 'application/json' },
        });
      }
      return undefined;
    }
    return undefined;
  });

  let browser: Awaited<ReturnType<typeof openBrowser>>;

  beforeAll(async () => {
    browser = await openBrowser(api.origin, { locale: 'en' });
  }, 60_000);

  beforeEach(() => {
    sessionStatus = 200;
    bootstrapStatus = 200;
    sessionProbeCount = 0;
    bootstrapCallCount = 0;
    api.reset();
    api.seed('general', 3);
  });

  afterAll(() => {
    browser?.close();
    api.close();
  });

  const hasText = (text: string) =>
    browser.page.eval<boolean>(
      `Boolean(document.body?.innerText?.includes(${JSON.stringify(text)}))`,
    );

  const hasSelector = (selector: string) =>
    browser.page.eval<boolean>(`Boolean(document.querySelector(${JSON.stringify(selector)}))`);

  it('keeps reconnecting when /ws and /api/auth/get-session return 503 during a deploy, then recovers automatically', async () => {
    await browser.page.send('Page.navigate', { url: `${browser.url}channel/general` });
    await until('initial channel ready', () => hasSelector('[data-message-id="general-3"]'));
    await until('initial ws connected', () => api.connected);

    // Simulate Caddy 503 rolling-deploy window: WS drops and refuses handshake,
    // and /api/auth/get-session also returns 503.
    const probesBefore = sessionProbeCount;
    sessionStatus = 503;
    api.pauseConnections();

    await until('reconnecting indicator shown', () => hasText('Reconnecting…'));
    await until('503 session probe observed', () => sessionProbeCount > probesBefore);
    await Bun.sleep(400);

    // Must NOT falsely claim session expired on 503.
    assert.equal(await hasText('Session expired'), false, '503 must not trigger SessionExpiredOverlay');

    // Recover upstream and verify automatic reconnect without manual reload.
    sessionStatus = 200;
    api.resumeConnections();

    await until('ws automatically reconnected', () => api.connected, 15_000);
    await until('reconnecting indicator cleared', async () => !(await hasText('Reconnecting…')), 10_000);
    assert.equal(await hasText('Session expired'), false);
    assert.equal(await hasSelector('[data-message-id="general-3"]'), true);
  }, 45_000);

  it('auto-retries failed /api/bootstrap once WS connects and hides loading placeholder when no channel is selected', async () => {
    // Allow AuthGate initial session check, then fail /api/startup, /api/bootstrap, and /ws with 503.
    bootstrapStatus = 503;
    api.pauseConnections();

    await browser.page.send('Page.navigate', { url: 'about:blank' });
    await browser.page.send('Page.navigate', { url: `${browser.url}chat` });
    await until('bootstrap error banner visible', () => hasText('Could not load the channel list.'));
    await until('reconnecting visible', () => hasText('Reconnecting…'));

    // With no active channel selected, must NOT render contradictory "Loading messages…"
    assert.equal(
      await hasSelector('[data-history-loading]'),
      false,
      'must not display Loading messages… when no channel is selected',
    );
    assert.equal(await hasText('Session expired'), false);

    // Recover server: WS connects and automatically retries /api/bootstrap.
    const bootstrapBefore = bootstrapCallCount;
    bootstrapStatus = 200;
    api.resumeConnections();

    await until('bootstrap automatically retried', () => bootstrapCallCount > bootstrapBefore, 15_000);
    await until('channel messages loaded after recovery', () => hasSelector('[data-message-id="general-3"]'), 15_000);
    assert.equal(await hasText('Could not load the channel list.'), false);
    assert.equal(await hasText('Reconnecting…'), false);
  }, 45_000);

  it('negative case: shows Session expired and stops reconnecting when /api/auth/get-session returns 401', async () => {
    await browser.page.send('Page.navigate', { url: `${browser.url}channel/general` });
    await until('initial channel ready', () => hasSelector('[data-message-id="general-3"]'));
    await until('initial ws connected', () => api.connected);

    sessionStatus = 401;
    api.pauseConnections();

    await until('Session expired overlay displayed on real 401', () => hasText('Session expired'), 15_000);
    const probesAtOverlay = sessionProbeCount;
    await Bun.sleep(1500);
    assert.equal(
      sessionProbeCount,
      probesAtOverlay,
      'WS reconnect loop must stop after confirmed 401 unauthorized',
    );
  }, 45_000);
});
