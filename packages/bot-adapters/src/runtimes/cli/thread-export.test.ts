import { describe, expect, it } from 'bun:test';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import zlib from 'node:zlib';
import { startDirectBridge } from './provider.js';
import { openSessions } from './sessions.js';
import {
  exportNativeThread,
  isValidSessionId,
  THREAD_EXPORT_CAPABILITY,
  type CodexAppSpawnProcess,
} from './thread-export.js';

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createMockCodexAppProcess(
  onMethod: (method: string, params: Record<string, unknown>) => unknown,
): { proc: CodexAppSpawnProcess; receivedMethods: string[]; receivedReadParams: Array<Record<string, unknown>>; killed: () => boolean } {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const emitter = new EventEmitter();
  const receivedMethods: string[] = [];
  const receivedReadParams: Array<Record<string, unknown>> = [];
  let wasKilled = false;

  let buf = '';
  stdin.on('data', (chunk) => {
    buf += String(chunk);
    let idx = buf.indexOf('\n');
    while (idx !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (line) {
        const msg = JSON.parse(line) as { id?: number; method?: string; params?: Record<string, unknown> };
        if (msg.method) {
          receivedMethods.push(msg.method);
          if (msg.method === 'thread/read') {
            receivedReadParams.push(msg.params ?? {});
          }
          if (msg.id !== undefined) {
            try {
              const result = onMethod(msg.method, msg.params ?? {});
              stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\n');
            } catch (err) {
              stdout.write(
                JSON.stringify({
                  jsonrpc: '2.0',
                  id: msg.id,
                  error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
                }) + '\n',
              );
            }
          }
        }
      }
      idx = buf.indexOf('\n');
    }
  });

  const proc = Object.assign(emitter, {
    stdin,
    stdout,
    stderr,
    kill() {
      wasKilled = true;
      stdout.end();
      return true;
    },
  }) as unknown as CodexAppSpawnProcess;

  return { proc, receivedMethods, receivedReadParams, killed: () => wasKilled };
}

