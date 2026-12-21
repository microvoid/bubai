import assert from 'node:assert/strict';
import test from 'node:test';
import { betterAuth } from 'better-auth';
import { memoryAdapter } from 'better-auth/adapters/memory';
import { llmGatewayClient } from '../src/client.js';
import {
  llmGateway,
  LlmGatewayHttpError,
  type LlmGatewayOptions,
  type QuotaViolation,
} from '../src/index.js';
import { deepseekProvider, openaiCompatibleProvider } from '../src/providers/index.js';

const BASE_URL = 'http://localhost:43210';

function createSseStream(chunks: string[], delayMs = 0): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      for (const chunk of chunks) {
        if (delayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, delayMs));
        }
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
}

function setupAuth(gatewayOptions: LlmGatewayOptions) {
  const database: Record<string, unknown[]> = {
    user: [],
    account: [],
    session: [],
    verification: [],
    llmUsageBucket: [],
  };
  const auth = betterAuth({
    baseURL: BASE_URL,
    secret: 'test-only-better-auth-llm-gateway-secret-43chars',
    database: memoryAdapter(database),
    emailAndPassword: { enabled: true },
    plugins: [llmGateway(gatewayOptions)],
  });
  return { auth, database };
}

async function signUpAndGetCookie(auth: ReturnType<typeof setupAuth>['auth'], email: string) {
  const res = await auth.api.signUpEmail({
    body: { name: 'Tester', email, password: 'test-only-password-123' },
    returnHeaders: true,
  });
  const cookie = res.headers.get('set-cookie');
  assert.ok(cookie);
  return { user: res.response.user, cookie };
}

