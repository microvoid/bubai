import { afterEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { createCliLogger, type CliLogEntry } from './logger';
import {
  DEFAULT_TELEMETRY_ENDPOINT,
  flushCliTelemetry,
  hasActiveCliTelemetryClient,
  isCliTelemetryDisabled,
  resolveCliTelemetryEndpoint,
  resolveCliTelemetryPosthogKey,
  shutdownCliTelemetry,
  trackCliEvent,
} from './reporter';
import { resolveCliDiagnosticsToken, uploadCliDiagnostics } from './diagnostics';
import { saveCliConfig } from '../config';
import { startRuntime } from '../runtime';

const tempDirs: string[] = [];
const originalEnv = { ...process.env };

function makeTempDir(prefix = 'bubai-cli-telemetry-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function parsePosixUstarArchive(tarBuffer: Buffer): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  let offset = 0;
  while (offset + 512 <= tarBuffer.length) {
    const header = tarBuffer.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) break;

    const nameEnd = header.indexOf(0, 0);
    const name = header.subarray(0, nameEnd >= 0 && nameEnd < 100 ? nameEnd : 100).toString('utf8');
    const magic = header.subarray(257, 263).toString('ascii');
    expect(magic).toBe('ustar\0');

    const sizeRaw = header.subarray(124, 136).toString('ascii').replace(/\0.*$/, '').trim();
    const size = parseInt(sizeRaw || '0', 8);
    offset += 512;

    const content = Buffer.from(tarBuffer.subarray(offset, offset + size));
    files.set(name, content);

    const paddedSize = Math.ceil(size / 512) * 512;
    offset += paddedSize;
  }
  return files;
}

