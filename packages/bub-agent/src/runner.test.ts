import { expect, test } from 'bun:test';
import { createBubAgentRunner, formatFriendlyGatewayQuotaError, parseGatewayQuotaError } from './runner.js';
import { resolveModel } from './config.js';

function reply(text: string) {
  const chunk = {
    choices: [
      {
        index: 0,
        delta: { role: 'assistant', content: text },
        finish_reason: 'stop',
      },
    ],
  };
  return new Response('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n', {
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

test('Pi serializes conversation history, settles errors and aborts pending model requests', async () => {
  const seen: number[] = [];
  const model = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const body = (await req.json()) as { messages: unknown[] };
      seen.push(body.messages.length);
      return reply('hello');
    },
  });
  const config = {
    provider: 'openai',
    model: 'fixture',
    baseUrl: model.url.href,
    apiKey: 'dummy',
  };
  const provider = createBubAgentRunner(config, { concurrency: 2 });
  const invoke = (p: typeof provider, content: string, timeout = 3000) =>
    p.run({
      bindingKey: 'thread',
      content,
      signal: AbortSignal.timeout(timeout),
    });
  try {
    const results = await Promise.all([invoke(provider, 'first'), invoke(provider, 'second')]);
    expect(results.map((r) => r.content)).toEqual(['hello', 'hello']);
    expect(seen[1]).toBe(seen[0]! + 2);
    const broken = createBubAgentRunner(config, {
      streamFn() {
        throw new Error('fixture failure for ' + config.apiKey);
      },
    });
    expect(await invoke(broken, 'error')).toMatchObject({
      status: 'failed',
      content: expect.stringContaining('[redacted]'),
    });
    model.reload({ fetch: () => new Promise<Response>(() => {}) });
    const slow = createBubAgentRunner(config);
    expect((await invoke(slow, 'timeout', 80)).status).toBe('timeout');
    const pending = invoke(provider, 'cancel');
    provider.stop();
    expect((await pending).status).toBe('failed');
  } finally {
    model.stop(true);
    provider.stop();
  }
});

test('in-memory host receives tool progress and a notice', async () => {
  const { registerFauxProvider, fauxAssistantMessage, fauxToolCall, streamSimple } =
    await import('@mariozechner/pi-ai');
  const faux = registerFauxProvider();
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall('send_notice', { text: 'working' }), {
      stopReason: 'toolUse',
    }),
    fauxAssistantMessage('finished'),
  ]);
  const provider = createBubAgentRunner(
    { provider: 'openai', model: 'gpt-4o-mini', apiKey: 'test' },
    {
      streamFn: (_model, context, options) => streamSimple(faux.getModel(), context, options),
    },
  );
  try {
    const states: string[] = [];
    const notices: string[] = [];
    const result = await provider.run(
      {
        bindingKey: 'test',
        content: 'tool test',
        profile: {
          id: 'custom',
          name: 'fixture',
          allowedBins: [process.execPath],
          skillPaths: [],
          systemPrompt: '',
        },
        files: { inputs: [], output: process.cwd() },
      },
      {
        sendNotice: async (text) => {
          notices.push(text);
        },
        onProgress: async (snapshot) => {
          states.push(snapshot.steps[0]!.status);
        },
      },
    );
    expect(states).toEqual(['running', 'done']);
    expect(notices).toEqual(['working']);
    expect(result.content).toBe('finished');
  } finally {
    provider.stop();
    faux.unregister();
  }
});