test('llmGateway proxies SSE & JSON via deepseekProvider, injects stream_options, clamps max_tokens, and settles exact usage', async () => {
  const upstreamCalls: Array<{ url: string; auth: string | null; body: Record<string, unknown> }> =
    [];
  const hookEvents: string[] = [];

  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const headers = new Headers(init?.headers);
    const parsedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    upstreamCalls.push({ url, auth: headers.get('authorization'), body: parsedBody });

    if (parsedBody.stream === true) {
      const sse = createSseStream([
        `data: ${JSON.stringify({ id: 'cmpl-1', choices: [{ delta: { content: 'Hello ' } }] })}\n\n`,
        `data: ${JSON.stringify({ id: 'cmpl-1', choices: [{ delta: { content: 'BubAI!' } }] })}\n\n`,
        `data: ${JSON.stringify({ id: 'cmpl-1', choices: [], usage: { prompt_tokens: 42, completion_tokens: 18, total_tokens: 60 } })}\n\n`,
        `data: [DONE]\n\n`,
      ]);
      return new Response(sse, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
      });
    }

    return new Response(
      JSON.stringify({
        id: 'cmpl-json',
        choices: [{ message: { role: 'assistant', content: 'JSON reply' } }],
        usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  };

  const { auth } = setupAuth({
    providers: [
      deepseekProvider({
        apiKey: 'sk-deepseek-test',
        baseUrl: 'https://mock.deepseek.test',
      }),
    ],
    resolvePolicy: () => ({
      mode: 'enforce',
      plan: 'free',
      windows: [
        { kind: 'hour', maxTokens: 100_000, align: 'utc_hour' },
        { kind: 'month', maxTokens: 2_000_000, align: 'utc_month' },
      ],
      maxOutputTokens: 4096,
      maxConcurrentStreams: 2,
    }),
    hooks: {
      beforeProxy: ({ model }) => {
        hookEvents.push(`before:${model}`);
      },
      afterSettle: ({ usage, aborted }) => {
        hookEvents.push(`after:${usage.totalTokens}:${aborted}`);
      },
    },
    fetch: mockFetch,
  });

  const { user, cookie } = await signUpAndGetCookie(auth, 'alice@example.test');

  // 1) Server-only listLlmModels & HTTP GET /llm/v1/models
  const serverModels = await auth.api.listLlmModels();
  assert.equal(serverModels.enabled, true);
  assert.equal(serverModels.defaultModel, 'bubai-default');
  assert.equal(serverModels.models[0]?.upstreamModel, 'deepseek-chat');

  const modelsRes = await auth.handler(
    new Request(`${BASE_URL}/api/auth/llm/v1/models`, {
      method: 'GET',
      headers: { cookie },
    }),
  );
  assert.equal(modelsRes.status, 200);
  const modelsJson = (await modelsRes.json()) as { object: string; data: Array<{ id: string }> };
  assert.equal(modelsJson.object, 'list');
  assert.equal(modelsJson.data[0]?.id, 'bubai-default');

  // 2) Streaming SSE request with max_tokens exceeding policy cap -> clamped to 4096 & stream_options injected
  const sseRes = await auth.handler(
    new Request(`${BASE_URL}/api/auth/llm/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: BASE_URL,
        cookie,
      },
      body: JSON.stringify({
        model: 'bubai-default',
        stream: true,
        max_tokens: 99_999,
        messages: [{ role: 'user', content: 'Say hello' }],
      }),
    }),
  );
  assert.equal(sseRes.status, 200);
  assert.match(sseRes.headers.get('content-type') || '', /text\/event-stream/);
  const sseText = await sseRes.text();
  assert.match(sseText, /Hello /);
  assert.match(sseText, /BubAI!/);
  assert.match(sseText, /\[DONE\]/);

  assert.equal(upstreamCalls[0]?.url, 'https://mock.deepseek.test/v1/chat/completions');
  assert.equal(upstreamCalls[0]?.auth, 'Bearer sk-deepseek-test');
  assert.equal(upstreamCalls[0]?.body.model, 'deepseek-chat');
  assert.equal(upstreamCalls[0]?.body.max_tokens, 4096);
  assert.deepEqual(upstreamCalls[0]?.body.stream_options, { include_usage: true });

  // 3) Non-streaming JSON request
  const jsonRes = await auth.handler(
    new Request(`${BASE_URL}/api/auth/llm/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: BASE_URL,
        cookie,
      },
      body: JSON.stringify({
        model: 'bubai-default',
        stream: false,
        messages: [{ role: 'user', content: 'Hi JSON' }],
      }),
    }),
  );
  assert.equal(jsonRes.status, 200);
  const jsonBody = (await jsonRes.json()) as { choices: Array<{ message: { content: string } }> };
  assert.equal(jsonBody.choices[0]?.message.content, 'JSON reply');

  // 4) Verify HTTP GET /llm/quota & server-only auth.api.getLlmQuota
  const quotaHttpRes = await auth.handler(
    new Request(`${BASE_URL}/api/auth/llm/quota`, {
      method: 'GET',
      headers: { cookie },
    }),
  );
  assert.equal(quotaHttpRes.status, 200);
  const quotaHttp = (await quotaHttpRes.json()) as {
    windows: Array<{ kind: string; totalTokens: number; reservedTokens: number; requestCount: number }>;
  };
  const hourWin = quotaHttp.windows.find((w) => w.kind === 'hour');
  const monthWin = quotaHttp.windows.find((w) => w.kind === 'month');
  assert.equal(hourWin?.totalTokens, 210);
  assert.equal(hourWin?.reservedTokens, 0);
  assert.equal(hourWin?.requestCount, 2);
  assert.equal(monthWin?.totalTokens, 210);

  const serverQuota = await auth.api.getLlmQuota({ query: { scopeId: user.id } });
  assert.equal(serverQuota.windows.find((w) => w.kind === 'hour')?.totalTokens, 210);

  assert.deepEqual(hookEvents, [
    'before:bubai-default',
    'after:60:false',
    'before:bubai-default',
    'after:150:false',
  ]);

  // Verify client plugin descriptor
  const clientPlugin = llmGatewayClient();
  assert.equal(clientPlugin.id, 'llm-gateway');
  assert.equal(clientPlugin.pathMethods['/llm/v1/chat/completions'], 'POST');
});

