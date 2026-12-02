import { createHmac } from 'node:crypto';
import { describe, expect, test } from 'bun:test';
import type { StandardTurnEvent } from '../../core/types.js';
import { createWebhookHandler, signWebhookPayload, verifyWebhookSignature } from './index.js';

function sampleEvent(): StandardTurnEvent {
  return {
    eventId: 'evt_test_1',
    type: 'turn.requested',
    botId: 'bot_webhook_1',
    externalId: 'webhook-cf-worker-1',
    turnId: 'msg_turn_1',
    channel: {
      id: 'ch_1',
      name: 'general',
      kind: 'channel',
      topic: '',
      replyMode: 'mention',
    },
    threadId: 'thread_1',
    triggerMessage: {
      id: 'msg_user_1',
      senderId: 'user_1',
      senderName: 'whistleryz',
      content: '@WorkerBot hello',
      attachments: [],
    },
    replyTarget: {
      channelId: 'ch_1',
      threadId: 'thread_1',
      messageId: 'msg_turn_1',
    },
    history: [],
    outboundApi: {
      endpoint: 'https://bubai.app/api/bot/messages',
      progressEndpoint: 'https://bubai.app/api/bot/messages/msg_turn_1/progress',
      botId: 'bot_webhook_1',
      channelId: 'ch_1',
      threadId: 'thread_1',
      placeholderMessageId: 'msg_turn_1',
    },
  };
}

describe('transports/webhook verify', () => {
  test('matches Node crypto HMAC-SHA256 used by apps/api WebhookAgentAdapter', async () => {
    const secret = 'whsec_test_secret_123';
    const body = JSON.stringify(sampleEvent());
    const expected = `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;

    const actual = await signWebhookPayload(secret, body);
    expect(actual).toBe(expected);
    expect(await verifyWebhookSignature(secret, body, expected)).toBe(true);
    expect(await verifyWebhookSignature(secret, `${body} `, expected)).toBe(false);
    expect(await verifyWebhookSignature(secret, body, 'sha256=deadbeef')).toBe(false);
    expect(await verifyWebhookSignature(secret, body, null)).toBe(false);
  });
});

describe('transports/webhook handler', () => {
  test('rejects non-POST, invalid signature, and malformed JSON', async () => {
    const handler = createWebhookHandler({
      secret: 'topsecret',
      onTurn: async () => 'ok',
    });

    const getRes = await handler(new Request('https://worker.example/webhook', { method: 'GET' }));
    expect(getRes.status).toBe(405);

    const badSigRes = await handler(
      new Request('https://worker.example/webhook', {
        method: 'POST',
        headers: { 'x-bubai-signature': 'sha256=invalid' },
        body: '{}',
      }),
    );
    expect(badSigRes.status).toBe(401);

    const invalidJsonBody = '{not-json';
    const validSig = await signWebhookPayload('topsecret', invalidJsonBody);
    const badJsonRes = await handler(
      new Request('https://worker.example/webhook', {
        method: 'POST',
        headers: { 'x-bubai-signature': validSig },
        body: invalidJsonBody,
      }),
    );
    expect(badJsonRes.status).toBe(400);
  });

  test('Cloudflare Worker background mode returns 202 and settles via waitUntil + outboundApi', async () => {
    const calls: Array<{ url: string; auth: string | null; body: Record<string, unknown> }> = [];
    const mockFetch: typeof fetch = (async (input, init) => {
      const headers = new Headers(init?.headers);
      calls.push({
        url: String(input),
        auth: headers.get('authorization'),
        body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
      });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    const secret = 'worker-secret';
    const handler = createWebhookHandler({
      secret,
      botToken: 'bot_tok_xyz',
      fetch: mockFetch,
      async onTurn(ctx) {
        await ctx.progress({
          activeLabel: 'Querying docs',
          toolCount: 1,
          steps: [{ id: 's1', kind: 'search', label: 'Querying docs', status: 'running' }],
        });
        return `Echo: ${ctx.event.triggerMessage.content}`;
      },
    });

    const event = sampleEvent();
    const rawBody = JSON.stringify(event);
    const signature = await signWebhookPayload(secret, rawBody);

    const pending: Promise<unknown>[] = [];
    const response = await handler(
      new Request('https://worker.example/webhook', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-bubai-signature': signature,
        },
        body: rawBody,
      }),
      { waitUntil: (p) => pending.push(p) },
    );

    expect(response.status).toBe(202);
    expect(pending.length).toBe(1);
    await Promise.all(pending);

    expect(calls.length).toBe(2);
    expect(calls[0]!.url).toBe('https://bubai.app/api/bot/messages/msg_turn_1/progress');
    expect(calls[0]!.auth).toBe('Bearer bot_tok_xyz');
    expect(calls[1]!.url).toBe('https://bubai.app/api/bot/messages');
    expect(calls[1]!.body).toMatchObject({
      botId: 'bot_webhook_1',
      channelId: 'ch_1',
      threadId: 'thread_1',
      messageId: 'msg_turn_1',
      content: 'Echo: @WorkerBot hello',
    });
  });

  test('sync mode awaits execution and reports errors via complete endpoint with failed status', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const mockFetch: typeof fetch = (async (input, init) => {
      calls.push({
        url: String(input),
        body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
      });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    const errors: unknown[] = [];
    const handler = createWebhookHandler({
      mode: 'sync',
      fetch: mockFetch,
      onError: (err) => errors.push(err),
      async onTurn() {
        throw new Error('Upstream LLM timed out');
      },
    });

    const res = await handler(
      new Request('https://vps.example/webhook', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(sampleEvent()),
      }),
    );

    expect(res.status).toBe(200);
    expect(errors.length).toBe(1);
    expect(calls.length).toBe(1);
    expect(calls[0]!.url).toBe('https://bubai.app/api/bot/messages/msg_turn_1/complete');
    expect(calls[0]!.body).toMatchObject({
      content: 'Upstream LLM timed out',
      status: 'failed',
    });
  });

  test('does not double-send when onTurn calls ctx.reply() directly', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const mockFetch: typeof fetch = (async (input, init) => {
      calls.push({
        url: String(input),
        body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
      });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    const handler = createWebhookHandler({
      mode: 'sync',
      fetch: mockFetch,
      async onTurn(ctx) {
        await ctx.reply('Sent directly');
        return 'Should not be sent again';
      },
    });

    const res = await handler(
      new Request('https://vps.example/webhook', {
        method: 'POST',
        body: JSON.stringify(sampleEvent()),
      }),
    );

    expect(res.status).toBe(200);
    expect(calls.length).toBe(1);
    expect(calls[0]!.body.content).toBe('Sent directly');
  });
});