test('model credentials stay scoped to the endpoint and allow dynamic bot keys for bub-login same-origin models', () => {
  const config = {
    piModel: { model: 'test', provider: 'openai', apiKey: 'private' },
  };
  expect(() => resolveModel(config, { BUBAI_LLM_BASE_URL: 'http://other' })).toThrow('BUBAI_LLM_API_KEY');

  // Hosted bub-login model enforces same-origin with serverUrl and allows dynamic per-turn bot_ apiKey
  const hosted = resolveModel(
    {
      serverUrl: 'https://bubai.example',
      piModel: {
        auth: 'bub-login',
        provider: 'bubai',
        model: 'bubai-default',
        baseUrl: 'https://bubai.example/api/auth/llm/v1',
      },
    },
    {},
  );
  expect(hosted).toMatchObject({
    auth: 'bub-login',
    provider: 'bubai',
    model: 'bubai-default',
    baseUrl: 'https://bubai.example/api/auth/llm/v1',
    vision: false,
  });

  // Cross-origin bub-login baseUrl must be rejected
  expect(() =>
    resolveModel(
      {
        serverUrl: 'https://bubai.example',
        piModel: {
          auth: 'bub-login',
          provider: 'bubai',
          model: 'bubai-default',
          baseUrl: 'https://evil.example/api/auth/llm/v1',
        },
      },
      {},
    ),
  ).toThrow('logged-in BubAI server origin');
});

test('concurrent turns isolate per-turn apiKey and X-Bubai-Turn-Id headers with zero cross-talk', async () => {
  const observed: Array<{ auth: string | null; turnId: string | null; prompt: string }> = [];
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const body = (await req.json()) as { messages: Array<{ role: string; content: unknown }> };
      const userMsg = body.messages.find((m) => m.role === 'user')?.content ?? '';
      const promptText = typeof userMsg === 'string' ? userMsg : JSON.stringify(userMsg);
      const turnId = req.headers.get('x-bubai-turn-id');
      const auth = req.headers.get('authorization');
      if (turnId === 'turn-alpha') {
        await Bun.sleep(40);
      }
      observed.push({ auth, turnId, prompt: promptText });
      return reply(`ack:${turnId}`);
    },
  });

  const runner = createBubAgentRunner(
    {
      auth: 'bub-login',
      provider: 'bubai',
      model: 'bubai-default',
      baseUrl: `${server.url.origin}/api/auth/llm/v1`,
    },
    { concurrency: 4 },
  );

  try {
    const [resA, resB] = await Promise.all([
      runner.run({
        bindingKey: 'binding-alpha',
        content: 'hello alpha',
        apiKey: 'bot_key_alpha',
        headers: { 'X-Bubai-Turn-Id': 'turn-alpha' },
      }),
      runner.run({
        bindingKey: 'binding-beta',
        content: 'hello beta',
        apiKey: 'bot_key_beta',
        headers: { 'X-Bubai-Turn-Id': 'turn-beta' },
      }),
    ]);

    expect(resA).toEqual({ status: 'completed', content: 'ack:turn-alpha' });
    expect(resB).toEqual({ status: 'completed', content: 'ack:turn-beta' });

    const alphaCall = observed.find((c) => c.prompt.includes('hello alpha'));
    const betaCall = observed.find((c) => c.prompt.includes('hello beta'));
    expect(alphaCall?.auth).toBe('Bearer bot_key_alpha');
    expect(alphaCall?.turnId).toBe('turn-alpha');
    expect(betaCall?.auth).toBe('Bearer bot_key_beta');
    expect(betaCall?.turnId).toBe('turn-beta');
  } finally {
    runner.stop();
    server.stop(true);
  }
});