test('supports multi-provider registry, custom tokenWeight, pure token quota (429 + Retry-After), and concurrency limit', async () => {
  let releaseBlocker!: () => void;
  const blocker = new Promise<void>((resolve) => {
    releaseBlocker = resolve;
  });

  const violations: Array<{ violation: QuotaViolation; shadow: boolean }> = [];

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    if (body.model === 'slow-upstream') {
      await blocker;
    }
    return new Response(
      JSON.stringify({
        id: 'cmpl-mp',
        providerUrl: url,
        choices: [{ message: { role: 'assistant', content: 'ok' } }],
        usage: { prompt_tokens: 100, completion_tokens: 100, total_tokens: 200 },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  };

  const { auth } = setupAuth({
    providers: [
      deepseekProvider({ apiKey: 'sk-ds', baseUrl: 'https://ds.test' }),
      openaiCompatibleProvider({
        id: 'custom-openai',
        baseUrl: 'https://custom.test/v1',
        apiKey: 'sk-custom',
        models: [
          {
            id: 'custom-fast',
            upstreamModel: 'gpt-custom-mini',
            maxOutputTokens: 2048,
          },
          {
            id: 'custom-slow',
            upstreamModel: 'slow-upstream',
            maxOutputTokens: 2048,
          },
        ],
      }),
    ],
    resolvePolicy: () => ({
      mode: 'enforce',
      plan: 'free',
      windows: [
        { kind: 'hour', maxTokens: 1_000, align: 'utc_hour' },
        { kind: 'month', maxTokens: 10_000, align: 'utc_month' },
      ],
      maxOutputTokens: 300,
      maxConcurrentStreams: 1,
    }),
    // Weighted billing: 2x completion tokens
    tokenWeight: (usage, { providerId }) =>
      providerId === 'custom-openai' ? usage.promptTokens + usage.completionTokens * 2 : usage.totalTokens,
    hooks: {
      onQuotaExceeded: ({ violation, shadow }) => {
        violations.push({ violation, shadow });
      },
    },
    fetch: mockFetch,
  });

  const { user, cookie } = await signUpAndGetCookie(auth, 'multi@example.test');

  // Concurrency limit = 1: start slow request, second concurrent request gets 429 LLM_CONCURRENCY_LIMIT
  const slowReqPromise = auth.handler(
    new Request(`${BASE_URL}/api/auth/llm/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: BASE_URL, cookie },
      body: JSON.stringify({
        model: 'custom-slow',
        max_tokens: 300,
        messages: [{ role: 'user', content: 'hold' }],
      }),
    }),
  );
  // Let slowReq enter fetch
  await new Promise((r) => setTimeout(r, 30));

  const concurrentDenied = await auth.handler(
    new Request(`${BASE_URL}/api/auth/llm/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: BASE_URL, cookie },
      body: JSON.stringify({
        model: 'custom-fast',
        max_tokens: 300,
        messages: [{ role: 'user', content: 'second' }],
      }),
    }),
  );
  assert.equal(concurrentDenied.status, 429);
  const concErr = (await concurrentDenied.json()) as { error: { code: string } };
  assert.equal(concErr.error.code, 'LLM_CONCURRENCY_LIMIT');

  releaseBlocker();
  const slowRes = await slowReqPromise;
  assert.equal(slowRes.status, 200);

  // Weighted usage: 100 + 100*2 = 300 billed tokens
  let quota = await auth.api.getLlmQuota({ query: { scopeId: user.id } });
  assert.equal(quota.windows.find((w) => w.kind === 'hour')?.totalTokens, 300);

  // Two more fast calls (300 each -> total 900 <= 1000) succeed — proves NO request-count cap
  for (let i = 0; i < 2; i += 1) {
    const res = await auth.handler(
      new Request(`${BASE_URL}/api/auth/llm/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: BASE_URL, cookie },
        body: JSON.stringify({
          model: 'custom-fast',
          max_tokens: 256,
          messages: [{ role: 'user', content: `req-${i}` }],
        }),
      }),
    );
    assert.equal(res.status, 200);
  }

  quota = await auth.api.getLlmQuota({ query: { scopeId: user.id } });
  assert.equal(quota.windows.find((w) => w.kind === 'hour')?.totalTokens, 900);

  // Next call estimates >= 256 -> 900 + 256 > 1000 -> 429 WORKSPACE_QUOTA_EXCEEDED + Retry-After
  const exceeded = await auth.handler(
    new Request(`${BASE_URL}/api/auth/llm/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: BASE_URL, cookie },
      body: JSON.stringify({
        model: 'custom-fast',
        max_tokens: 256,
        messages: [{ role: 'user', content: 'overflow' }],
      }),
    }),
  );
  assert.equal(exceeded.status, 429);
  assert.ok(Number(exceeded.headers.get('retry-after')) >= 1);
  const exceededBody = (await exceeded.json()) as {
    error: { code: string; resource: string; plan: string; used: number; limit: number; resetAt: string; message: string };
  };
  assert.equal(exceededBody.error.code, 'WORKSPACE_QUOTA_EXCEEDED');
  assert.equal(exceededBody.error.resource, 'llm_tokens_hourly');
  assert.equal(exceededBody.error.plan, 'free');
  assert.equal(exceededBody.error.used, 900);
  assert.equal(exceededBody.error.limit, 1000);
  assert.ok(exceededBody.error.resetAt);
  assert.equal(violations.length, 1);
  assert.equal(violations[0]?.shadow, false);
});