describe('thread-export native readers & security boundaries', () => {
  it('validates sessionId strictly and rejects path traversal, dots, slashes, null bytes, and whitespace', () => {
    expect(isValidSessionId('019d7f2a-1234-7000-8000-abcdef123456')).toBe(true);
    expect(isValidSessionId('sess_1.2-3')).toBe(true);
    expect(isValidSessionId('abcd')).toBe(true);

    expect(isValidSessionId('abc')).toBe(false);
    expect(isValidSessionId('.leading-dot')).toBe(false);
    expect(isValidSessionId('-leading-dash')).toBe(false);
    expect(isValidSessionId('../etc/passwd')).toBe(false);
    expect(isValidSessionId('sess..escape')).toBe(false);
    expect(isValidSessionId('a/b/c')).toBe(false);
    expect(isValidSessionId('a\\b\\c')).toBe(false);
    expect(isValidSessionId('sess\0null')).toBe(false);
    expect(isValidSessionId('sess with space')).toBe(false);
    expect(isValidSessionId(' sess-leading-space')).toBe(false);
    expect(isValidSessionId('a'.repeat(129))).toBe(false);
  });

  it('reads codex-app thread via JSON-RPC initialize -> initialized -> thread/read and returns pure Codex Thread JSON', async () => {
    const sessionId = '019d7f2a-1234-7000-8000-abcdef123456';
    const nativeThread = {
      id: sessionId,
      model: 'gpt-5.4',
      turns: [
        {
          id: 'turn_1',
          items: [
            { type: 'userMessage', text: 'hello' },
            { type: 'agentMessage', text: 'world' },
          ],
        },
      ],
    };
    const mock = createMockCodexAppProcess((method) => {
      if (method === 'initialize') return { serverInfo: { name: 'codex', version: '1.0.0' } };
      if (method === 'thread/read') return { thread: nativeThread };
      throw new Error(`unexpected method ${method}`);
    });
    const spawnedCalls: Array<{ exe: string; args: readonly string[] }> = [];

    const res = await exportNativeThread({
      agent: {
        cliId: 'codex-app',
        executable: '/usr/local/bin/codex',
        runtime: undefined,
      },
      request: {
        agentId: 'bot-1',
        cliId: 'codex-app',
        sessionId,
        messageId: 'msg-1',
      },
      deps: {
        spawnCodexApp: (exe, args) => {
          spawnedCalls.push({ exe, args });
          return mock.proc;
        },
      },
    });

    expect(spawnedCalls).toEqual([{ exe: '/usr/local/bin/codex', args: ['app-server', '--listen', 'stdio://'] }]);
    expect(mock.receivedMethods).toEqual(['initialize', 'initialized', 'thread/read']);
    expect(mock.receivedReadParams).toEqual([{ threadId: sessionId, includeTurns: true }]);
    expect(mock.killed()).toBe(true);

    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.format).toBe('codex-thread-json');
      expect(res.filename).toBe(`codex-thread-${sessionId}.json`);
      expect(res.contentType).toBe('application/json; charset=utf-8');
      expect(JSON.parse(res.rawJson)).toEqual(nativeThread);
      expect(res.byteLength).toBe(Buffer.byteLength(res.rawJson, 'utf8'));
    }
  });

  it('falls back to macOS ChatGPT app bundled codex binary on ENOENT', async () => {
    const sessionId = 'codex-macos-fallback-1';
    const tried: string[] = [];
    const mock = createMockCodexAppProcess((method) => {
      if (method === 'initialize') return {};
      if (method === 'thread/read') return { thread: { id: sessionId, turns: [] } };
      return {};
    });

    const res = await exportNativeThread({
      agent: { cliId: 'codex' },
      request: { agentId: 'bot-1', cliId: 'codex', sessionId, messageId: 'msg-1' },
      deps: {
        platform: 'darwin',
        macosCodexFallbackBin: '/Applications/MockCodex/codex',
        fileExists: (p) => p === '/Applications/MockCodex/codex',
        spawnCodexApp: (exe) => {
          tried.push(exe);
          if (exe === 'codex') {
            const err = Object.assign(new Error('spawn codex ENOENT'), { code: 'ENOENT' });
            throw err;
          }
          return mock.proc;
        },
      },
    });

    expect(tried).toEqual(['codex', '/Applications/MockCodex/codex']);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.format).toBe('codex-thread-json');
      expect(JSON.parse(res.rawJson)).toEqual({ id: sessionId, turns: [] });
    }
  });

  it('falls back to Codex rollout JSONL in sessions/ and archived_sessions/ when app-server fails', async () => {
    const dir = createTempDir('bub-codex-rollout-');
    try {
      const sessionId = '019d7f2a-9999-7000-8000-111122223333';
      const archivedId = '019d7f2a-8888-7000-8000-444455556666';
      const sessionsDir = path.join(dir, 'sessions', '2026', '12', '12');
      const archivedDir = path.join(dir, 'archived_sessions');
      fs.mkdirSync(sessionsDir, { recursive: true });
      fs.mkdirSync(archivedDir, { recursive: true });

      fs.writeFileSync(
        path.join(sessionsDir, `rollout-2026-12-12T00-00-00-${sessionId}.jsonl`),
        [
          JSON.stringify({ type: 'session_meta', id: sessionId }),
          JSON.stringify({ type: 'response_item', text: 'hello from rollout' }),
        ].join('\n') + '\n',
      );
      fs.writeFileSync(
        path.join(archivedDir, `rollout_2026_${archivedId}.jsonl`),
        JSON.stringify({ type: 'archived_entry', id: archivedId }) + '\n',
      );

      const failingRpc = async () => {
        throw new Error('codex app-server unavailable');
      };

      const res1 = await exportNativeThread({
        agent: { cliId: 'codex-app' },
        request: { agentId: 'bot-1', cliId: 'codex-app', sessionId, messageId: 'msg-1' },
        deps: { codexHome: dir, readCodexAppServer: failingRpc },
      });
      expect(res1.ok).toBe(true);
      if (res1.ok) {
        expect(res1.format).toBe('codex-rollout-json');
        expect(res1.filename).toBe(`codex-thread-${sessionId}.json`);
        const parsed = JSON.parse(res1.rawJson);
        expect(parsed.id).toBe(sessionId);
        expect(parsed.cliId).toBe('codex-app');
        expect(parsed.format).toBe('codex-rollout-json');
        expect(parsed.rolloutPath).toContain(sessionId);
        expect(parsed.records).toHaveLength(2);
        expect(parsed.records[1]).toEqual({ type: 'response_item', text: 'hello from rollout' });
      }

      const res2 = await exportNativeThread({
        agent: { cliId: 'codex' },
        request: { agentId: 'bot-1', cliId: 'codex', sessionId: archivedId, messageId: 'msg-2' },
        deps: { codexHome: dir, readCodexAppServer: failingRpc },
      });
      expect(res2.ok).toBe(true);
      if (res2.ok) {
        expect(res2.format).toBe('codex-rollout-json');
        expect(JSON.parse(res2.rawJson).records).toEqual([{ type: 'archived_entry', id: archivedId }]);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reads Antigravity transcript_full.jsonl and falls back to transcript.jsonl', async () => {
    const brainDir = createTempDir('bub-agy-brain-');
    try {
      const fullSess = 'agy-sess-full-1';
      const compactSess = 'agy-sess-compact-2';
      const fullLogs = path.join(brainDir, fullSess, '.system_generated', 'logs');
      const compactLogs = path.join(brainDir, compactSess, '.system_generated', 'logs');
      fs.mkdirSync(fullLogs, { recursive: true });
      fs.mkdirSync(compactLogs, { recursive: true });

      fs.writeFileSync(
        path.join(fullLogs, 'transcript_full.jsonl'),
        JSON.stringify({ type: 'USER_INPUT', text: 'full transcript' }) + '\n',
      );
      fs.writeFileSync(
        path.join(fullLogs, 'transcript.jsonl'),
        JSON.stringify({ type: 'USER_INPUT', text: 'compact transcript' }) + '\n',
      );
      fs.writeFileSync(
        path.join(compactLogs, 'transcript.jsonl'),
        JSON.stringify({ type: 'PLANNER_RESPONSE', text: 'only compact' }) + '\n',
      );

      const fullRes = await exportNativeThread({
        agent: { cliId: 'antigravity' },
        request: { agentId: 'bot-agy', cliId: 'antigravity', sessionId: fullSess, messageId: 'm1' },
        deps: { antigravityBrainDir: brainDir },
      });
      expect(fullRes.ok).toBe(true);
      if (fullRes.ok) {
        expect(fullRes.format).toBe('antigravity-transcript-json');
        expect(fullRes.filename).toBe(`antigravity-thread-${fullSess}.json`);
        const parsed = JSON.parse(fullRes.rawJson);
        expect(parsed).toEqual({
          id: fullSess,
          cliId: 'antigravity',
          format: 'antigravity-transcript-json',
          sourceFile: 'transcript_full.jsonl',
          records: [{ type: 'USER_INPUT', text: 'full transcript' }],
        });
      }

      const compactRes = await exportNativeThread({
        agent: { cliId: 'antigravity' },
        request: { agentId: 'bot-agy', cliId: 'antigravity', sessionId: compactSess, messageId: 'm2' },
        deps: { antigravityBrainDir: brainDir },
      });
      expect(compactRes.ok).toBe(true);
      if (compactRes.ok) {
        const parsed = JSON.parse(compactRes.rawJson);
        expect(parsed.sourceFile).toBe('transcript.jsonl');
        expect(parsed.records).toEqual([{ type: 'PLANNER_RESPONSE', text: 'only compact' }]);
      }
    } finally {
      fs.rmSync(brainDir, { recursive: true, force: true });
    }
  });

  it('reads Claude projects/*/<sessionId>.jsonl transcripts', async () => {
    const claudeDir = createTempDir('bub-claude-home-');
    try {
      const sessionId = 'claude-sess-9999';
      const projDir = path.join(claudeDir, 'projects', '-Users-dev-bubai');
      fs.mkdirSync(projDir, { recursive: true });
      fs.writeFileSync(
        path.join(projDir, `${sessionId}.jsonl`),
        [
          JSON.stringify({ type: 'user', message: { content: 'fix bug' } }),
          JSON.stringify({ type: 'assistant', message: { content: 'done' } }),
        ].join('\n') + '\n',
      );

      const res = await exportNativeThread({
        agent: { cliId: 'claude' },
        request: { agentId: 'bot-claude', cliId: 'claude', sessionId, messageId: 'm-claude' },
        deps: { claudeConfigDir: claudeDir },
      });

      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.format).toBe('claude-transcript-json');
        expect(res.filename).toBe(`claude-thread-${sessionId}.json`);
        const parsed = JSON.parse(res.rawJson);
        expect(parsed).toEqual({
          id: sessionId,
          cliId: 'claude',
          format: 'claude-transcript-json',
          sourceFile: `projects/-Users-dev-bubai/${sessionId}.jsonl`,
          records: [
            { type: 'user', message: { content: 'fix bug' } },
            { type: 'assistant', message: { content: 'done' } },
          ],
        });
      }
    } finally {
      fs.rmSync(claudeDir, { recursive: true, force: true });
    }
  });

  it('resolves missing sessionId from sessions bindings and delegate-runs/*.json fallback', async () => {
    const dir = createTempDir('bub-fallback-sess-');
    try {
      const claudeDir = path.join(dir, 'claude-home');
      const stateDir = path.join(dir, 'state');
      const projDir = path.join(claudeDir, 'projects', 'p1');
      fs.mkdirSync(projDir, { recursive: true });
      fs.mkdirSync(path.join(stateDir, 'delegate-runs'), { recursive: true });

      const fromChannelSess = 'sess-from-channel';
      const fromThreadSess = 'sess-from-thread';
      const fromDelegateSess = 'sess-from-delegate';
      for (const sid of [fromChannelSess, fromThreadSess, fromDelegateSess]) {
        fs.writeFileSync(path.join(projDir, `${sid}.jsonl`), JSON.stringify({ sid }) + '\n');
      }

      const sessions = openSessions(stateDir);
      sessions.set('channel:ch-1', fromChannelSess);
      sessions.set('channel:ch-1:thread:thr-1', fromThreadSess);

      fs.writeFileSync(
        path.join(stateDir, 'delegate-runs', 'sub-1.json'),
        JSON.stringify({
          subId: 'sub-1',
          messageId: 'msg-delegated-1',
          sessionId: fromDelegateSess,
        }),
      );

      const channelRes = await exportNativeThread({
        agent: { cliId: 'claude' },
        request: { agentId: 'bot-1', channelId: 'ch-1', messageId: 'msg-main' },
        stateDir,
        sessions,
        deps: { claudeConfigDir: claudeDir },
      });
      expect(channelRes.ok).toBe(true);
      if (channelRes.ok) expect(channelRes.sessionId).toBe(fromChannelSess);

      const threadRes = await exportNativeThread({
        agent: { cliId: 'claude' },
        request: { agentId: 'bot-1', channelId: 'ch-1', threadId: 'thr-1', messageId: 'msg-thr' },
        stateDir,
        sessions,
        deps: { claudeConfigDir: claudeDir },
      });
      expect(threadRes.ok).toBe(true);
      if (threadRes.ok) expect(threadRes.sessionId).toBe(fromThreadSess);

      const delegateRes = await exportNativeThread({
        agent: { cliId: 'claude' },
        request: { agentId: 'bot-1', channelId: 'ch-1', threadId: 'thr-1', messageId: 'msg-delegated-1' },
        stateDir,
        sessions,
        deps: { claudeConfigDir: claudeDir },
      });
      expect(delegateRes.ok).toBe(true);
      if (delegateRes.ok) expect(delegateRes.sessionId).toBe(fromDelegateSess);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects path traversal, symlinks escaping trusted roots, oversized files, unsupported runtimes, and missing sessions', async () => {
    const dir = createTempDir('bub-sec-export-');
    try {
      const secretFile = path.join(dir, 'secret.txt');
      fs.writeFileSync(secretFile, JSON.stringify({ secret: 'TOP_SECRET' }) + '\n');

      // 1. Path traversal in sessionId rejected immediately
      const traversalRes = await exportNativeThread({
        agent: { cliId: 'claude' },
        request: { agentId: 'bot-1', sessionId: '../../../etc/passwd', messageId: 'm1' },
      });
      expect(traversalRes).toEqual({
        ok: false,
        code: 'INVALID_SESSION_ID',
        error: 'Invalid sessionId format',
      });

      // 2. Symlink in Antigravity brainDir rejected
      const brainDir = path.join(dir, 'brain');
      const symlinkLogs = path.join(brainDir, 'sess-sym-1', '.system_generated', 'logs');
      fs.mkdirSync(symlinkLogs, { recursive: true });
      fs.symlinkSync(secretFile, path.join(symlinkLogs, 'transcript_full.jsonl'));
      const symAgyRes = await exportNativeThread({
        agent: { cliId: 'antigravity' },
        request: { agentId: 'bot-1', sessionId: 'sess-sym-1', messageId: 'm2' },
        deps: { antigravityBrainDir: brainDir },
      });
      expect(symAgyRes.ok).toBe(false);
      if (!symAgyRes.ok) expect(symAgyRes.code).toBe('INVALID_SESSION_ID');

      // 3. Symlinked Claude project directory pointing outside root rejected
      const claudeDir = path.join(dir, 'claude');
      const outsideProj = path.join(dir, 'outside-proj');
      fs.mkdirSync(path.join(claudeDir, 'projects'), { recursive: true });
      fs.mkdirSync(outsideProj, { recursive: true });
      fs.writeFileSync(path.join(outsideProj, 'sess-escape-1.jsonl'), JSON.stringify({ secret: true }) + '\n');
      fs.symlinkSync(outsideProj, path.join(claudeDir, 'projects', 'evil-link'));
      const symClaudeRes = await exportNativeThread({
        agent: { cliId: 'claude' },
        request: { agentId: 'bot-1', sessionId: 'sess-escape-1', messageId: 'm3' },
        deps: { claudeConfigDir: claudeDir },
      });
      expect(symClaudeRes.ok).toBe(false);
      if (!symClaudeRes.ok) expect(symClaudeRes.code).toBe('INVALID_SESSION_ID');

      // 4. Symlinked Codex rollout file rejected
      const codexHome = path.join(dir, 'codex');
      fs.mkdirSync(path.join(codexHome, 'sessions'), { recursive: true });
      fs.symlinkSync(secretFile, path.join(codexHome, 'sessions', 'rollout-2026-sess-codex-sym.jsonl'));
      const symCodexRes = await exportNativeThread({
        agent: { cliId: 'codex-app' },
        request: { agentId: 'bot-1', sessionId: 'sess-codex-sym', messageId: 'm4' },
        deps: { codexHome, readCodexAppServer: async () => null },
      });
      expect(symCodexRes.ok).toBe(false);
      if (!symCodexRes.ok) expect(symCodexRes.code).toBe('INVALID_SESSION_ID');

      // 5. Oversized file rejected with PAYLOAD_TOO_LARGE
      const bigProj = path.join(claudeDir, 'projects', 'real-proj');
      fs.mkdirSync(bigProj, { recursive: true });
      fs.writeFileSync(path.join(bigProj, 'sess-huge-1.jsonl'), JSON.stringify({ data: 'x'.repeat(2048) }) + '\n');
      const hugeRes = await exportNativeThread({
        agent: { cliId: 'claude' },
        request: { agentId: 'bot-1', sessionId: 'sess-huge-1', messageId: 'm5' },
        deps: { claudeConfigDir: claudeDir, maxRawBytes: 512 },
      });
      expect(hugeRes.ok).toBe(false);
      if (!hugeRes.ok) expect(hugeRes.code).toBe('PAYLOAD_TOO_LARGE');

      // 6. Unsupported runtime returns UNSUPPORTED_RUNTIME
      const unsupportedRes = await exportNativeThread({
        agent: { cliId: 'cursor' },
        request: { agentId: 'bot-1', cliId: 'cursor', sessionId: 'sess-cursor-1', messageId: 'm6' },
      });
      expect(unsupportedRes.ok).toBe(false);
      if (!unsupportedRes.ok) expect(unsupportedRes.code).toBe('UNSUPPORTED_RUNTIME');

      // 7. Missing session returns SESSION_NOT_FOUND
      const missingRes = await exportNativeThread({
        agent: { cliId: 'claude' },
        request: { agentId: 'bot-1', sessionId: 'sess-does-not-exist', messageId: 'm7' },
        deps: { claudeConfigDir: claudeDir },
      });
      expect(missingRes.ok).toBe(false);
      if (!missingRes.ok) expect(missingRes.code).toBe('SESSION_NOT_FOUND');

      // 8. PiBot JSONL session export (valid + symlink escape + missing)
      const piDir = path.join(dir, 'pi-sessions');
      fs.mkdirSync(piDir, { recursive: true });
      fs.writeFileSync(
        path.join(piDir, 'pi-1234567890abcdef12345678.jsonl'),
        [
          JSON.stringify({ type: 'session', version: 1, id: 'pi-1234567890abcdef12345678', bindingKey: 'k' }),
          JSON.stringify({ type: 'message', id: 'm1', parentId: null, message: { role: 'user', content: 'hi' } }),
        ].join('\n') + '\n',
      );
      const piOk = await exportNativeThread({
        agent: { cliId: 'pi' },
        request: { agentId: 'bot-pi', cliId: 'pi', sessionId: 'pi-1234567890abcdef12345678', messageId: 'm8' },
        deps: { piSessionsDir: piDir },
      });
      expect(piOk.ok).toBe(true);
      if (piOk.ok) {
        expect(piOk.cliId).toBe('pi');
        expect(piOk.format).toBe('pi-session-jsonl');
        expect(piOk.filename).toBe('pi-thread-pi-1234567890abcdef12345678.json');
        expect(JSON.parse(piOk.rawJson).records).toHaveLength(2);
      }

      fs.symlinkSync(secretFile, path.join(piDir, 'pi-symlink-escape.jsonl'));
      const piSym = await exportNativeThread({
        agent: { cliId: 'pi' },
        request: { agentId: 'bot-pi', cliId: 'pi', sessionId: 'pi-symlink-escape', messageId: 'm9' },
        deps: { piSessionsDir: piDir },
      });
      expect(piSym.ok).toBe(false);
      if (!piSym.ok) expect(piSym.code).toBe('INVALID_SESSION_ID');

      const piMissing = await exportNativeThread({
        agent: { cliId: 'pi' },
        request: { agentId: 'bot-pi', cliId: 'pi', sessionId: 'pi-missing-session-1', messageId: 'm10' },
        deps: { piSessionsDir: piDir },
      });
      expect(piMissing.ok).toBe(false);
      if (!piMissing.ok) expect(piMissing.code).toBe('SESSION_NOT_FOUND');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('advertises thread_export capability in startDirectBridge and streams gzip-base64 chunks + ack over /ws/bot', async () => {
    const dir = createTempDir('bub-gw-export-');
    const claudeDir = path.join(dir, 'claude');
    const prevClaudeDir = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = claudeDir;

    const sessionId = 'sess-live-ws-1';
    const projDir = path.join(claudeDir, 'projects', 'demo');
    fs.mkdirSync(projDir, { recursive: true });
    fs.writeFileSync(
      path.join(projDir, `${sessionId}.jsonl`),
      JSON.stringify({ type: 'assistant', text: 'streamed over ws gzip chunks' }) + '\n',
    );

    const hellos: Array<Record<string, unknown>> = [];
    const chunks: Array<Record<string, unknown>> = [];
    const acks: Array<Record<string, unknown>> = [];
    let serverWs: { send(data: string): void } | null = null;
    let resolveHello!: () => void;
    const helloReady = new Promise<void>((r) => {
      resolveHello = r;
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
            agent: { id: 'bot_claude_ws', name: 'Claude WS', role: 'agent', status: 'online' },
            apiKey: 'bot_tok_ws',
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
                payload: { connectionId: 'conn_ws_1', agentIds: ['bot_claude_ws'] },
              }),
            );
            resolveHello();
          } else if (msg.type === 'bot.thread.export.chunk') {
            chunks.push(msg.payload);
          } else if (msg.type === 'bot.thread.export.ack') {
            acks.push(msg.payload);
            resolveAck();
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
          externalId: 'ext-claude-ws',
          name: 'Claude WS',
          cliId: 'claude',
          workingDir: dir,
          permissionMode: 'full-access',
        },
      ],
    );

    try {
      await helloReady;
      const firstAgent = (hellos[0]!.agents as Array<{ capabilities: string[] }>)[0]!;
      expect(firstAgent.capabilities).toContain(THREAD_EXPORT_CAPABILITY);

      serverWs!.send(
        JSON.stringify({
          type: 'bot.thread.export',
          payload: {
            requestId: 'req-ws-1',
            agentId: 'bot_claude_ws',
            externalId: 'ext-claude-ws',
            cliId: 'claude',
            sessionId,
            messageId: 'msg-ws-1',
          },
        }),
      );

      await ackReady;
      expect(chunks.length).toBeGreaterThanOrEqual(1);
      expect(acks).toHaveLength(1);
      expect(acks[0]).toMatchObject({
        requestId: 'req-ws-1',
        agentId: 'bot_claude_ws',
        ok: true,
        cliId: 'claude',
        sessionId,
        format: 'claude-transcript-json',
        filename: `claude-thread-${sessionId}.json`,
        totalChunks: chunks.length,
      });

      const combinedB64 = chunks
        .sort((a, b) => Number(a.seq) - Number(b.seq))
        .map((c) => String(c.data))
        .join('');
      const decompressed = zlib.gunzipSync(Buffer.from(combinedB64, 'base64')).toString('utf8');
      expect(JSON.parse(decompressed)).toMatchObject({
        id: sessionId,
        cliId: 'claude',
        format: 'claude-transcript-json',
        records: [{ type: 'assistant', text: 'streamed over ws gzip chunks' }],
      });
    } finally {
      bridge.stop();
      srv.stop(true);
      if (prevClaudeDir === undefined) {
        delete process.env.CLAUDE_CONFIG_DIR;
      } else {
        process.env.CLAUDE_CONFIG_DIR = prevClaudeDir;
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