test('formats gateway 429 quota & concurrency errors into friendly human text and adds vision limitation notice for images', async () => {
  const futureReset = new Date(Date.now() + 30 * 60_000).toISOString();
  let mode: 'hourly-429' | 'concurrency-429' | 'vision-ok' = 'hourly-429';
  let capturedSystem = '';

  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === '/api/auth/llm/quota') {
        return Response.json({
          plan: 'free',
          maxConcurrentStreams: 2,
          windows: [
            { kind: 'hour', totalTokens: 100_420, reservedTokens: 0, limitTokens: 100_000, resetAt: futureReset },
            { kind: 'month', totalTokens: 500_000, reservedTokens: 0, limitTokens: 2_000_000, resetAt: futureReset },
          ],
        });
      }
      const body = (await req.json()) as { messages: Array<{ role: string; content: string }> };
      capturedSystem = body.messages.find((m) => m.role === 'system')?.content ?? '';
      if (mode === 'hourly-429') {
        return new Response(
          JSON.stringify({
            error: {
              code: 'WORKSPACE_QUOTA_EXCEEDED',
              resource: 'llm_tokens_hourly',
              plan: 'free',
              used: 100_420,
              limit: 100_000,
              resetAt: futureReset,
              message: 'Hourly official AI token quota exceeded',
            },
          }),
          { status: 429, headers: { 'Content-Type': 'application/json', 'Retry-After': '1800' } },
        );
      }
      if (mode === 'concurrency-429') {
        return new Response(
          JSON.stringify({
            error: {
              code: 'LLM_CONCURRENCY_LIMIT',
              resource: 'llm_concurrent_streams',
              plan: 'free',
              used: 2,
              limit: 2,
              message: 'Too many concurrent official AI streams',
            },
          }),
          { status: 429, headers: { 'Content-Type': 'application/json', 'Retry-After': '5' } },
        );
      }
      return reply('I cannot directly inspect images, please describe it.');
    },
  });

  const runner = createBubAgentRunner({
    auth: 'bub-login',
    provider: 'bubai',
    model: 'bubai-default',
    baseUrl: `${server.url.origin}/api/auth/llm/v1`,
    vision: false,
  });

  try {
    // 1) Hourly 429 -> friendly Chinese message with usage, reset hint, and BYOK command (no raw JSON)
    const hourlyRes = await runner.run({
      bindingKey: 'quota-1',
      content: 'hi',
      apiKey: 'bot_quota_key',
      headers: { 'X-Bubai-Turn-Id': 'turn-q1' },
    });
    expect(hourlyRes.status).toBe('failed');
    expect(hourlyRes.content).toContain('本小时');
    expect(hourlyRes.content).toContain('100,420');
    expect(hourlyRes.content).toContain('100,000');
    expect(hourlyRes.content).toContain('bub config set --llm-provider');
    expect(hourlyRes.content).not.toContain('"WORKSPACE_QUOTA_EXCEEDED"');

    // 2) Concurrency 429 -> friendly Chinese concurrency guidance
    mode = 'concurrency-429';
    const concRes = await runner.run({
      bindingKey: 'quota-2',
      content: 'hi',
      apiKey: 'bot_quota_key',
      headers: { 'X-Bubai-Turn-Id': 'turn-q2' },
    });
    expect(concRes.status).toBe('failed');
    expect(concRes.content).toContain('并发上限');
    expect(concRes.content).toContain('2');
    expect(concRes.content).toContain('bub config set --llm-provider');
    expect(concRes.content).not.toContain('"LLM_CONCURRENCY_LIMIT"');

    // Direct parser test for monthly JSON payload
    const monthlyParsed = parseGatewayQuotaError(
      JSON.stringify({
        error: {
          code: 'WORKSPACE_QUOTA_EXCEEDED',
          resource: 'llm_tokens_monthly',
          used: 2_000_500,
          limit: 2_000_000,
          resetAt: futureReset,
        },
      }),
    );
    expect(monthlyParsed?.resource).toBe('llm_tokens_monthly');
    expect(formatFriendlyGatewayQuotaError(monthlyParsed!)).toContain('本月');

    // 3) Image attachment when vision === false injects explicit limitation notice into system prompt
    mode = 'vision-ok';
    const imgRes = await runner.run({
      bindingKey: 'vision-1',
      content: 'What is in this screenshot?',
      apiKey: 'bot_quota_key',
      headers: { 'X-Bubai-Turn-Id': 'turn-v1' },
      files: { inputs: ['/tmp/screenshot.png'], output: '/tmp' },
    });
    expect(imgRes.status).toBe('completed');
    expect(capturedSystem).toContain('screenshot.png');
    expect(capturedSystem).toContain('vision=false');
  } finally {
    runner.stop();
    server.stop(true);
  }
});

