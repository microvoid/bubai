import { describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  applyAgentRuntimePatch,
  buildAgentRuntimeSchema,
  clearDiscoveredModelCache,
  parseCodexModelsCache,
  parseTabSeparatedModels,
  projectPublicAgentRuntime,
  RUNTIME_CONFIG_CAPABILITY,
} from './runtime-schema.js';
import { startDirectBridge } from './provider.js';
import type { DirectRuntimeOptions } from './options.js';

describe('AgentRuntimeSchema & runtime helpers', () => {
  it('builds CLI-appropriate schema fields without leaking unsupported controls', () => {
    const codex = buildAgentRuntimeSchema('codex-app', { mutable: true, includeLocalCache: false });
    expect(codex.cliId).toBe('codex-app');
    expect(codex.mutable).toBe(true);
    expect(codex.fields.map((f) => f.key)).toEqual(['model', 'reasoningEffort', 'serviceTier']);
    expect(codex.fields[0]?.allowCustom).toBe(true);
    expect(codex.fields[1]?.options.map((o) => o.value)).toEqual([
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
      'ultra',
    ]);
    expect(codex.fields[2]?.options.map((o) => o.value)).toEqual([
      'default',
      'priority',
      'ultrafast',
    ]);

    const claude = buildAgentRuntimeSchema('claude', { mutable: true });
    expect(claude.fields.map((f) => f.key)).toEqual(['model', 'reasoningEffort']);
    expect(claude.fields[1]?.options.map((o) => o.value)).toEqual([
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ]);

    const grok = buildAgentRuntimeSchema('grok', { mutable: true });
    expect(grok.fields.map((f) => f.key)).toEqual(['model', 'reasoningEffort']);
    expect(grok.fields[1]?.options.map((o) => o.value)).toEqual(['low', 'medium', 'high', 'xhigh']);

    const cursor = buildAgentRuntimeSchema('cursor', { mutable: true });
    expect(cursor.fields).toEqual([]);
    expect(cursor.mutable).toBe(false);
  });

  it('parses Codex models_cache.json and skips hidden or duplicate entries', () => {
    const parsed = parseCodexModelsCache(
      JSON.stringify({
        models: [
          { slug: 'gpt-5.4-pro', display_name: 'GPT-5.4 Pro', visibility: 'list' },
          { slug: 'gpt-internal', display_name: 'Internal', visibility: 'hide' },
          { slug: 'gpt-5.4-pro', display_name: 'Duplicate', visibility: 'list' },
        ],
      }),
    );
    expect(parsed).toEqual([
      { value: 'gpt-5.4-pro', label: 'GPT-5.4 Pro', description: 'gpt-5.4-pro' },
    ]);
  });

  it('parses agy models TSV output and skips status lines, duplicates, and prefers dynamic models over static fallbacks', () => {
    const parsed = parseTabSeparatedModels(
      [
        'Fetching available models...',
        'gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)',
        'gemini-4-neon-xhigh\tDuplicate Should Skip',
        'claude-opus-5-5-high\tClaude Opus 5.5 (High)',
        'bare-id-only\t',
      ].join('\n'),
    );
    expect(parsed).toEqual([
      { value: 'gemini-4-neon-xhigh', label: 'Gemini 4 Neon (XHigh)', description: 'gemini-4-neon-xhigh' },
      { value: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)', description: 'claude-opus-5-5-high' },
      { value: 'bare-id-only', label: 'bare-id-only' },
    ]);

    const schema = buildAgentRuntimeSchema('antigravity', {
      mutable: true,
      modelOptions: parsed,
    });
    expect(schema.fields[0]?.options.map((o) => o.value)).toEqual([
      'gemini-4-neon-xhigh',
      'claude-opus-5-5-high',
      'bare-id-only',
    ]);
  });

  it('discovers agy models asynchronously after startup and re-announces updated runtimeSchema via bot.hello', async () => {
    clearDiscoveredModelCache();
    const dir = mkdtempSync(join(tmpdir(), 'bubai-agy-models-'));
    const fakeAgy = join(dir, 'agy');
    writeFileSync(
      fakeAgy,
      `#!/usr/bin/env node
if (process.argv[2] === 'models') {
  console.log('gemini-4-neon-xhigh\\tGemini 4 Neon (XHigh)');
  console.log('claude-opus-5-5-high\\tClaude Opus 5.5 (High)');
  process.exit(0);
}
process.exit(0);
`,
      { mode: 0o700 },
    );

    const hellos: Array<Record<string, unknown>> = [];
    let resolveRefreshedHello!: () => void;
    const refreshedHelloReady = new Promise<void>((r) => {
      resolveRefreshedHello = r;
    });

    const srv = Bun.serve<{ ok: boolean }>({
      port: 0,
      fetch(req, server) {
        const url = new URL(req.url);
        if (url.pathname === '/ws/bot') {
          if (server.upgrade(req, { data: { ok: true } })) return undefined;
          return new Response('Upgrade failed', { status: 400 });
        }
        if (url.pathname === '/api/agents/provision' && req.method === 'POST') {
          return Response.json({
            ok: true,
            created: true,
            agent: { id: 'bot_agy_1', name: 'Local AGY', role: 'agent', status: 'online' },
            apiKey: 'bot_agy_tok_1',
          });
        }
        return new Response('Not found', { status: 404 });
      },
      websocket: {
        message(ws, raw) {
          const msg = JSON.parse(String(raw)) as { type: string; payload: Record<string, unknown> };
          if (msg.type === 'bot.hello') {
            hellos.push(msg.payload);
            ws.send(
              JSON.stringify({
                type: 'bot.welcome',
                payload: { connectionId: 'conn_agy', agentIds: ['bot_agy_1'] },
              }),
            );
            const ag = (msg.payload.agents as Array<{ runtimeSchema?: { fields?: Array<{ key: string; options: Array<{ value: string }> }> } }>)[0];
            const modelOpts = ag?.runtimeSchema?.fields?.find((f) => f.key === 'model')?.options ?? [];
            if (modelOpts.some((o) => o.value === 'gemini-4-neon-xhigh')) {
              resolveRefreshedHello();
            }
          }
        },
      },
    });

    const bridge = await startDirectBridge(
      {
        stateDir: dir,
        serverUrl: `http://127.0.0.1:${srv.port}`,
        token: 'human_tok',
      },
      [
        {
          externalId: 'ext-agy-1',
          name: 'Local AGY',
          cliId: 'antigravity',
          executable: fakeAgy,
          workingDir: dir,
          permissionMode: 'full-access',
        },
      ],
    );

    try {
      await refreshedHelloReady;
      const latestHello = hellos[hellos.length - 1]!;
      const latestAgent = (latestHello.agents as Array<{ runtimeSchema: { fields: Array<{ key: string; options: Array<{ value: string; label: string; description?: string }> }> } }>)[0]!;
      const modelField = latestAgent.runtimeSchema.fields.find((f) => f.key === 'model')!;
      expect(modelField.options).toEqual([
        { value: 'gemini-4-neon-xhigh', label: 'Gemini 4 Neon (XHigh)', description: 'gemini-4-neon-xhigh' },
        { value: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)', description: 'claude-opus-5-5-high' },
      ]);
    } finally {
      bridge.stop();
      srv.stop(true);
      rmSync(dir, { recursive: true, force: true });
      clearDiscoveredModelCache();
    }
  });

  it('projects only public runtime fields and strips sensitive runtime.env', () => {
    const projected = projectPublicAgentRuntime({
      model: 'gpt-5.4',
      reasoningEffort: 'high',
      env: { CODEX_API_KEY: 'sk-super-secret', TZ: 'Asia/Shanghai' },
      capabilities: { browser: 'ask' },
    });
    expect(projected).toEqual({
      model: 'gpt-5.4',
      reasoningEffort: 'high',
    });
    expect('env' in projected).toBe(false);
    expect('capabilities' in projected).toBe(false);
  });

  it('merges partial patches, clears null fields, preserves env/capabilities, and validates against CLI rules', () => {
    const initial: DirectRuntimeOptions = {
      model: 'gpt-5',
      reasoningEffort: 'medium',
      serviceTier: 'default',
      env: { CODEX_API_KEY: 'sk-keep-me' },
      capabilities: { browser: 'auto-origin' },
    };

    const updated = applyAgentRuntimePatch('codex-app', initial, {
      model: 'gpt-5.4',
      serviceTier: null,
    });
    expect(updated).toEqual({
      model: 'gpt-5.4',
      reasoningEffort: 'medium',
      env: { CODEX_API_KEY: 'sk-keep-me' },
      capabilities: { browser: 'auto-origin' },
    });

    expect(() =>
      applyAgentRuntimePatch('claude', undefined, { serviceTier: 'priority' }),
    ).toThrow(/does not support serviceTier/);

    expect(() =>
      applyAgentRuntimePatch('grok', undefined, { reasoningEffort: 'ultra' }),
    ).toThrow(/Expected grok reasoning effort/);
  });

  it('handles live WS bot.runtime.update -> persist -> reconfigure -> bot.hello -> bot.runtime.ack', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'bubai-rt-test-'));
    const persisted: Array<{ externalId: string; runtime: DirectRuntimeOptions | undefined }> = [];
    const hellos: Array<Record<string, unknown>> = [];
    const acks: Array<Record<string, unknown>> = [];
    let serverWs: { send(data: string): void } | null = null;

    let resolveInitialHello!: () => void;
    const initialHelloReady = new Promise<void>((r) => {
      resolveInitialHello = r;
    });
    let resolveAck!: () => void;
    const ackReady = new Promise<void>((r) => {
      resolveAck = r;
    });

    const srv = Bun.serve<{ ok: boolean }>({
      port: 0,
      fetch(req, server) {
        const url = new URL(req.url);
        if (url.pathname === '/ws/bot') {
          if (server.upgrade(req, { data: { ok: true } })) return undefined;
          return new Response('Upgrade failed', { status: 400 });
        }
        if (url.pathname === '/api/agents/provision' && req.method === 'POST') {
          return Response.json({
            ok: true,
            created: true,
            agent: { id: 'bot_codex_1', name: 'Local Codex', role: 'agent', status: 'online' },
            apiKey: 'bot_test_token_1',
          });
        }
        return new Response('Not found', { status: 404 });
      },
      websocket: {
        open(ws) {
          serverWs = ws;
        },
        message(ws, raw) {
          const msg = JSON.parse(String(raw)) as { type: string; payload: Record<string, unknown> };
          if (msg.type === 'bot.hello') {
            hellos.push(msg.payload);
            ws.send(
              JSON.stringify({
                type: 'bot.welcome',
                payload: { connectionId: 'conn_1', agentIds: ['bot_codex_1'] },
              }),
            );
            resolveInitialHello();
          } else if (msg.type === 'bot.runtime.ack') {
            acks.push(msg.payload);
            resolveAck();
          }
        },
      },
    });

    const bridge = await startDirectBridge(
      {
        stateDir,
        serverUrl: `http://127.0.0.1:${srv.port}`,
        token: 'human_session_tok',
        onPersistAgentRuntime: (externalId, runtime) => {
          persisted.push({ externalId, runtime });
        },
      },
      [
        {
          externalId: 'ext-codex-1',
          name: 'Local Codex',
          cliId: 'codex-app',
          workingDir: stateDir,
          permissionMode: 'workspace-write',
          runtime: {
            model: 'gpt-5',
            env: { CODEX_API_KEY: 'sk-do-not-leak' },
          },
        },
      ],
    );

    try {
      await initialHelloReady;
      expect(hellos.length).toBe(1);
      const firstAgent = (hellos[0]!.agents as Array<Record<string, unknown>>)[0]!;
      expect(firstAgent.capabilities).toContain(RUNTIME_CONFIG_CAPABILITY);
      expect(firstAgent.runtime).toEqual({ model: 'gpt-5' });
      expect((firstAgent.runtimeSchema as { cliId: string }).cliId).toBe('codex-app');

      serverWs!.send(
        JSON.stringify({
          type: 'bot.runtime.update',
          payload: {
            requestId: 'req_123',
            agentId: 'bot_codex_1',
            externalId: 'ext-codex-1',
            runtime: {
              model: 'gpt-5.4',
              reasoningEffort: 'xhigh',
              serviceTier: 'priority',
            },
          },
        }),
      );

      await ackReady;
      expect(persisted).toEqual([
        {
          externalId: 'ext-codex-1',
          runtime: {
            model: 'gpt-5.4',
            reasoningEffort: 'xhigh',
            serviceTier: 'priority',
            env: { CODEX_API_KEY: 'sk-do-not-leak' },
          },
        },
      ]);
      expect(hellos.length).toBe(2);
      const refreshedAgent = (hellos[1]!.agents as Array<Record<string, unknown>>)[0]!;
      expect(refreshedAgent.runtime).toEqual({
        model: 'gpt-5.4',
        reasoningEffort: 'xhigh',
        serviceTier: 'priority',
      });
      expect(acks).toEqual([
        {
          requestId: 'req_123',
          agentId: 'bot_codex_1',
          ok: true,
          runtime: {
            model: 'gpt-5.4',
            reasoningEffort: 'xhigh',
            serviceTier: 'priority',
          },
        },
      ]);
    } finally {
      bridge.stop();
      srv.stop(true);
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
});
