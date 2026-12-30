import { describe, expect, test } from 'bun:test';
import { BubaiClient, normalizeServerUrl, toWebSocketUrl } from './client';
import {
  WorkspaceQuotaError,
  isWorkspaceQuotaError,
  parseWorkspaceQuotaErrorPayload,
} from './quota-error';
import type { BotGatewayDisconnectInfo, ServerWsEvent, WsConnectionState } from './types';

function createWebSocketHarness() {
  const instances: FakeWs[] = [];
  class FakeWs {
    readyState = 0;
    sent: string[] = [];
    onopen: ((ev: unknown) => void) | null = null;
    onmessage: ((ev: { data: unknown }) => void) | null = null;
    onclose: ((ev: unknown) => void) | null = null;
    onerror: ((ev: unknown) => void) | null = null;
    onSend?: (data: string) => void;
    closeEmitsError = false;

    constructor(public url: string) {
      instances.push(this);
    }
    send(data: string) {
      this.sent.push(data);
      this.onSend?.(data);
    }
    close() {
      this.readyState = 3;
      if (this.closeEmitsError) {
        this.onerror?.({ message: 'Connection was closed before it was established.' });
      }
    }
    emitOpen() {
      this.readyState = 1;
      this.onopen?.({});
    }
    emitMessage(data: unknown) {
      this.onmessage?.({ data: JSON.stringify(data) });
    }
    emitError(ev: unknown = { message: 'Received network error or non-101 status code.' }) {
      this.onerror?.(ev);
    }
  }
  return { instances, FakeWs };
}

async function waitFor(predicate: () => boolean) {
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await Bun.sleep(10);
  }
  throw new Error('Timed out waiting for WebSocket state');
}

describe('URL normalization', () => {
  test('normalizes bare host, trailing slash, and converts to ws/wss', () => {
    expect(normalizeServerUrl('localhost:4000/')).toBe('http://localhost:4000');
    expect(normalizeServerUrl('https://bubai.example.com///')).toBe('https://bubai.example.com');
    expect(toWebSocketUrl('http://127.0.0.1:4000')).toBe('ws://127.0.0.1:4000/ws');
    expect(toWebSocketUrl('https://bubai.example.com/')).toBe('wss://bubai.example.com/ws');
  });

  test('rejects empty server URL', () => {
    expect(() => normalizeServerUrl('   ')).toThrow();
  });
});