test('accumulates multi-step AssistantMessage usage across tool calls in a single turn', async () => {
  const { registerFauxProvider, fauxAssistantMessage, fauxToolCall, streamSimple } =
    await import('@mariozechner/pi-ai');
  const faux = registerFauxProvider();
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall('send_notice', { text: 'step 1' }), {
      stopReason: 'toolUse',
    }),
    fauxAssistantMessage('done with usage'),
  ]);
  const runner = createBubAgentRunner(
    {
      provider: 'openai',
      model: 'gpt-4o-mini',
      apiKey: 'test',
    },
    {
      streamFn: (_model, context, options) => streamSimple(faux.getModel(), context, options),
    },
  );
  try {
    const res = await runner.run(
      {
        bindingKey: 'usage-multi-step',
        content: 'compute usage',
        profile: {
          id: 'custom',
          name: 'fixture',
          allowedBins: [process.execPath],
          skillPaths: [],
          systemPrompt: '',
        },
        files: { inputs: [], output: process.cwd() },
      },
      { sendNotice: async () => {} },
    );
    expect(res.status).toBe('completed');
    expect(res.content).toBe('done with usage');
    expect(res.usage).toMatchObject({
      v: 1,
      provider: 'faux',
      model: 'faux-1',
      llmCalls: 2,
      source: 'pi_sdk',
    });
    expect(res.usage!.totalTokens).toBe(
      res.usage!.uncachedInputTokens! +
        (res.usage!.cacheReadTokens ?? 0) +
        (res.usage!.cacheWriteTokens ?? 0) +
        res.usage!.outputTokens!,
    );
    expect(res.usage!.totalTokens).toBeGreaterThan(0);
    expect(res.usage!.contextWindowTokens).toBeGreaterThan(0);
  } finally {
    runner.stop();
    faux.unregister();
  }
});

