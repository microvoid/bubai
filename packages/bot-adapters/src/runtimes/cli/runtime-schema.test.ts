import { describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  applyAgentRuntimePatch,
  buildAgentRuntimeSchema,
  clearDiscoveredModelCache,
  DEFAULT_DELEGATE_VISIBILITY,
  DEFAULT_RESPONSE_STYLE,
  discoverLocalModelOptions,
  discoverLocalModelOptionsAsync,
  getCachedDiscoveredModelOptions,
  isDiscoveredModelCacheStale,
  normalizeAgentRuntime,
  parseCodexModelsCache,
  parseTabSeparatedModels,
  projectPublicAgentRuntime,
  RUNTIME_CONFIG_CAPABILITY,
  sanitizeReportedRuntimeSchema,
} from './runtime-schema.js';
import { startDirectBridge } from './provider.js';
import type { DirectRuntimeOptions } from './options.js';

describe('AgentRuntimeSchema & runtime helpers', () => {
  it('builds CLI-appropriate schema fields including responseStyle and delegateVisibility for all CLIs without leaking unsupported controls', () => {
    expect(DEFAULT_RESPONSE_STYLE).toBe('balanced');
    expect(DEFAULT_DELEGATE_VISIBILITY).toBe('progress-only');

    const codex = buildAgentRuntimeSchema('codex-app', { mutable: true, includeLocalCache: false });
    expect(codex.cliId).toBe('codex-app');
    expect(codex.mutable).toBe(true);
    expect(codex.fields.map((f) => f.key)).toEqual([
      'model',
      'reasoningEffort',
      'serviceTier',
      'responseStyle',
      'delegateVisibility',
    ]);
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
    const styleField = codex.fields.find((f) => f.key === 'responseStyle');
    expect(styleField?.options.map((o) => o.value)).toEqual(['balanced', 'concise', 'detailed']);
    expect(styleField?.nullable).toBe(false);
    const visField = codex.fields.find((f) => f.key === 'delegateVisibility');
    expect(visField?.options.map((o) => o.value)).toEqual(['progress-only', 'thread']);
    expect(visField?.nullable).toBe(false);

    const claude = buildAgentRuntimeSchema('claude', { mutable: true });
    expect(claude.fields.map((f) => f.key)).toEqual([
      'model',
      'reasoningEffort',
      'responseStyle',
      'delegateVisibility',
    ]);
    expect(claude.fields[1]?.options.map((o) => o.value)).toEqual([
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ]);

    const grok = buildAgentRuntimeSchema('grok', { mutable: true });
    expect(grok.fields.map((f) => f.key)).toEqual([
      'model',
      'reasoningEffort',
      'responseStyle',
      'delegateVisibility',
    ]);
    expect(grok.fields[1]?.options.map((o) => o.value)).toEqual(['low', 'medium', 'high', 'xhigh']);

    // Even CLIs without model/effort overrides still expose universal responseStyle & delegateVisibility
    const cursor = buildAgentRuntimeSchema('cursor', { mutable: true });
    expect(cursor.fields.map((f) => f.key)).toEqual(['responseStyle', 'delegateVisibility']);
    expect(cursor.mutable).toBe(true);

    // When isGitRepo: true, workspaceMode & worktreeBase fields are also exposed for any CLI
    const codexGit = buildAgentRuntimeSchema('codex-app', {
      mutable: true,
      includeLocalCache: false,
      isGitRepo: true,
    });
    expect(codexGit.fields.map((f) => f.key)).toEqual([
      'model',
      'reasoningEffort',
      'serviceTier',
      'workspaceMode',
      'worktreeBase',
      'responseStyle',
      'delegateVisibility',
    ]);
    const wsField = codexGit.fields.find((f) => f.key === 'workspaceMode');
    expect(wsField?.options.map((o) => o.value)).toEqual(['local', 'worktree', 'worktree-auto']);
    expect(wsField?.nullable).toBe(false);
    const baseField = codexGit.fields.find((f) => f.key === 'worktreeBase');
    expect(baseField?.options.map((o) => o.value)).toEqual(['HEAD', 'origin/main']);
    expect(baseField?.allowCustom).toBe(true);
    expect(baseField?.nullable).toBe(false);

    const cursorGit = buildAgentRuntimeSchema('cursor', { mutable: true, isGitRepo: true });
    expect(cursorGit.fields.map((f) => f.key)).toEqual([
      'workspaceMode',
      'worktreeBase',
      'responseStyle',
      'delegateVisibility',
    ]);
    expect(cursorGit.mutable).toBe(true);

    // sanitizeReportedRuntimeSchema preserves responseStyle & delegateVisibility fields
    const sanitized = sanitizeReportedRuntimeSchema(codexGit);
    expect(sanitized?.fields.map((f) => f.key)).toEqual([
      'model',
      'reasoningEffort',
      'serviceTier',
      'workspaceMode',
      'worktreeBase',
      'responseStyle',
      'delegateVisibility',
    ]);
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

  it('prefers CODEX_HOME over default ~/.codex while still honoring explicit homeDir', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bubai-codex-home-'));
    const codexHome = join(dir, 'custom-codex-home');
    const explicitHome = join(dir, 'explicit-home');
    mkdirSync(codexHome, { recursive: true });
    mkdirSync(join(explicitHome, '.codex'), { recursive: true });
    writeFileSync(
      join(codexHome, 'models_cache.json'),
      JSON.stringify({
        models: [{ slug: 'gpt-5.4-from-codex-home', display_name: 'GPT-5.4 Codex Home', visibility: 'list' }],
      }),
    );
    writeFileSync(
      join(explicitHome, '.codex', 'models_cache.json'),
      JSON.stringify({
        models: [{ slug: 'gpt-5.4-from-explicit-home', display_name: 'GPT-5.4 Explicit Home', visibility: 'list' }],
      }),
    );

    const prevCodexHome = process.env.CODEX_HOME;
    process.env.CODEX_HOME = codexHome;
    try {
      expect(discoverLocalModelOptions('codex')).toEqual([
        {
          value: 'gpt-5.4-from-codex-home',
          label: 'GPT-5.4 Codex Home',
          description: 'gpt-5.4-from-codex-home',
        },
      ]);
      expect(discoverLocalModelOptions('codex', explicitHome)).toEqual([
        {
          value: 'gpt-5.4-from-explicit-home',
          label: 'GPT-5.4 Explicit Home',
          description: 'gpt-5.4-from-explicit-home',
        },
      ]);
    } finally {
      if (prevCodexHome === undefined) {
        delete process.env.CODEX_HOME;
      } else {
        process.env.CODEX_HOME = prevCodexHome;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('retains discovered agy models after TTL expires unless allowStale is false', async () => {
    clearDiscoveredModelCache();
    const dir = mkdtempSync(join(tmpdir(), 'bubai-agy-stale-'));
    const fakeAgy = join(dir, 'agy');
    writeFileSync(
      fakeAgy,
      `#!/usr/bin/env node
if (process.argv[2] === 'models') {
  console.log('gemini-4-neon-xhigh\\tGemini 4 Neon (XHigh)');
  process.exit(0);
}
process.exit(0);
`,
      { mode: 0o700 },
    );

    const realNow = Date.now;
    try {
      const discovered = await discoverLocalModelOptionsAsync('antigravity', { executable: fakeAgy });
      expect(discovered).toEqual([
        { value: 'gemini-4-neon-xhigh', label: 'Gemini 4 Neon (XHigh)', description: 'gemini-4-neon-xhigh' },
      ]);
      expect(isDiscoveredModelCacheStale('antigravity', fakeAgy)).toBe(false);

      // Advance clock past 10-minute TTL
      Date.now = () => realNow() + 11 * 60_000;
      expect(isDiscoveredModelCacheStale('antigravity', fakeAgy)).toBe(true);
      expect(getCachedDiscoveredModelOptions('antigravity', fakeAgy)).toEqual(discovered);
      expect(getCachedDiscoveredModelOptions('antigravity', fakeAgy, { allowStale: false })).toEqual([]);

      const schema = buildAgentRuntimeSchema('antigravity', {
        mutable: true,
        includeLocalCache: true,
        executable: fakeAgy,
      });
      expect(schema.fields[0]?.options).toEqual(discovered);
    } finally {
      Date.now = realNow;
      rmSync(dir, { recursive: true, force: true });
      clearDiscoveredModelCache();
    }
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

  it('projects only public runtime fields (including responseStyle & delegateVisibility), normalizes safely, and strips sensitive runtime.env', () => {
    const projected = projectPublicAgentRuntime({
      model: 'gpt-5.4',
      reasoningEffort: 'high',
      workspaceMode: 'worktree-auto',
      worktreeBase: 'origin/main',
      responseStyle: 'concise',
      delegateVisibility: 'thread',
      env: { CODEX_API_KEY: 'sk-super-secret', TZ: 'Asia/Shanghai' },
      capabilities: { browser: 'ask' },
    });
    expect(projected).toEqual({
      model: 'gpt-5.4',
      reasoningEffort: 'high',
      workspaceMode: 'worktree-auto',
      worktreeBase: 'origin/main',
      responseStyle: 'concise',
      delegateVisibility: 'thread',
    });
    expect('env' in projected).toBe(false);
    expect('capabilities' in projected).toBe(false);

    expect(
      normalizeAgentRuntime({
        model: ' gpt-5.4 ',
        responseStyle: 'detailed',
        delegateVisibility: 'progress-only',
        bogus: 'ignored',
      }),
    ).toEqual({
      model: 'gpt-5.4',
      responseStyle: 'detailed',
      delegateVisibility: 'progress-only',
    });
    expect(
      normalizeAgentRuntime({
        responseStyle: 'invalid-style',
        delegateVisibility: 'invalid-vis',
      }),
    ).toEqual({});
  });

  it('merges partial patches, clears null fields, preserves env/capabilities, and validates against CLI rules', () => {
    const initial: DirectRuntimeOptions = {
      model: 'gpt-5',
      reasoningEffort: 'medium',
      serviceTier: 'default',
      workspaceMode: 'local',
      worktreeBase: 'HEAD',
      responseStyle: 'balanced',
      delegateVisibility: 'progress-only',
      env: { CODEX_API_KEY: 'sk-keep-me' },
      capabilities: { browser: 'auto-origin' },
    };

    const updated = applyAgentRuntimePatch('codex-app', initial, {
      model: 'gpt-5.4',
      serviceTier: null,
      workspaceMode: 'worktree',
      worktreeBase: 'origin/main',
      responseStyle: 'concise',
      delegateVisibility: 'thread',
    });
    expect(updated).toEqual({
      model: 'gpt-5.4',
      reasoningEffort: 'medium',
      workspaceMode: 'worktree',
      worktreeBase: 'origin/main',
      responseStyle: 'concise',
      delegateVisibility: 'thread',
      env: { CODEX_API_KEY: 'sk-keep-me' },
      capabilities: { browser: 'auto-origin' },
    });

    const clearedWs = applyAgentRuntimePatch('codex-app', updated, {
      workspaceMode: null,
      worktreeBase: '',
      responseStyle: null,
      delegateVisibility: '' as unknown as null,
    });
    expect(clearedWs?.workspaceMode).toBeUndefined();
    expect(clearedWs?.worktreeBase).toBeUndefined();
    expect(clearedWs?.responseStyle).toBeUndefined();
    expect(clearedWs?.delegateVisibility).toBeUndefined();

    // Even cursor CLI accepts responseStyle and delegateVisibility patches
    expect(
      applyAgentRuntimePatch('cursor', undefined, {
        responseStyle: 'concise',
        delegateVisibility: 'thread',
      }),
    ).toEqual({
      responseStyle: 'concise',
      delegateVisibility: 'thread',
    });

    expect(() =>
      applyAgentRuntimePatch('claude', undefined, { serviceTier: 'priority' }),
    ).toThrow(/does not support serviceTier/);

    expect(() =>
      applyAgentRuntimePatch('grok', undefined, { reasoningEffort: 'ultra' }),
    ).toThrow(/Expected grok reasoning effort/);

    expect(() =>
      applyAgentRuntimePatch('codex-app', undefined, { workspaceMode: 'bogus' as 'local' }),
    ).toThrow(/workspaceMode/);

    expect(() =>
      applyAgentRuntimePatch('codex-app', undefined, { worktreeBase: '--bad-ref' }),
    ).toThrow(/worktreeBase/);

    expect(() =>
      applyAgentRuntimePatch('codex-app', undefined, { responseStyle: 'verbose' as 'concise' }),
    ).toThrow(/responseStyle/);

    expect(() =>
      applyAgentRuntimePatch('codex-app', undefined, { delegateVisibility: 'channel' as 'thread' }),
    ).toThrow(/delegateVisibility/);
  });

  it('handles live WS bot.runtime.update -> persist -> reconfigure -> bot.runtime.ack without extra bot.hello and updates group.agents', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'bubai-rt-test-'));
    const persisted: Array<{ externalId: string; runtime: DirectRuntimeOptions | undefined }> = [];
    const hellos: Array<Record<string, unknown>> = [];
    const acks: Array<Record<string, unknown>> = [];
    let serverWs: { send(data: string): void } | null = null;

    let resolveInitialHello!: () => void;
    const initialHelloReady = new Promise<void>((r) => {
      resolveInitialHello = r;
    });
    let resolveReconnectHello!: () => void;
    const reconnectHelloReady = new Promise<void>((r) => {
      resolveReconnectHello = r;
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
                payload: { connectionId: `conn_${hellos.length}`, agentIds: ['bot_codex_1'] },
              }),
            );
            if (hellos.length === 1) {
              resolveInitialHello();
            } else if (hellos.length === 2) {
              resolveReconnectHello();
            }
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
              responseStyle: 'concise',
              delegateVisibility: 'thread',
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
            responseStyle: 'concise',
            delegateVisibility: 'thread',
            env: { CODEX_API_KEY: 'sk-do-not-leak' },
          },
        },
      ]);
      // Remote bot.runtime.update must NOT send an extra bot.hello; only bot.runtime.ack.
      expect(hellos.length).toBe(1);
      expect(acks).toEqual([
        {
          requestId: 'req_123',
          agentId: 'bot_codex_1',
          ok: true,
          runtime: {
            model: 'gpt-5.4',
            reasoningEffort: 'xhigh',
            serviceTier: 'priority',
            responseStyle: 'concise',
            delegateVisibility: 'thread',
          },
        },
      ]);

      // Reconnecting sends bot.hello using the updated internal group.agents entry.
      bridge.reconnectAll();
      await reconnectHelloReady;
      expect(hellos.length).toBe(2);
      const reconnectedAgent = (hellos[1]!.agents as Array<Record<string, unknown>>)[0]!;
      expect(reconnectedAgent.runtime).toEqual({
        model: 'gpt-5.4',
        reasoningEffort: 'xhigh',
        serviceTier: 'priority',
        responseStyle: 'concise',
        delegateVisibility: 'thread',
      });
    } finally {
      bridge.stop();
      srv.stop(true);
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
});