describe('BubaiClient REST', () => {
  test('fetches instance, bootstrap and a scoped startup target with the same bearer token', async () => {
    const calls: Array<{ url: string; auth: string | null }> = [];
    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const headers = new Headers(init?.headers);
      calls.push({ url, auth: headers.get('authorization') });
      if (url.endsWith('/api/instance')) {
        return new Response(
          JSON.stringify({
            name: 'Bubai',
            version: '0.1.0',
            authRequired: false,
            botmux: { connected: true, authenticated: true, detail: 'ok' },
            capabilities: { terminalProxy: true, ws: true },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (new URL(url).pathname === '/api/startup') {
        return Response.json({ userId: 'u-owner', organizationId: 'community', channel: null });
      }
      return new Response(
        JSON.stringify({
          channels: [],
          participants: [],
          sessions: [],
          asks: [],
          botmuxStatus: { endpoint: '', connected: true, authenticated: true, detail: 'ok' },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const client = new BubaiClient({
      baseUrl: 'https://chat.bubai.dev/',
      token: 'secret-token',
      fetchImpl: fakeFetch,
    });

    const instance = await client.getInstance();
    expect(instance.name).toBe('Bubai');
    expect(instance.capabilities.terminalProxy).toBe(true);

    await client.bootstrap('u-owner');
    expect(await client.getStartup('channel#1', 'u-owner')).toEqual({
      userId: 'u-owner', organizationId: 'community', channel: null,
    });
    expect(calls[2]).toEqual({
      url: 'https://chat.bubai.dev/api/startup?channelId=channel%231&userId=u-owner',
      auth: 'Bearer secret-token',
    });
    expect(calls[0]).toEqual({
      url: 'https://chat.bubai.dev/api/instance',
      auth: 'Bearer secret-token',
    });
    expect(calls[1]).toEqual({
      url: 'https://chat.bubai.dev/api/bootstrap?userId=u-owner',
      auth: 'Bearer secret-token',
    });
  });

  test('surfaces server error message on non-2xx responses', async () => {
    const fakeFetch = (async () =>
      new Response(JSON.stringify({ error: 'Agent not found', code: 'AGENT_NOT_FOUND' }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      })) as unknown as typeof fetch;

    const client = new BubaiClient({ baseUrl: 'http://localhost:4000', fetchImpl: fakeFetch });
    await expect(client.getAgentDetail('missing', 'u-owner')).rejects.toThrow('Agent not found');
  });

  test('sends locale headers, updates profile preferences, and passes locale on push registration', async () => {
    const calls: Array<{ url: string; method: string; headers: Headers; body?: string }> = [];
    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      calls.push({
        url,
        method: init?.method ?? 'GET',
        headers: new Headers(init?.headers),
        body: typeof init?.body === 'string' ? init.body : undefined,
      });
      if (url.endsWith('/api/profile/preferences')) {
        return Response.json({ locale: 'ja' });
      }
      return Response.json({ ok: true });
    }) as unknown as typeof fetch;

    const client = new BubaiClient({
      baseUrl: 'https://chat.bubai.dev',
      token: 'tok',
      locale: 'zh-CN',
      fetchImpl: fakeFetch,
    });

    await client.updateProfilePreferences({ locale: 'ja' });
    expect(calls[0]).toMatchObject({
      url: 'https://chat.bubai.dev/api/profile/preferences',
      method: 'PATCH',
      body: JSON.stringify({ locale: 'ja' }),
    });
    expect(calls[0].headers.get('accept-language')).toBe('zh-CN');
    expect(calls[0].headers.get('x-bubai-locale')).toBe('zh-CN');

    client.setLocale('ja');
    await client.registerPush('ExponentPushToken[abc]', 'ios');
    expect(calls[1].headers.get('accept-language')).toBe('ja');
    expect(calls[1].headers.get('x-bubai-locale')).toBe('ja');
    expect(calls[1].body).toBe(
      JSON.stringify({ token: 'ExponentPushToken[abc]', platform: 'ios', locale: 'ja' }),
    );

    await client.registerPushDevice({ token: 'ExponentPushToken[def]', platform: 'android', locale: 'ru' });
    expect(calls[2].body).toBe(
      JSON.stringify({ token: 'ExponentPushToken[def]', platform: 'android', locale: 'ru' }),
    );
  });

  test('supports creating untitled channels with optional name and autoTitleStatus', async () => {
    let capturedBody: string | undefined;
    const fakeFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      capturedBody = typeof init?.body === 'string' ? init.body : undefined;
      return Response.json({
        channel: {
          id: 'ch-untitled-1',
          name: 'untitled-1a2b3c4d',
          topic: '',
          autoTitleStatus: 'untitled',
          unreadCount: 0,
          createdAt: 1,
        },
      });
    }) as unknown as typeof fetch;

    const client = new BubaiClient({ baseUrl: 'https://chat.bubai.dev', fetchImpl: fakeFetch });
    const res = await client.createChannel({ visibility: 'private' });
    expect(capturedBody).toBe(JSON.stringify({ visibility: 'private' }));
    expect(res.channel.name).toBe('untitled-1a2b3c4d');
    expect(res.channel.autoTitleStatus).toBe('untitled');
  });
});

describe('BubaiClient WebSocket', () => {
  test('identifies on open, dispatches parsed events, and supports reconnectNow', () => {
    const { instances, FakeWs } = createWebSocketHarness();
    const events: ServerWsEvent[] = [];
    const states: WsConnectionState[] = [];
    const client = new BubaiClient({ baseUrl: 'http://localhost:4000' });
    const handle = client.connectWebSocket({
      userId: 'u-owner',
      onEvent: (e) => events.push(e),
      onStateChange: (s) => states.push(s),
      WebSocketImpl: FakeWs,
    });

    expect(instances.length).toBe(1);
    expect(instances[0].url).toBe('ws://localhost:4000/ws');
    instances[0].emitOpen();
    expect(JSON.parse(instances[0].sent[0])).toEqual({
      type: 'presence.identify',
      payload: { userId: 'u-owner' },
    });

    instances[0].emitMessage({ type: 'asks.updated', payload: { asks: [] } });
    expect(events).toEqual([{ type: 'asks.updated', payload: { asks: [] } }]);

    handle.reconnectNow();
    expect(instances.length).toBe(2);
    handle.close();
    expect(states[states.length - 1]).toBe('closed');
  });

  test('toggleReaction and searchMessages match server payload contracts', async () => {
    const calls: string[] = [];
    const client = new BubaiClient({
      baseUrl: 'http://localhost:4000',
      fetchImpl: (async (input: RequestInfo | URL) => {
        const url = String(input);
        calls.push(url);
        if (url.includes('/reactions')) {
          return new Response(
            JSON.stringify({
              messageId: 'm-1',
              reactions: [{ emoji: '👍', userIds: ['u-owner'] }],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.includes('/api/search')) {
          return new Response(
            JSON.stringify({
              results: [{ id: 'm-1', channelId: 'c-1', senderId: 'u-owner', content: 'hello', createdAt: 1 }],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response('{}', { status: 404 });
      }) as typeof fetch,
    });

    const reactionRes = await client.toggleReaction('m-1', '👍', 'u-owner');
    expect(reactionRes.messageId).toBe('m-1');
    expect(reactionRes.reactions?.[0]?.emoji).toBe('👍');

    const searchRes = await client.searchMessages('hello', 'u-owner');
    expect(searchRes.results.length).toBe(1);
    expect(searchRes.results[0].content).toBe('hello');
    expect(calls.length).toBe(2);
  });
});

describe('BubaiClient bot gateway', () => {
  const welcome = {
    type: 'bot.welcome',
    payload: { connectionId: 'gw-test', agentIds: ['a-1'] },
  };

  test('reconnects when the socket opens without a welcome', async () => {
    const { instances, FakeWs } = createWebSocketHarness();
    const welcomes: string[] = [];
    const client = new BubaiClient({ baseUrl: 'http://localhost:4000' });
    const handle = client.connectBotGateway({
      agents: [{ id: 'a-1', name: 'Agent 1' }],
      heartbeatMs: 30,
      WebSocketImpl: FakeWs,
      onWelcome: ({ connectionId }) => welcomes.push(connectionId),
    });

    try {
      const stale = instances[0];
      stale.emitOpen();
      expect(JSON.parse(stale.sent[0]).type).toBe('bot.hello');
      stale.emitMessage({ type: 'bot.pong' });

      await waitFor(() => instances.length === 2);
      expect(stale.readyState).toBe(3);
      stale.emitMessage(welcome);
      expect(welcomes).toEqual([]);

      const replacement = instances[1];
      replacement.emitOpen();
      expect(JSON.parse(replacement.sent[0]).type).toBe('bot.hello');
      replacement.emitMessage(welcome);
      expect(welcomes).toEqual(['gw-test']);
    } finally {
      handle.close();
    }
  });

  test('keeps a responding gateway open and reconnects when heartbeat replies stop', async () => {
    const { instances, FakeWs } = createWebSocketHarness();
    const client = new BubaiClient({ baseUrl: 'http://localhost:4000' });
    const handle = client.connectBotGateway({ agents: [], heartbeatMs: 30, WebSocketImpl: FakeWs });

    try {
      const active = instances[0];
      let pingCount = 0;
      active.onSend = (data) => {
        if (JSON.parse(data).type !== 'bot.ping') return;
        pingCount += 1;
        active.emitMessage({ type: 'bot.pong' });
      };
      active.emitOpen();
      active.emitMessage(welcome);

      await waitFor(() => pingCount >= 3);
      expect(active.readyState).toBe(1);
      expect(instances.length).toBe(1);

      active.onSend = undefined;
      await waitFor(() => instances.length === 2);
      expect(active.readyState).toBe(3);
    } finally {
      handle.close();
    }
  });

  test('reports deduplicated activeTurnIds on bot.hello and bot.ping frames when getActiveTurnIds is provided', async () => {
    const { instances, FakeWs } = createWebSocketHarness();
    const client = new BubaiClient({ baseUrl: 'http://localhost:4000' });
    let activeTurns = ['turn-1', 'turn-1', '  turn-2  ', ''];
    const handle = client.connectBotGateway({
      agents: [{ id: 'a-1', name: 'Agent 1' }],
      heartbeatMs: 25,
      WebSocketImpl: FakeWs,
      getActiveTurnIds: () => activeTurns,
    });

    try {
      const ws = instances[0];
      const frames: Array<{ type: string; payload?: Record<string, unknown> }> = [];
      ws.onSend = (data) => {
        const parsed = JSON.parse(data) as { type: string; payload?: Record<string, unknown> };
        frames.push(parsed);
        if (parsed.type === 'bot.ping') ws.emitMessage({ type: 'bot.pong' });
      };
      ws.emitOpen();
      ws.emitMessage(welcome);

      await waitFor(() => frames.some((f) => f.type === 'bot.ping'));
      const hello = frames.find((f) => f.type === 'bot.hello');
      const firstPing = frames.find((f) => f.type === 'bot.ping');
      expect(hello?.payload?.protocolFeatures).toEqual(['turn_ack']);
      expect(hello?.payload?.activeTurnIds).toEqual(['turn-1', 'turn-2']);
      expect(firstPing?.payload?.activeTurnIds).toEqual(['turn-1', 'turn-2']);

      activeTurns = [];
      await waitFor(() => frames.filter((f) => f.type === 'bot.ping').length >= 2);
      const secondPing = frames.filter((f) => f.type === 'bot.ping')[1];
      expect(secondPing?.payload?.activeTurnIds).toEqual([]);
    } finally {
      handle.close();
    }
  });

  test('immediately sends bot.turn.ack upon receiving turn.requested before invoking handler', async () => {
    const { instances, FakeWs } = createWebSocketHarness();
    const client = new BubaiClient({ baseUrl: 'http://localhost:4000' });
    const receivedTurns: string[] = [];
    const sentFrames: Array<{ type: string; payload?: Record<string, unknown> }> = [];
    const handle = client.connectBotGateway({
      agents: [{ id: 'a-1', name: 'Agent 1' }],
      heartbeatMs: 5_000,
      WebSocketImpl: FakeWs,
      onTurnRequested: (evt) => {
        receivedTurns.push(evt.eventId);
        // ACK frame must already be emitted by the time onTurnRequested executes
        expect(sentFrames.some((f) => f.type === 'bot.turn.ack' && f.payload?.eventId === evt.eventId)).toBe(true);
      },
    });

    try {
      const ws = instances[0];
      ws.onSend = (data) => {
        sentFrames.push(JSON.parse(data) as { type: string; payload?: Record<string, unknown> });
      };
      ws.emitOpen();
      ws.emitMessage(welcome);
      ws.emitMessage({
        type: 'turn.requested',
        eventId: 'evt_ack_test_1',
        turnId: 'turn_ack_test_1',
        botId: 'a-1',
      });

      expect(receivedTurns).toEqual(['evt_ack_test_1']);
      const ack = sentFrames.find((f) => f.type === 'bot.turn.ack');
      expect(ack).toEqual({
        type: 'bot.turn.ack',
        payload: {
          eventId: 'evt_ack_test_1',
          turnId: 'turn_ack_test_1',
          botId: 'a-1',
        },
      });
    } finally {
      handle.close();
    }
  });

  test('reconnects on handshake error without onclose, avoids re-entrant error loops, and applies updated token', async () => {
    const { instances, FakeWs } = createWebSocketHarness();
    const disconnects: BotGatewayDisconnectInfo[] = [];
    const client = new BubaiClient({ baseUrl: 'http://localhost:4000', token: 'bot_old' });
    const handle = client.connectBotGateway({
      agents: [{ id: 'a-1', name: 'Agent 1' }],
      // Large heartbeatMs proves reconnect comes from onerror, not responseTimeoutMs.
      heartbeatMs: 60_000,
      WebSocketImpl: FakeWs,
      onDisconnect: (info) => disconnects.push(info),
    });

    try {
      const first = instances[0];
      expect(first.url).toBe('ws://localhost:4000/ws/bot?token=bot_old');
      first.closeEmitsError = true;
      first.emitError({ message: 'Received network error or non-101 status code.' });

      expect(disconnects).toEqual([
        {
          reason: 'error',
          attempt: 1,
          opened: false,
          message: 'Received network error or non-101 status code.',
        },
      ]);
      expect(first.readyState).toBe(3);

      client.setToken('bot_fresh');
      await waitFor(() => instances.length === 2);
      expect(instances[1].url).toBe('ws://localhost:4000/ws/bot?token=bot_fresh');
    } finally {
      handle.close();
    }
  });

  test('reconnects quickly with reset backoff when server closes with 1012 Service Restart', async () => {
    const { instances, FakeWs } = createWebSocketHarness();
    const client = new BubaiClient({ baseUrl: 'http://localhost:4000', token: 'bot_1' });
    const handle = client.connectBotGateway({
      agents: [{ id: 'a-1', name: 'Agent 1' }],
      heartbeatMs: 60_000,
      WebSocketImpl: FakeWs,
    });

    try {
      const first = instances[0];
      first.emitOpen();
      const t0 = Date.now();
      first.onclose?.({ code: 1012, reason: 'Service Restart' });
      await waitFor(() => instances.length === 2);
      expect(Date.now() - t0).toBeLessThan(900);
    } finally {
      handle.close();
    }
  });

  test('reconnects quickly on first abnormal 1006 drop of an open socket, then backs off on consecutive handshake failures', async () => {
    const { instances, FakeWs } = createWebSocketHarness();
    const client = new BubaiClient({ baseUrl: 'http://localhost:4000', token: 'bot_1' });
    const handle = client.connectBotGateway({
      agents: [{ id: 'a-1', name: 'Agent 1' }],
      heartbeatMs: 60_000,
      WebSocketImpl: FakeWs,
    });

    try {
      const first = instances[0];
      first.emitOpen();
      const t0 = Date.now();
      first.onclose?.({ code: 1006, reason: '' });
      await waitFor(() => instances.length === 2);
      // Fast first reconnect (250-500ms jitter) for a previously live socket
      expect(Date.now() - t0).toBeLessThan(900);

      // Counterexample: if that reconnect attempt fails before opening (opened=false),
      // exponential backoff MUST kick in (>= 1500ms for attempt 2) instead of hammering the server.
      const second = instances[1];
      const t1 = Date.now();
      second.emitError({ message: 'Received network error or non-101 status code.' });
      await new Promise((r) => setTimeout(r, 900));
      expect(instances.length).toBe(2);
      await waitFor(() => instances.length === 3);
      expect(Date.now() - t1).toBeGreaterThanOrEqual(1_800);
    } finally {
      handle.close();
    }
  });
});

describe('BubaiClient.downloadTurnAttachment', () => {
  test('follows 302 signed CDN redirect without leaking auth or turn headers', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      calls.push({ url, init });
      if (calls.length === 1) {
        return new Response(null, {
          status: 302,
          headers: {
            Location: 'https://cdn.marktion.cn/organization/org-1/uploads/channel/ch-1/2026/12/att-1-doc.pdf?sign=abc&t=6933a100',
          },
        });
      }
      return new Response('pdf-bytes', { status: 200 });
    }) as unknown as typeof fetch;

    const client = new BubaiClient({ baseUrl: 'https://api.example.com', token: 'bot_secret', fetchImpl });
    const stream = await client.downloadTurnAttachment(
      '11111111-1111-4111-8111-111111111111',
      '22222222-2222-4222-8222-222222222222',
      {
        id: 'att-1',
        name: 'doc.pdf',
        mimeType: 'application/pdf',
        size: 9,
        url: '/api/uploads/organization/org-1/uploads/channel/ch-1/2026/12/att-1-doc.pdf',
      },
      new AbortController().signal,
    );

    const text = await new Response(stream).text();
    expect(text).toBe('pdf-bytes');
    expect(calls).toHaveLength(2);
    expect(calls[0].url).toBe('https://api.example.com/api/uploads/organization/org-1/uploads/channel/ch-1/2026/12/att-1-doc.pdf');
    expect(calls[0].init?.redirect).toBe('manual');
    expect((calls[0].init?.headers as Record<string, string>)['Authorization']).toBe('Bearer bot_secret');
    expect(calls[1].url).toBe('https://cdn.marktion.cn/organization/org-1/uploads/channel/ch-1/2026/12/att-1-doc.pdf?sign=abc&t=6933a100');
    expect(calls[1].init?.redirect).toBe('error');
    expect(calls[1].init?.headers).toBeUndefined();
  });

  test('refuses non-downloadable static preview cards immediately with zero HTTP requests', async () => {
    let fetchCalls = 0;
    const fetchImpl = (async () => {
      fetchCalls += 1;
      return new Response('should-not-fetch', { status: 200 });
    }) as unknown as typeof fetch;

    const client = new BubaiClient({ baseUrl: 'https://bubai.app', token: 'bot_secret', fetchImpl });
    const staticAttachments = [
      {
        id: '1676357f-0000-4000-8000-000000000001',
        name: '极限揉库王',
        mimeType: 'text/html',
        size: 12000,
        url: '/api/static/bundle/1676357f-0000-4000-8000-000000000001/index.html',
        previewUrl: '/api/static/bundle/1676357f-0000-4000-8000-000000000001/index.html',
        previewKind: 'static-site' as const,
        staticMeta: { bundleId: '1676357f-0000-4000-8000-000000000001', mode: 'hosted_snapshot' as const },
      },
      {
        id: 'att-tunnel-1',
        name: 'spec.md',
        mimeType: 'text/markdown',
        size: 500,
        url: '/api/static/open/inst-1/workspace/docs/spec.md',
        previewUrl: '/api/static/open/inst-1/workspace/docs/spec.md',
        previewKind: 'inline-doc' as const,
        staticMeta: { installationId: 'inst-1', mount: 'workspace', relPath: 'docs/spec.md', mode: 'gateway_tunnel' as const },
      },
    ];

    for (const att of staticAttachments) {
      await expect(
        client.downloadTurnAttachment(
          '11111111-1111-4111-8111-111111111111',
          '22222222-2222-4222-8222-222222222222',
          att,
          new AbortController().signal,
        ),
      ).rejects.toThrow(/static preview/i);
    }
    expect(fetchCalls).toBe(0);
  });
});

describe('BubaiClient Bot API v2 read & outbound methods', () => {
  test('supports getBotMessage, getBotChannelMessages(scope, before), sendBotMessage(replyToId, adapterMeta), and completeBotTurn(messageId)', async () => {
    const calls: Array<{ url: string; method: string; body?: string }> = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      calls.push({ url, method: init?.method ?? 'GET', body: typeof init?.body === 'string' ? init.body : undefined });
      if (url.includes('/api/bot/messages/msg-1/complete')) {
        return Response.json({ ok: true, settled: true, messageId: 'msg-1', message: { id: 'msg-1', content: 'done' } });
      }
      if (url.includes('/api/bot/messages/msg-1')) {
        return Response.json({
          ok: true,
          message: { id: 'msg-1', channelId: 'ch-1', senderId: 'u-1', sender: 'Alice', role: 'human', content: 'hi', attachments: [], createdAt: 1 },
        });
      }
      if (url.includes('/api/bot/channels/ch-1/messages')) {
        return Response.json({ channelId: 'ch-1', threadId: 'thr-1', scope: 'ambient', messages: [] });
      }
      return Response.json({ message: { id: 'msg-2', channelId: 'ch-1', content: 'aux' } });
    }) as unknown as typeof fetch;

    const client = new BubaiClient({ baseUrl: 'http://localhost:3000', token: 'bot_123', fetchImpl });
    const msg = await client.getBotMessage('msg-1', { botId: 'bot-1' });
    expect(msg.message.sender).toBe('Alice');

    const hist = await client.getBotChannelMessages('ch-1', {
      botId: 'bot-1',
      threadId: 'thr-1',
      scope: 'ambient',
      before: 'msg-0',
      limit: 15,
    });
    expect(hist.scope).toBe('ambient');

    await client.sendBotMessage({
      botId: 'bot-1',
      channelId: 'ch-1',
      replyToId: 'msg-1',
      content: 'aux',
      standalone: true,
      adapterMeta: { messageKind: 'auxiliary' },
    });

    const completed = await client.completeBotTurn('msg-1', {
      content: 'done',
      status: 'completed',
      adapterMeta: { messageKind: 'final', explicitFinal: true },
    });
    expect(completed.messageId).toBe('msg-1');

    expect(calls[0]!.url).toBe('http://localhost:3000/api/bot/messages/msg-1?botId=bot-1');
    expect(calls[1]!.url).toBe('http://localhost:3000/api/bot/channels/ch-1/messages?botId=bot-1&threadId=thr-1&scope=ambient&before=msg-0&limit=15');
    expect(JSON.parse(calls[2]!.body!)).toMatchObject({ replyToId: 'msg-1', adapterMeta: { messageKind: 'auxiliary' } });
    expect(JSON.parse(calls[3]!.body!)).toMatchObject({ status: 'completed', adapterMeta: { messageKind: 'final', explicitFinal: true } });
  });

  test('dispatches bot.thread.export and sends chunk + ack frames on bot gateway', () => {
    const { instances, FakeWs } = createWebSocketHarness();
    const client = new BubaiClient({ baseUrl: 'http://localhost:3000', token: 'bot_123' });
    const received: unknown[] = [];

    const handle = client.connectBotGateway({
      agents: [{ id: 'bot-1', name: 'Codex', capabilities: ['thread_export'] }],
      WebSocketImpl: FakeWs as unknown as new (url: string) => never,
      onThreadExport: (event) => received.push(event),
    });

    const ws = instances[0]!;
    ws.emitOpen();
    ws.emitMessage({
      type: 'bot.thread.export',
      payload: {
        requestId: 'req-exp-1',
        agentId: 'bot-1',
        externalId: 'ext-1',
        cliId: 'codex-app',
        sessionId: 'sess-1234',
        channelId: 'ch-1',
        threadId: 'thr-1',
        messageId: 'msg-1',
      },
    });

    expect(received).toEqual([
      {
        type: 'bot.thread.export',
        requestId: 'req-exp-1',
        agentId: 'bot-1',
        externalId: 'ext-1',
        cliId: 'codex-app',
        sessionId: 'sess-1234',
        channelId: 'ch-1',
        threadId: 'thr-1',
        messageId: 'msg-1',
      },
    ]);

    expect(
      handle.sendThreadExportChunk({
        requestId: 'req-exp-1',
        agentId: 'bot-1',
        seq: 0,
        total: 1,
        encoding: 'gzip-base64',
        data: 'H4sIAAAAAAAAA6tWSgIA',
      }),
    ).toBe(true);
    expect(
      handle.sendThreadExportAck({
        requestId: 'req-exp-1',
        agentId: 'bot-1',
        ok: true,
        cliId: 'codex-app',
        sessionId: 'sess-1234',
        format: 'codex-thread-json',
        filename: 'codex-thread-sess-1234.json',
        contentType: 'application/json; charset=utf-8',
        byteLength: 42,
        totalChunks: 1,
      }),
    ).toBe(true);

    const parsedSent = ws.sent.map((raw) => JSON.parse(raw));
    expect(parsedSent[1]).toEqual({
      type: 'bot.thread.export.chunk',
      payload: {
        requestId: 'req-exp-1',
        agentId: 'bot-1',
        seq: 0,
        total: 1,
        encoding: 'gzip-base64',
        data: 'H4sIAAAAAAAAA6tWSgIA',
      },
    });
    expect(parsedSent[2]).toEqual({
      type: 'bot.thread.export.ack',
      payload: {
        requestId: 'req-exp-1',
        agentId: 'bot-1',
        ok: true,
        cliId: 'codex-app',
        sessionId: 'sess-1234',
        format: 'codex-thread-json',
        filename: 'codex-thread-sess-1234.json',
        contentType: 'application/json; charset=utf-8',
        byteLength: 42,
        totalChunks: 1,
      },
    });

    handle.close();
  });

  test('fetches workspace quota snapshot via getWorkspaceQuota()', async () => {
    const mockSnapshot = {
      organizationId: 'org-1',
      mode: 'enforce' as const,
      plan: 'free' as const,
      configuredPlan: 'free' as const,
      status: 'active' as const,
      expiresAt: null,
      overrides: null,
      limits: {
        maxMembers: 10,
        maxSchedules: 2,
        minScheduleIntervalSec: 1800,
        maxStorageBytes: 524288000,
        maxUploadBytes: 10485760,
        maxFreeWorkspacesPerOwner: 2,
        maxLlmTokensPerHour: 100000,
        maxLlmTokensPerMonth: 2000000,
        maxLlmOutputTokens: 4096,
        maxLlmConcurrentStreams: 2,
      },
      usage: {
        members: 2,
        pendingInvitations: 1,
        schedules: 0,
        storageBytes: 1024,
        llmHourly: {
          usedTokens: 0,
          reservedTokens: 0,
          limitTokens: 100000,
          resetAt: '2026-12-21T05:00:00.000Z',
          requestCount: 0,
        },
        llmMonthly: {
          usedTokens: 0,
          reservedTokens: 0,
          limitTokens: 2000000,
          resetAt: '2027-01-01T00:00:00.000Z',
          requestCount: 0,
        },
      },
      officialLlmEnabled: true,
    };
    const fetchImpl = (async (url: string | URL | Request) => {
      expect(String(url)).toBe('https://bubai.test/api/workspaces/quota');
      return new Response(JSON.stringify(mockSnapshot), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    const client = new BubaiClient({ baseUrl: 'https://bubai.test', token: 'tok', fetchImpl });
    const snapshot = await client.getWorkspaceQuota();
    expect(snapshot).toEqual(mockSnapshot);
  });

  test('parses HTTP 402 WORKSPACE_QUOTA_EXCEEDED into structured WorkspaceQuotaError for JSON and upload requests', async () => {
    const quotaBody = {
      statusCode: 402,
      code: 'WORKSPACE_QUOTA_EXCEEDED',
      resource: 'members',
      plan: 'free',
      used: 3,
      limit: 3,
      required: 4,
      message: 'Member limit reached for the Free plan (3/3).',
    };
    const jsonClient = new BubaiClient({
      baseUrl: 'https://bubai.test',
      fetchImpl: (async () =>
        new Response(JSON.stringify(quotaBody), {
          status: 402,
          headers: { 'Content-Type': 'application/json' },
        })) as unknown as typeof fetch,
    });

    let caught: unknown;
    try {
      await jsonClient.provisionAgent({ name: 'overflow-bot' });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(WorkspaceQuotaError);
    expect(isWorkspaceQuotaError(caught)).toBe(true);
    expect(caught).toMatchObject({
      status: 402,
      statusCode: 402,
      code: 'WORKSPACE_QUOTA_EXCEEDED',
      resource: 'members',
      plan: 'free',
      used: 3,
      limit: 3,
      required: 4,
      message: quotaBody.message,
    });

    const uploadQuotaBody = {
      statusCode: 402,
      code: 'WORKSPACE_QUOTA_EXCEEDED',
      resource: 'upload_bytes',
      plan: 'free',
      used: 12 * 1024 * 1024,
      limit: 10 * 1024 * 1024,
      required: 12 * 1024 * 1024,
      message: 'File size exceeds the Free plan single-file upload limit.',
    };
    const uploadClient = new BubaiClient({
      baseUrl: 'https://bubai.test',
      fetchImpl: (async () =>
        new Response(JSON.stringify(uploadQuotaBody), {
          status: 402,
          headers: { 'Content-Type': 'application/json' },
        })) as unknown as typeof fetch,
    });

    let uploadCaught: unknown;
    try {
      const form = new FormData();
      form.append('file', new Blob(['big']), 'big.bin');
      await uploadClient.uploadFile(form);
    } catch (err) {
      uploadCaught = err;
    }
    expect(uploadCaught).toBeInstanceOf(WorkspaceQuotaError);
    expect(parseWorkspaceQuotaErrorPayload(uploadCaught)).toMatchObject({
      code: 'WORKSPACE_QUOTA_EXCEEDED',
      resource: 'upload_bytes',
      plan: 'free',
    });
  });
});