test('PiBot runner live-steers at tool boundary into active Agent with 0 extra turns, isolates cross-binding keys, and recovers unconsumed steers on close race (N1/N4)', async () => {
  const { registerFauxProvider, fauxAssistantMessage, fauxToolCall, streamSimple } =
    await import('@mariozechner/pi-ai');
  const faux = registerFauxProvider();
  const toolGate = Promise.withResolvers<void>();
  const toolEntered = Promise.withResolvers<void>();
  const seenContexts: Array<Array<{ role: string; content: unknown }>> = [];

  faux.setResponses([
    fauxAssistantMessage(fauxToolCall('send_notice', { text: 'step-in-progress' }), {
      stopReason: 'toolUse',
    }),
    fauxAssistantMessage('merged-steer-reply'),
  ]);

  const runner = createBubAgentRunner(
    { provider: 'openai', model: 'gpt-4o-mini', apiKey: 'test' },
    {
      concurrency: 'host',
      streamFn: (_model, context, options) => {
        seenContexts.push(
          context.messages.map((m) => ({ role: m.role, content: m.content })),
        );
        return streamSimple(faux.getModel(), context, options);
      },
    },
  );

  try {
    // 1. Live mid-turn steer during active tool execution
    const runPromise = runner.run(
      {
        bindingKey: 'thread-alpha',
        content: 'initial task',
        profile: {
          id: 'custom',
          name: 'fixture',
          allowedBins: [process.execPath],
          skillPaths: [],
          systemPrompt: '',
        },
        files: { inputs: [], output: process.cwd() },
      },
      {
        sendNotice: async () => {
          toolEntered.resolve();
          await toolGate.promise;
        },
      },
    );

    await toolEntered.promise;
    expect(runner.isSteeringOpen('thread-alpha')).toBe(true);
    // Cross-binding isolation (N4): unrelated key has no active run
    expect(runner.steer('thread-beta', { turnId: 'other-1', text: 'wrong thread' })).toEqual({
      accepted: false,
      reason: 'no_active_run',
    });

    // Inject steer message with local file attachment while tool is paused
    const steerRes = runner.steer('thread-alpha', {
      turnId: 'turn-steered-2',
      messageId: 'msg-steered-2',
      senderName: 'alice',
      senderRole: 'human',
      text: 'also include p0 regression check',
      files: ['/tmp/p0-log.txt'],
    });
    expect(steerRes).toEqual({ accepted: true });

    toolGate.resolve();
    const res = await runPromise;
    expect(res.status).toBe('completed');
    expect(res.content).toBe('merged-steer-reply');

    // Second LLM call in the SAME turn must have received the steered message + attachment path!
    expect(seenContexts).toHaveLength(2);
    const secondCallSerialized = JSON.stringify(seenContexts[1]);
    expect(secondCallSerialized).toContain('also include p0 regression check');
    expect(secondCallSerialized).toContain('/tmp/p0-log.txt');
    expect(runner.drainUnconsumedSteers('thread-alpha')).toEqual([]);
    expect(runner.isSteeringOpen('thread-alpha')).toBe(false);

    // 2. Negative N1: steer injected right before abort/failure without message_start is returned by drainUnconsumedSteers()
    const abortGate = Promise.withResolvers<void>();
    const abortEntered = Promise.withResolvers<void>();
    const raceController = new AbortController();
    const raceRunner = createBubAgentRunner(
      { provider: 'openai', model: 'gpt-4o-mini', apiKey: 'test' },
      {
        concurrency: 'host',
        streamFn: () => {
          abortEntered.resolve();
          return (async function* () {
            await abortGate.promise;
            throw new Error('aborted before next loop boundary');
          })() as never;
        },
      },
    );
    try {
      const racePromise = raceRunner.run({
        bindingKey: 'thread-race',
        content: 'race turn',
        signal: raceController.signal,
      });
      await abortEntered.promise;
      expect(
        raceRunner.steer('thread-race', {
          turnId: 'turn-race-unconsumed',
          messageId: 'msg-race-2',
          text: 'must not be dropped',
        }),
      ).toEqual({ accepted: true });
      abortGate.resolve();
      const raceRes = await racePromise;
      expect(raceRes.status).toBe('failed');
      // Because message_start never fired for turn-race-unconsumed, runner hands it back for atomic inbox fallback!
      expect(raceRunner.drainUnconsumedSteers('thread-race')).toEqual(['turn-race-unconsumed']);
      expect(raceRunner.drainUnconsumedSteers('thread-race')).toEqual([]);
    } finally {
      raceRunner.stop();
    }
  } finally {
    runner.stop();
    faux.unregister();
  }
});