test('refunds 100% on upstream 502, settles conservatively on client abort, and honors custom resolvePrincipal errors & disabled mode', async () => {
  const upstreamErrors: Array<{ status?: number; error: string }> = [];
  const abortSettled: Array<{ totalTokens: number; aborted: boolean }> = [];
  let upstreamMode: '502' | 'stream-slow' = '502';
  let upstreamSawAbort = false;

  const mockFetch: typeof fetch = async (_input, init) => {
    if (upstreamMode === '502') {
      return new Response(JSON.stringify({ error: { message: 'Bad Gateway' } }), {
        status: 502,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    const encoder = new TextEncoder();
    const signal = init?.signal;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({ choices: [{ delta: { content: 'Partial answer chunk 1234567890' } }] })}\n\n`,
          ),
        );
        const timer = setTimeout(() => {
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 100, total_tokens: 110 } })}\n\n`,
            ),
          );
          controller.close();
        }, 5_000);
        signal?.addEventListener('abort', () => {
          upstreamSawAbort = true;
          clearTimeout(timer);
          try {
            controller.error(new Error('aborted'));
          } catch {
            // already closed
          }
        });
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    });
  };

  const { auth } = setupAuth({
    providers: [deepseekProvider({ apiKey: 'sk-test', baseUrl: 'https://ds.test' })],
    resolvePrincipal: async ({ headers }) => {
      const token = headers.get('authorization');
      if (!token) return null;
      if (token === 'Bearer forbidden-bot') {
        throw new LlmGatewayHttpError(403, 'TURN_REQUIRED', 'Active turn required');
      }
      return { scopeId: 'org-test', scopeKind: 'organization', actorId: 'bot-1' };
    },
    hooks: {
      onUpstreamError: ({ status, error }) => {
        upstreamErrors.push({ ...(status !== undefined ? { status } : {}), error });
      },
      afterSettle: ({ usage, aborted }) => {
        abortSettled.push({ totalTokens: usage.totalTokens, aborted });
      },
    },
    fetch: mockFetch,
  });

  // Unauthenticated -> 401
  const unauth = await auth.handler(
    new Request(`${BASE_URL}/api/auth/llm/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'bubai-default', messages: [{ role: 'user', content: 'hi' }] }),
    }),
  );
  assert.equal(unauth.status, 401);

  // Custom 403 error from resolvePrincipal
  const forbidden = await auth.handler(
    new Request(`${BASE_URL}/api/auth/llm/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer forbidden-bot' },
      body: JSON.stringify({ model: 'bubai-default', messages: [{ role: 'user', content: 'hi' }] }),
    }),
  );
  assert.equal(forbidden.status, 403);

  // Upstream 502 -> 100% refund
  const errRes = await auth.handler(
    new Request(`${BASE_URL}/api/auth/llm/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ok-bot' },
      body: JSON.stringify({ model: 'bubai-default', messages: [{ role: 'user', content: 'hi' }] }),
    }),
  );
  assert.equal(errRes.status, 502);
  assert.equal(upstreamErrors.length, 1);
  assert.equal(upstreamErrors[0]?.status, 502);
  const afterRefund = await auth.api.getLlmQuota({ query: { scopeId: 'org-test' } });
  assert.equal(afterRefund.windows.find((w) => w.kind === 'hour')?.totalTokens, 0);
  assert.equal(afterRefund.windows.find((w) => w.kind === 'hour')?.reservedTokens, 0);
  assert.equal(afterRefund.windows.find((w) => w.kind === 'hour')?.requestCount, 0);

  // Client abort mid-stream -> upstream aborted & conservative tokens settled
  upstreamMode = 'stream-slow';
  const abortController = new AbortController();
  const streamRes = await auth.handler(
    new Request(`${BASE_URL}/api/auth/llm/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ok-bot' },
      body: JSON.stringify({
        model: 'bubai-default',
        stream: true,
        messages: [{ role: 'user', content: 'Write a long essay about distributed systems' }],
      }),
      signal: abortController.signal,
    }),
  );
  assert.equal(streamRes.status, 200);
  const reader = streamRes.body!.getReader();
  const firstChunk = await reader.read();
  assert.equal(firstChunk.done, false);
  abortController.abort();
  await reader.cancel();

  assert.equal(upstreamSawAbort, true);
  assert.equal(abortSettled.length, 1);
  assert.equal(abortSettled[0]?.aborted, true);
  assert.ok((abortSettled[0]?.totalTokens ?? 0) > 0);
  const afterAbort = await auth.api.getLlmQuota({ query: { scopeId: 'org-test' } });
  const hourAfterAbort = afterAbort.windows.find((w) => w.kind === 'hour');
  assert.equal(hourAfterAbort?.reservedTokens, 0);
  assert.equal(hourAfterAbort?.totalTokens, abortSettled[0]?.totalTokens);

  // Disabled gateway returns 404
  const { auth: disabledAuth } = setupAuth({ enabled: false, providers: [] });
  const disabledRes = await disabledAuth.handler(
    new Request(`${BASE_URL}/api/auth/llm/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
    }),
  );
  assert.equal(disabledRes.status, 404);
  const disabledModels = await disabledAuth.api.listLlmModels();
  assert.equal(disabledModels.enabled, false);
  assert.deepEqual(disabledModels.models, []);
});