afterEach(async () => {
  await shutdownCliTelemetry();
  for (const key of [
    'BUBAI_CONFIG_DIR',
    'BUBAI_LOG_DIR',
    'BUBAI_TELEMETRY_DISABLED',
    'BUBAI_TELEMETRY_ENDPOINT',
    'BUBAI_TELEMETRY_POSTHOG_KEY',
    'BUBAI_TELEMETRY_DIAGNOSTICS_TOKEN',
    'BUBAI_TOKEN',
    'BUBAI_BOT_TOKEN',
  ]) {
    if (originalEnv[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = originalEnv[key];
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('CLI telemetry logger', () => {
  it('writes structured JSONL with bubai.turn_id and sanitizes paths, tokens, and message bodies', () => {
    const logDir = makeTempDir();
    const logger = createCliLogger({ logDir });
    const fakeJwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';

    logger.info('agent_turn_started', {
      'bubai.turn_id': 'turn-abc-123',
      cli_id: 'codex',
      cwd: '/Users/alice/workspace/secret-project',
      detail: `Authorization: Bearer super_secret_token_999 jwt=${fakeJwt} file=/Users/alice/.bubai/config.json`,
      token: 'raw-secret-token',
      prompt: 'this is a private user prompt that must not be logged',
      message_content: 'private chat reply body',
    });

    const logFile = path.join(logDir, 'bridge.log');
    expect(fs.existsSync(logFile)).toBe(true);
    const raw = fs.readFileSync(logFile, 'utf8');
    const lines = raw.trim().split('\n');
    expect(lines).toHaveLength(1);

    const parsed = JSON.parse(lines[0]!) as CliLogEntry;
    expect(parsed.service).toBe('bubai-cli');
    expect(parsed.level).toBe('info');
    expect(parsed.event).toBe('agent_turn_started');
    expect(parsed['bubai.turn_id']).toBe('turn-abc-123');
    expect(typeof parsed.ts).toBe('string');

    // Verify strict sanitization
    expect(raw).not.toContain('/Users/alice');
    expect(raw).not.toContain('super_secret_token_999');
    expect(raw).not.toContain(fakeJwt);
    expect(raw).not.toContain('raw-secret-token');
    expect(raw).not.toContain('private user prompt');
    expect(raw).not.toContain('private chat reply body');
    expect(parsed.fields?.cwd).toBe('~/workspace/secret-project');
    expect(parsed.fields?.token).toBe('[REDACTED]');
    expect(parsed.fields?.prompt).toBe('[REDACTED]');
    expect(parsed.fields?.message_content).toBe('[REDACTED]');
  });

  it('rotates bridge.log when maxBytes is reached and cleans up archives older than 7 days', () => {
    const logDir = makeTempDir();
    let clock = Date.UTC(2026, 5, 10, 12, 0, 0);
    const logger = createCliLogger({
      logDir,
      maxBytes: 220,
      retentionMs: 7 * 24 * 60 * 60 * 1000,
      now: () => clock,
    });

    // Pre-seed one expired archive (8 days old) and one recent archive (2 days old)
    const oldArchive = path.join(logDir, 'bridge.log.1700000000000');
    const recentArchive = path.join(logDir, 'bridge.log.1700000001000');
    fs.writeFileSync(oldArchive, '{"old":true}\n');
    fs.writeFileSync(recentArchive, '{"recent":true}\n');
    const eightDaysAgo = new Date(clock - 8 * 24 * 60 * 60 * 1000);
    const twoDaysAgo = new Date(clock - 2 * 24 * 60 * 60 * 1000);
    fs.utimesSync(oldArchive, eightDaysAgo, eightDaysAgo);
    fs.utimesSync(recentArchive, twoDaysAgo, twoDaysAgo);

    // Write enough lines to trigger rotation
    for (let i = 0; i < 4; i += 1) {
      clock += 1000;
      logger.info('bridge_state_changed', {
        from_state: 'connecting',
        to_state: 'online',
        seq: i,
        online_agents: 2,
      });
    }

    const files = fs.readdirSync(logDir);
    const newArchives = files.filter(
      (f) => f.startsWith('bridge.log.') && f !== 'bridge.log.1700000000000' && f !== 'bridge.log.1700000001000',
    );
    expect(files).toContain('bridge.log');
    expect(newArchives.length).toBeGreaterThanOrEqual(1);
    expect(fs.existsSync(oldArchive)).toBe(false);
    expect(fs.existsSync(recentArchive)).toBe(true);
  });

  it('silently degrades on log I/O errors without throwing', () => {
    const dir = makeTempDir();
    const blockingFile = path.join(dir, 'not-a-directory');
    fs.writeFileSync(blockingFile, 'blocker');
    const logger = createCliLogger({ logDir: blockingFile });

    expect(() => logger.error('bridge_error', { code: 'EIO' })).not.toThrow();
  });
});

describe('CLI telemetry reporter', () => {
  it('respects BUBAI_TELEMETRY_DISABLED=1 with zero client initialization and zero network requests', async () => {
    let requestCount = 0;
    const server = http.createServer((_req, res) => {
      requestCount += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 1 }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      process.env.BUBAI_TELEMETRY_DISABLED = '1';
      process.env.BUBAI_TELEMETRY_ENDPOINT = `http://127.0.0.1:${port}`;
      process.env.BUBAI_TELEMETRY_POSTHOG_KEY = 'phc_test_key_disabled';

      expect(isCliTelemetryDisabled()).toBe(true);
      expect(isCliTelemetryDisabled({ BUBAI_TELEMETRY_DISABLED: 'true' })).toBe(true);
      expect(isCliTelemetryDisabled({ BUBAI_TELEMETRY_DISABLED: '0' })).toBe(false);

      trackCliEvent('bridge_state_changed', {
        from_state: 'connecting',
        to_state: 'online',
        online_agents: 1,
      });
      await flushCliTelemetry(200);
      await shutdownCliTelemetry(200);

      expect(hasActiveCliTelemetryClient()).toBe(false);
      expect(requestCount).toBe(0);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('resolves compile-time PostHog key and endpoint fallbacks with env taking precedence', () => {
    expect(resolveCliTelemetryPosthogKey({}, 'phc_compiled_key')).toBe('phc_compiled_key');
    expect(
      resolveCliTelemetryPosthogKey({ BUBAI_TELEMETRY_POSTHOG_KEY: 'phc_runtime_override' }, 'phc_compiled_key'),
    ).toBe('phc_runtime_override');
    expect(resolveCliTelemetryPosthogKey({ BUBAI_TELEMETRY_POSTHOG_KEY: '   ' }, 'phc_compiled_key')).toBe(
      'phc_compiled_key',
    );
    expect(resolveCliTelemetryPosthogKey({}, '')).toBe('');

    expect(resolveCliTelemetryEndpoint({}, 'https://compiled.telemetry.example/')).toBe(
      'https://compiled.telemetry.example',
    );
    expect(
      resolveCliTelemetryEndpoint(
        { BUBAI_TELEMETRY_ENDPOINT: 'https://runtime.telemetry.example/' },
        'https://compiled.telemetry.example',
      ),
    ).toBe('https://runtime.telemetry.example');
    expect(resolveCliTelemetryEndpoint({}, '')).toBe(DEFAULT_TELEMETRY_ENDPOINT);
  });

  it('tracks agent_turn_started and agent_turn_finished with safe metadata on normal bot turns', async () => {
    const dir = makeTempDir('bubai-runtime-telemetry-');
    const fakeBin = path.join(dir, 'fake-codex');
    fs.writeFileSync(
      fakeBin,
      '#!/bin/sh\nprintf \'{"type":"thread.started","thread_id":"thr-1"}\\n{"type":"item.completed","item":{"type":"agent_message","text":"Done safely"}}\\n\'\n',
      { mode: 0o755 },
    );

    const capturedEvents: Array<{ event: string; uuid?: string; properties?: Record<string, unknown> }> = [];
    const posthogServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const batchResults: Record<string, { result: 'ok' }> = {};
        try {
          const raw = Buffer.concat(chunks);
          const decoded =
            req.headers['content-encoding'] === 'gzip' ? zlib.gunzipSync(raw).toString('utf8') : raw.toString('utf8');
          const parsed = JSON.parse(decoded) as {
            batch?: Array<{ event: string; uuid?: string; properties?: Record<string, unknown> }>;
            event?: string;
            uuid?: string;
            properties?: Record<string, unknown>;
          };
          if (Array.isArray(parsed.batch)) {
            capturedEvents.push(...parsed.batch);
            for (const ev of parsed.batch) {
              if (ev.uuid) batchResults[ev.uuid] = { result: 'ok' };
            }
          } else if (parsed.event) {
            capturedEvents.push({ event: parsed.event, uuid: parsed.uuid, properties: parsed.properties });
            if (parsed.uuid) batchResults[parsed.uuid] = { result: 'ok' };
          }
        } catch {
          /* ignore */
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(req.url?.includes('/i/v1/analytics/events') ? { results: batchResults } : { status: 1 }));
      });
    });
    await new Promise<void>((resolve) => posthogServer.listen(0, '127.0.0.1', resolve));
    const phAddr = posthogServer.address();
    const phPort = typeof phAddr === 'object' && phAddr ? phAddr.port : 0;

    let completedPayload: Record<string, unknown> | null = null;
    let resolveCompleted!: () => void;
    const completedPromise = new Promise<void>((resolve) => {
      resolveCompleted = resolve;
    });

    const mockServer = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req, srv) {
        const url = new URL(req.url);
        if (url.pathname === '/ws/bot') {
          if (srv.upgrade(req)) return;
        }
        if (url.pathname === '/api/agents/provision') {
          const body = (await req.json()) as { externalId: string };
          return Response.json({ agent: { id: body.externalId }, apiKey: 'bot-server_shared' });
        }
        if (url.pathname.endsWith('/complete') && req.method === 'POST') {
          completedPayload = (await req.json()) as Record<string, unknown>;
          resolveCompleted();
          return Response.json({ ok: true, settled: true, messageId: 'reply-turn-1', message: null });
        }
        return Response.json({ ok: true });
      },
      websocket: {
        message(ws, raw) {
          const msg = JSON.parse(String(raw));
          if (msg.type === 'bot.hello') {
            ws.send(
              JSON.stringify({
                type: 'bot.welcome',
                payload: { connectionId: 'c1', agentIds: msg.payload.agents.map((a: { id: string }) => a.id) },
              }),
            );
            ws.send(
              JSON.stringify({
                type: 'turn.requested',
                turnId: 'turn-normal-001',
                botId: 'agent-norm-1',
                externalId: 'agent-norm-1',
                channel: { id: 'ch-1', name: 'general', type: 'public' },
                triggerMessage: {
                  id: 'msg-user-1',
                  content: 'SUPER_SECRET_USER_PROMPT_DO_NOT_LEAK',
                  senderId: 'u-1',
                  senderName: 'Alice',
                  createdAt: new Date().toISOString(),
                  attachments: [],
                },
                replyTarget: { messageId: 'reply-turn-1' },
                history: [],
              }),
            );
          }
        },
      },
    });

    process.env.BUBAI_CONFIG_DIR = dir;
    process.env.BUBAI_TELEMETRY_ENDPOINT = `http://127.0.0.1:${phPort}`;
    process.env.BUBAI_TELEMETRY_POSTHOG_KEY = 'phc_runtime_turn_test';

    try {
      saveCliConfig(
        {
          serverUrl: mockServer.url.origin,
          token: 'human-tok',
          localAgents: [
            {
              externalId: 'agent-norm-1',
              name: 'Normal Codex',
              cliId: 'codex',
              executable: fakeBin,
              workingDir: dir,
              permissionMode: 'read-only',
            },
          ],
        },
        dir,
      );

      const rt = await startRuntime(
        {
          stateDir: dir,
          serverUrl: mockServer.url.origin,
          token: 'human-tok',
          botmuxEndpoint: 'http://127.0.0.1:1',
        },
        'direct',
      );
      try {
        await Promise.race([
          completedPromise,
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error('Timed out waiting for normal turn completion')), 8_000),
          ),
        ]);
        await flushCliTelemetry(1_000);
      } finally {
        rt.stop();
      }

      expect(completedPayload).not.toBeNull();
      const started = capturedEvents.find((e) => e.event === 'agent_turn_started');
      const finished = capturedEvents.find((e) => e.event === 'agent_turn_finished');
      expect(started).toBeDefined();
      expect(finished).toBeDefined();
      expect(started?.properties?.adapter).toBe('direct');
      expect(started?.properties?.cli_id).toBe('codex');
      expect(started?.properties?.['bubai.turn_id']).toBe('turn-normal-001');
      expect(finished?.properties?.adapter).toBe('direct');
      expect(finished?.properties?.cli_id).toBe('codex');
      expect(finished?.properties?.ok).toBe(true);
      expect(finished?.properties?.status).toBe('completed');
      expect(typeof finished?.properties?.duration_ms).toBe('number');

      const serialized = JSON.stringify(capturedEvents);
      expect(serialized).not.toContain('SUPER_SECRET_USER_PROMPT_DO_NOT_LEAK');
      expect(serialized).not.toContain('human-tok');
    } finally {
      await shutdownCliTelemetry(500);
      mockServer.stop(true);
      await new Promise<void>((resolve) => posthogServer.close(() => resolve()));
    }
  });
});