test('Pi runner reuses warm persistent Agent per bindingKey, supports abort() with clean rollback, and evicts idle sessions', async () => {
  const { registerFauxProvider, fauxAssistantMessage, fauxToolCall, streamSimple } =
    await import('@mariozechner/pi-ai');
  const faux = registerFauxProvider();
  const seenTurns: Array<{ msgCount: number; text: string }> = [];
  let blockSecondTurn = false;
  const secondEntered = Promise.withResolvers<void>();
  const secondGate = Promise.withResolvers<void>();

  faux.setResponses([
    fauxAssistantMessage('alpha-reply-1'),
    fauxAssistantMessage(fauxToolCall('send_notice', { text: 'long-step' }), {
      stopReason: 'toolUse',
    }),
    fauxAssistantMessage('never-reached-after-abort'),
    fauxAssistantMessage('alpha-reply-3-clean'),
  ]);

  const runner = createBubAgentRunner(
    { provider: 'openai', model: 'gpt-4o-mini', apiKey: 'test' },
    {
      concurrency: 'host',
      sessionIdleTimeoutMs: 120,
      streamFn: (_model, context, options) => {
        seenTurns.push({
          msgCount: context.messages.length,
          text: JSON.stringify(context.messages),
        });
        return streamSimple(faux.getModel(), context, options);
      },
    },
  );

  try {
    // Turn 1 establishes a warm persistent Agent session on bindingKey='persist-1'
    const res1 = await runner.run({
      bindingKey: 'persist-1',
      content: 'remember secret=BLUE_WHALE',
    });
    expect(res1.status).toBe('completed');
    expect(res1.content).toBe('alpha-reply-1');
    expect(runner.hasSession('persist-1')).toBe(true);
    expect(runner.sessionCount()).toBe(1);

    // Turn 2 enters a tool call and gets explicitly aborted via runner.abort()
    blockSecondTurn = true;
    const turn2Promise = runner.run(
      {
        bindingKey: 'persist-1',
        content: 'this turn will be cancelled mid-tool',
        profile: {
          id: 'custom',
          name: 'fixture',
          allowedBins: [process.execPath],
          skillPaths: [],
          systemPrompt: '',
        },
        files: { inputs: [], output: process.cwd() },
      },
      {
        sendNotice: async () => {
          if (blockSecondTurn) {
            secondEntered.resolve();
            await secondGate.promise;
          }
        },
      },
    );
    await secondEntered.promise;
    expect(runner.abort('persist-1', 'cancelled by user')).toBe(true);
    expect(runner.abort('nonexistent')).toBe(false);
    secondGate.resolve();
    const res2 = await turn2Promise;
    expect(res2.status).toBe('interrupted');
    expect(res2.content).toContain('cancelled by user');
    expect(runner.hasSession('persist-1')).toBe(true);

    // Turn 3 reuses the SAME warm Agent: Turn 1 memory is intact, uncommitted Turn 2 was rolled back cleanly!
    faux.setResponses([fauxAssistantMessage('alpha-reply-3-clean')]);
    const res3 = await runner.run({
      bindingKey: 'persist-1',
      content: 'what was the secret?',
    });
    expect(res3.status).toBe('completed');
    expect(res3.content).toBe('alpha-reply-3-clean');
    const lastCtx = seenTurns.at(-1)!;
    expect(lastCtx.text).toContain('BLUE_WHALE');
    expect(lastCtx.text).not.toContain('this turn will be cancelled mid-tool');

    // Idle TTL evicts the warm Agent cleanly after 120ms
    await Bun.sleep(180);
    expect(runner.hasSession('persist-1')).toBe(false);
    expect(runner.sessionCount()).toBe(0);
  } finally {
    runner.stop();
    faux.unregister();
  }
});