describe('CLI diagnostics upload', () => {
  it('bundles sanitized logs into a valid .tar.gz with zero sensitive leaks and parses HTTP 201', async () => {
    const logDir = makeTempDir();
    const fakeJwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiI5ODc2NTQzMjEwIn0.TJVA95OrM7E2cBab30RMHrHDcEfxjoYZgeFONFh7HgQ';

    fs.writeFileSync(
      path.join(logDir, 'bridge.log'),
      [
        JSON.stringify({
          ts: '2026-12-08T00:00:00.000Z',
          level: 'info',
          service: 'bubai-cli',
          event: 'bridge_state_changed',
          fields: {
            cwd: '/Users/bob/projects/bubai',
            token: 'secret-bridge-token',
            prompt: 'do not leak this prompt',
          },
        }),
        `raw line Bearer top_secret_bearer_123 path=/Users/bob/.ssh/id_rsa jwt=${fakeJwt}`,
      ].join('\n') + '\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(logDir, 'desktop.log'),
      `2026-12-08 desktop error at /Users/bob/AppData https://bubai.app/api?token=leaked_query_secret&ok=1\n`,
      'utf8',
    );

    // 1. Dry run
    const dry = await uploadCliDiagnostics({
      endpoint: 'https://telemetry.bubai.app',
      logDir,
      dryRun: true,
    });
    expect('dryRun' in dry && dry.dryRun).toBe(true);
    if ('dryRun' in dry) {
      expect(dry.valid).toBe(true);
      expect(dry.files.map((f) => f.name).sort()).toEqual(['bridge.log', 'desktop.log', 'runtime.json']);
      expect(dry.rawBytes).toBeGreaterThan(0);
      expect(dry.gzipBytes).toBeGreaterThan(0);
    }

    // 2. Real upload against local HTTP server returning 201
    let capturedHeaders: http.IncomingHttpHeaders = {};
    let capturedBody: Buffer = Buffer.alloc(0);
    let capturedUrl = '';

    const server = http.createServer((req, res) => {
      capturedHeaders = req.headers;
      capturedUrl = req.url ?? '';
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        capturedBody = Buffer.concat(chunks);
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ticketId: 'diag_20261208_abc123',
            key: 'diagnostics/cli/2026/12/08/diag_20261208_abc123.tar.gz',
            uploadedBytes: capturedBody.length,
            uploadedAt: '2026-12-08T02:55:00.000Z',
          }),
        );
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      const uploaded = await uploadCliDiagnostics({
        endpoint: `http://127.0.0.1:${port}`,
        token: 'cli-upload-auth-token',
        logDir,
      });

      expect('dryRun' in uploaded).toBe(false);
      if (!('dryRun' in uploaded)) {
        expect(uploaded.ticketId).toBe('diag_20261208_abc123');
        expect(uploaded.key).toBe('diagnostics/cli/2026/12/08/diag_20261208_abc123.tar.gz');
        expect(uploaded.uploadedBytes).toBe(capturedBody.length);
        expect(uploaded.uploadedAt).toBe('2026-12-08T02:55:00.000Z');
      }

      expect(capturedUrl).toBe('/v1/diagnostics');
      expect(capturedHeaders['content-type']).toBe('application/gzip');
      expect(capturedHeaders.authorization).toBe('Bearer cli-upload-auth-token');
      expect(capturedHeaders['x-telemetry-app']).toBe('cli');
      expect(String(capturedHeaders['x-telemetry-release'])).toMatch(/^bubai-cli@/);
      expect(capturedHeaders['x-telemetry-platform']).toBe(process.platform);
      expect(capturedHeaders['x-bubai-app']).toBeUndefined();

      // Decompress .tar.gz and verify zero sensitive leaks across all entries
      const tarBuf = zlib.gunzipSync(capturedBody);
      const entries = parsePosixUstarArchive(tarBuf);
      expect(entries.has('runtime.json')).toBe(true);
      expect(entries.has('bridge.log')).toBe(true);
      expect(entries.has('desktop.log')).toBe(true);

      const runtimeJson = JSON.parse(entries.get('runtime.json')!.toString('utf8')) as Record<string, unknown>;
      expect(runtimeJson.app).toBe('cli');
      expect(runtimeJson.os).toBe(process.platform);
      expect(runtimeJson.nodeVersion).toBe(process.version);
      expect(runtimeJson.arch).toBe(process.arch);

      const allText = [...entries.values()].map((b) => b.toString('utf8')).join('\n');
      expect(allText).not.toContain('/Users/bob');
      expect(allText).not.toContain('secret-bridge-token');
      expect(allText).not.toContain('do not leak this prompt');
      expect(allText).not.toContain('top_secret_bearer_123');
      expect(allText).not.toContain(fakeJwt);
      expect(allText).not.toContain('leaked_query_secret');
      expect(allText).toContain('ok=1');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('uses BUBAI_TELEMETRY_DIAGNOSTICS_TOKEN / compile fallback and never sends user session tokens', async () => {
    const configDir = makeTempDir('bubai-diag-cfg-');
    const logDir = makeTempDir('bubai-diag-logs-');
    process.env.BUBAI_CONFIG_DIR = configDir;
    process.env.BUBAI_TOKEN = 'user_session_token_must_not_be_sent';
    process.env.BUBAI_BOT_TOKEN = 'bot_token_must_not_be_sent';
    delete process.env.BUBAI_TELEMETRY_DIAGNOSTICS_TOKEN;
    saveCliConfig({ token: 'config_session_token_must_not_be_sent' }, configDir);

    // Token resolver precedence: explicit --token > env > compile fallback; ignores BUBAI_TOKEN / BUBAI_BOT_TOKEN
    expect(resolveCliDiagnosticsToken('cli-arg-tok', { BUBAI_TELEMETRY_DIAGNOSTICS_TOKEN: 'env-tok' }, 'cmp-tok')).toBe(
      'cli-arg-tok',
    );
    expect(resolveCliDiagnosticsToken(undefined, { BUBAI_TELEMETRY_DIAGNOSTICS_TOKEN: 'env-tok' }, 'cmp-tok')).toBe(
      'env-tok',
    );
    expect(resolveCliDiagnosticsToken(undefined, { BUBAI_TOKEN: 'user-tok' }, 'cmp-tok')).toBe('cmp-tok');
    expect(resolveCliDiagnosticsToken(undefined, { BUBAI_TOKEN: 'user-tok', BUBAI_BOT_TOKEN: 'bot-tok' }, '')).toBeUndefined();

    // Without diagnostics token or explicit --token, uploadCliDiagnostics must throw instead of leaking user session token
    let fetchCalled = false;
    await expect(
      uploadCliDiagnostics({
        endpoint: 'https://telemetry.bubai.app',
        logDir,
        fetchImpl: (async () => {
          fetchCalled = true;
          return new Response('{}', { status: 201 });
        }) as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/diagnostics upload token/i);
    expect(fetchCalled).toBe(false);

    // With BUBAI_TELEMETRY_DIAGNOSTICS_TOKEN set, sends that token and X-Telemetry-* headers
    process.env.BUBAI_TELEMETRY_DIAGNOSTICS_TOKEN = 'diag-env-secret-token';
    let seenAuth = '';
    let seenApp = '';
    const uploaded = await uploadCliDiagnostics({
      endpoint: 'https://telemetry.bubai.app',
      logDir,
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        const hdrs = new Headers(init?.headers);
        seenAuth = hdrs.get('authorization') ?? '';
        seenApp = hdrs.get('x-telemetry-app') ?? '';
        return new Response(
          JSON.stringify({
            ticketId: 'DIAG01',
            key: 'bubai/telemetry/diagnostics/2026-12-12/DIAG01.tar.gz',
            uploadedBytes: 100,
            uploadedAt: '2026-12-12T00:00:00.000Z',
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } },
        );
      }) as unknown as typeof fetch,
    });
    expect('ticketId' in uploaded && uploaded.ticketId).toBe('DIAG01');
    expect(seenAuth).toBe('Bearer diag-env-secret-token');
    expect(seenApp).toBe('cli');
  });
});