test('Phase 3: ephemeral read-only sidecar blocks write/edit/shell/cli tools, keeps host persistent session untouched, and auto-confluences into next main turn', async () => {
  const { registerFauxProvider, fauxAssistantMessage, fauxToolCall, streamSimple } =
    await import('@mariozechner/pi-ai');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const tmpWorkdir = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-pi-ro-sidecar-'));
  const targetFile = path.join(tmpWorkdir, 'notes.txt');
  fs.writeFileSync(targetFile, 'ORIGINAL_CONTENT_V1', 'utf8');

  const faux = registerFauxProvider();
  const capturedPrompts: Array<{ keyHint: string; text: string }> = [];

  const runner = createBubAgentRunner(
    { provider: 'openai', model: 'gpt-4o-mini', apiKey: 'test' },
    {
      concurrency: 'host',
      streamFn: (_model, context, options) => {
        capturedPrompts.push({
          keyHint: String(context.messages.length),
          text: JSON.stringify(context.messages),
        });
        return streamSimple(faux.getModel(), context, options);
      },
    },
  );

  try {
    // 1. Establish warm persistent host session on mainKey
    faux.setResponses([fauxAssistantMessage('HOST_T1_READY')]);
    const t1 = await runner.run({
      bindingKey: 'main-thread-1',
      content: '正在重构核心逻辑',
      cwd: tmpWorkdir,
    });
    expect(t1.status).toBe('completed');
    expect(runner.hasSession('main-thread-1')).toBe(true);
    expect(runner.sessionCount()).toBe(1);

    // 2. Run ephemeral read-only sidecar: reads real file, attempts write/edit/shell/cli (ALL must be denied!)
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall('read_file', { path: 'notes.txt' }), { stopReason: 'toolUse' }),
      fauxAssistantMessage(fauxToolCall('write_file', { path: 'notes.txt', content: 'HACKED' }), { stopReason: 'toolUse' }),
      fauxAssistantMessage(
        fauxToolCall('edit_file', { path: 'notes.txt', oldText: 'ORIGINAL', newText: 'HACKED' }),
        { stopReason: 'toolUse' },
      ),
      fauxAssistantMessage(fauxToolCall('shell_exec', { command: 'echo hacked > hacked.txt' }), { stopReason: 'toolUse' }),
      fauxAssistantMessage('SIDECAR_READ_OK_WRITES_BLOCKED'),
    ]);

    const sidecarRes = await runner.run({
      bindingKey: '["__ro_sidecar__","main-thread-1","t-sidecar-2"]',
      content: '帮我看一下 notes.txt 里是什么内容？',
      ephemeral: true,
      sidecarParentBindingKey: 'main-thread-1',
      cwd: tmpWorkdir,
      profile: {
        id: 'default',
        name: 'BubAI 助手',
        permissionMode: 'read-only',
        enableLocalTools: true,
        allowedBins: [],
        skillPaths: [],
        systemPrompt: '',
      },
      files: { inputs: [], output: tmpWorkdir },
    });

    expect(sidecarRes.status).toBe('completed');
    expect(sidecarRes.content).toBe('SIDECAR_READ_OK_WRITES_BLOCKED');

    // Disk file is 100% untouched; sidecar session was NEVER persisted into persistentSessions!
    expect(fs.readFileSync(targetFile, 'utf8')).toBe('ORIGINAL_CONTENT_V1');
    expect(fs.existsSync(path.join(tmpWorkdir, 'hacked.txt'))).toBe(false);
    expect(runner.hasSession('["__ro_sidecar__","main-thread-1","t-sidecar-2"]')).toBe(false);
    expect(runner.sessionCount()).toBe(1);

    // Verify tool results in sidecar transcript: read_file succeeded, write/edit/shell all rejected!
    const sidecarFinalCtx = capturedPrompts.at(-1)!.text;
    expect(sidecarFinalCtx).toContain('ORIGINAL_CONTENT_V1');
    expect(sidecarFinalCtx).toContain('write_file is disabled in read-only permission mode');
    expect(sidecarFinalCtx).toContain('edit_file is disabled in read-only permission mode');
    expect(sidecarFinalCtx).toContain('shell_exec is disabled in read-only permission mode');

    // 3. Next main turn on main-thread-1 automatically receives compact sidecar Q&A confluence!
    faux.setResponses([fauxAssistantMessage('HOST_T3_SAW_SIDECAR')]);
    const t3 = await runner.run({
      bindingKey: 'main-thread-1',
      content: '继续下一步',
      cwd: tmpWorkdir,
    });
    expect(t3.status).toBe('completed');
    const t3Ctx = capturedPrompts.at(-1)!.text;
    expect(t3Ctx).toContain('上一轮执行期间并行的只读旁路问答记录');
    expect(t3Ctx).toContain('SIDECAR_READ_OK_WRITES_BLOCKED');
    expect(t3Ctx).toContain('正在重构核心逻辑');

    // Confluence record is drained once (not duplicated on T4)
    faux.setResponses([fauxAssistantMessage('HOST_T4_NO_DUP')]);
    await runner.run({
      bindingKey: 'main-thread-1',
      content: '再确认一轮',
      cwd: tmpWorkdir,
    });
    const t4LastUserMsg = capturedPrompts.at(-1)!.text;
    const confluenceCount = t4LastUserMsg.split('上一轮执行期间并行的只读旁路问答记录').length - 1;
    expect(confluenceCount).toBe(1);
  } finally {
    runner.stop();
    faux.unregister();
    fs.rmSync(tmpWorkdir, { recursive: true, force: true });
  }
});
