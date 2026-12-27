import { spawn, type ChildProcessByStdio } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { THREAD_EXPORT_CAPABILITY } from '../../core/types.js';
import type { ThreadExportRequest, ThreadExportResponse } from '../../transports/gateway/provider.js';
import { resolveAntigravityBrainDir } from './adapters/antigravity.js';
import { cliExecutable, resolveCliId } from './adapters/registry.js';
import { createJsonRpcStdio } from './jsonrpc.js';
import type { openSessions } from './sessions.js';
import type { CliAgent, CliId } from './types.js';

export { THREAD_EXPORT_CAPABILITY };

export const VALID_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{3,127}$/;
export const MAX_RAW_THREAD_BYTES = 50 * 1024 * 1024;
export const MAX_COMPRESSED_THREAD_BYTES = 16 * 1024 * 1024;
export const THREAD_EXPORT_CHUNK_BASE64_BYTES = 512 * 1024;
export const CODEX_APP_READ_TIMEOUT_MS = 15_000;
export const MACOS_CODEX_FALLBACK_BIN =
  '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex';

const MAX_DELEGATE_RUN_FILE_BYTES = 1 * 1024 * 1024;
const MAX_DELEGATE_RUN_FILES_SCANNED = 2_000;
const MAX_CODEX_WALK_DEPTH = 6;
const MAX_CODEX_WALK_ENTRIES = 50_000;

const SUPPORTED_CLI_IDS = new Set<CliId>(['codex-app', 'codex', 'antigravity', 'claude', 'pi']);

export function isValidSessionId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    VALID_SESSION_ID_RE.test(value) &&
    !value.includes('..')
  );
}

export type SafeFileReadResult =
  | { kind: 'ok'; buffer: Buffer; realPath: string; relativePath: string; mtimeMs: number }
  | { kind: 'not_found' }
  | { kind: 'too_large'; size: number }
  | { kind: 'unsafe'; reason: string };

/**
 * Reads a regular file strictly contained within `rootDir` after resolving real paths.
 * Rejects symlinks, directories, paths escaping `rootDir`, and files larger than `maxBytes`.
 */
export function readRegularFileWithinRoot(
  rootDir: string,
  candidatePath: string,
  maxBytes = MAX_RAW_THREAD_BYTES,
): SafeFileReadResult {
  let rootReal: string;
  try {
    rootReal = fs.realpathSync(rootDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'not_found' };
    return { kind: 'unsafe', reason: 'Trusted session root is inaccessible' };
  }

  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(candidatePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'not_found' };
    return { kind: 'unsafe', reason: 'Session file is inaccessible' };
  }

  if (lstat.isSymbolicLink() || !lstat.isFile()) {
    return { kind: 'unsafe', reason: 'Refused symlink or non-regular file in session directory' };
  }

  let targetReal: string;
  try {
    targetReal = fs.realpathSync(candidatePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'not_found' };
    return { kind: 'unsafe', reason: 'Failed to resolve real path for session file' };
  }

  const rel = path.relative(rootReal, targetReal);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    return { kind: 'unsafe', reason: 'Refused file escaping trusted session root' };
  }

  let fd: number | undefined;
  try {
    fd = fs.openSync(targetReal, 'r');
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      return { kind: 'unsafe', reason: 'Target descriptor is not a regular file' };
    }
    if (st.size > maxBytes) {
      return { kind: 'too_large', size: st.size };
    }

    const chunks: Buffer[] = [];
    let totalRead = 0;
    const chunkSize = Math.min(Math.max(st.size, 4096), 256 * 1024);
    while (true) {
      const buf = Buffer.allocUnsafe(chunkSize);
      const bytesRead = fs.readSync(fd, buf, 0, chunkSize, totalRead);
      if (bytesRead <= 0) break;
      totalRead += bytesRead;
      if (totalRead > maxBytes) {
        return { kind: 'too_large', size: totalRead };
      }
      chunks.push(bytesRead === chunkSize ? buf : buf.subarray(0, bytesRead));
    }
    return {
      kind: 'ok',
      buffer: Buffer.concat(chunks, totalRead),
      realPath: targetReal,
      relativePath: rel.split(path.sep).join('/'),
      mtimeMs: st.mtimeMs,
    };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'not_found' };
    return { kind: 'unsafe', reason: err instanceof Error ? err.message : 'Failed to read session file' };
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
}

export function parseJsonlRecords(raw: string): unknown[] {
  const records: unknown[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      records.push(JSON.parse(trimmed));
    } catch {
      records.push({ _parseError: true, raw: trimmed });
    }
  }
  return records;
}

export type CodexAppSpawnProcess = Pick<ChildProcessByStdio<Writable, Readable, Readable>, 'stdin' | 'stdout' | 'stderr' | 'kill' | 'once' | 'on'>;

export interface ThreadExportDeps {
  codexHome?: string;
  antigravityBrainDir?: string;
  claudeConfigDir?: string;
  piSessionsDir?: string;
  platform?: NodeJS.Platform;
  macosCodexFallbackBin?: string;
  maxRawBytes?: number;
  codexAppTimeoutMs?: number;
  fileExists?: (filePath: string) => boolean;
  spawnCodexApp?: (
    executable: string,
    args: readonly string[],
    options: { env: NodeJS.ProcessEnv },
  ) => CodexAppSpawnProcess;
  readCodexAppServer?: (params: {
    cliId: 'codex-app' | 'codex';
    sessionId: string;
    executable?: string;
    env?: Record<string, string>;
    timeoutMs: number;
  }) => Promise<unknown | null>;
}

export interface ResolveFallbackSessionParams {
  stateDir?: string;
  scope?: string;
  agentId: string;
  externalId?: string | null;
  channelId?: string | null;
  threadId?: string | null;
  messageId?: string | null;
  sessions?: ReturnType<typeof openSessions>;
}

export function resolveFallbackSessionId(params: ResolveFallbackSessionParams): string | undefined {
  const { sessions, stateDir, scope, agentId, externalId, channelId, threadId, messageId } = params;

  const trySessionKey = (key: string): string | undefined => {
    if (!sessions) return undefined;
    try {
      const value = sessions.get(key);
      if (typeof value === 'string' && value.trim()) return value.trim();
    } catch {
      // Ignore corrupt session entry during fallback lookup
    }
    return undefined;
  };

  // 1. Exact messageId binding key (parallel forked main-channel turns).
  if (sessions && scope && channelId && messageId) {
    const fromAgentMsg = trySessionKey(JSON.stringify([scope, agentId, channelId, messageId]));
    if (fromAgentMsg) return fromAgentMsg;
    if (externalId && externalId !== agentId) {
      const fromExtMsg = trySessionKey(JSON.stringify([scope, externalId, channelId, messageId]));
      if (fromExtMsg) return fromExtMsg;
    }
  }

  // 2. Delegate run records matched by exact messageId.
  if (stateDir && messageId) {
    const runsDir = path.join(stateDir, 'delegate-runs');
    try {
      const entries = fs.readdirSync(runsDir, { withFileTypes: true });
      let scanned = 0;
      for (const entry of entries) {
        if (scanned >= MAX_DELEGATE_RUN_FILES_SCANNED) break;
        if (entry.isSymbolicLink() || !entry.isFile() || !entry.name.endsWith('.json')) continue;
        scanned += 1;
        const readRes = readRegularFileWithinRoot(
          runsDir,
          path.join(runsDir, entry.name),
          MAX_DELEGATE_RUN_FILE_BYTES,
        );
        if (readRes.kind !== 'ok') continue;
        try {
          const parsed = JSON.parse(readRes.buffer.toString('utf8')) as {
            messageId?: unknown;
            sessionId?: unknown;
          };
          if (
            parsed &&
            parsed.messageId === messageId &&
            typeof parsed.sessionId === 'string' &&
            parsed.sessionId.trim()
          ) {
            return parsed.sessionId.trim();
          }
        } catch {
          // Ignore unreadable delegate run file
        }
      }
    } catch {
      // delegate-runs directory absent or inaccessible
    }
  }

  // 3. Thread / channel binding keys in sessions store.
  if (sessions && channelId) {
    const candidates: string[] = [];
    if (threadId) {
      if (scope) {
        candidates.push(JSON.stringify([scope, agentId, channelId, threadId]));
        if (externalId && externalId !== agentId) {
          candidates.push(JSON.stringify([scope, externalId, channelId, threadId]));
        }
      }
      candidates.push(`channel:${channelId}:thread:${threadId}`);
    }
    if (scope) {
      candidates.push(JSON.stringify([scope, agentId, channelId, '']));
      if (externalId && externalId !== agentId) {
        candidates.push(JSON.stringify([scope, externalId, channelId, '']));
      }
    }
    candidates.push(`channel:${channelId}`);

    for (const key of candidates) {
      const found = trySessionKey(key);
      if (found) return found;
    }
  }

  return undefined;
}

function buildCodexCandidateExecutables(
  cliId: 'codex-app' | 'codex',
  explicitExecutable: string | undefined,
  deps: ThreadExportDeps,
): string[] {
  const candidates: string[] = [];
  const primary = explicitExecutable?.trim() || cliExecutable(cliId);
  if (primary) candidates.push(primary);

  const platform = deps.platform ?? process.platform;
  const fallbackBin = deps.macosCodexFallbackBin ?? MACOS_CODEX_FALLBACK_BIN;
  const exists = deps.fileExists ?? fs.existsSync;
  if (platform === 'darwin' && fallbackBin && !candidates.includes(fallbackBin) && exists(fallbackBin)) {
    candidates.push(fallbackBin);
  }
  return candidates;
}

export async function readCodexThreadViaAppServer(params: {
  cliId: 'codex-app' | 'codex';
  sessionId: string;
  executable?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  deps?: ThreadExportDeps;
}): Promise<unknown | null> {
  const deps = params.deps ?? {};
  const timeoutMs = params.timeoutMs ?? deps.codexAppTimeoutMs ?? CODEX_APP_READ_TIMEOUT_MS;
  if (deps.readCodexAppServer) {
    try {
      const result = await deps.readCodexAppServer({
        cliId: params.cliId,
        sessionId: params.sessionId,
        executable: params.executable,
        env: params.env,
        timeoutMs,
      });
      if (!result || typeof result !== 'object') return null;
      return 'thread' in result && (result as { thread?: unknown }).thread !== undefined
        ? (result as { thread?: unknown }).thread
        : result;
    } catch {
      return null;
    }
  }

  const candidates = buildCodexCandidateExecutables(params.cliId, params.executable, deps);
  const spawnImpl =
    deps.spawnCodexApp ??
    ((exe: string, args: readonly string[], opts: { env: NodeJS.ProcessEnv }) =>
      spawn(exe, [...args], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: opts.env,
        windowsHide: true,
      }));
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    ...(params.env ?? {}),
    ...(deps.codexHome ? { CODEX_HOME: deps.codexHome } : {}),
  };

  for (const candidate of candidates) {
    let isMissingBin = false;
    const deadline = Date.now() + timeoutMs;
    const controller = new AbortController();
    const abortTimer = setTimeout(() => {
      controller.abort(new Error(`codex app-server thread/read timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    abortTimer.unref?.();

    let child: CodexAppSpawnProcess | undefined;
    try {
      child = spawnImpl(candidate, ['app-server', '--listen', 'stdio://'], { env: childEnv });
      child.stdin?.on?.('error', () => {});
      child.stdout?.on?.('error', () => {});
      child.stderr?.on?.('error', () => {});
      child.stderr?.resume?.();
      child.once('error', (err: NodeJS.ErrnoException) => {
        if (err?.code === 'ENOENT') isMissingBin = true;
        controller.abort(err);
      });
      child.once('exit', () => {
        if (!controller.signal.aborted) {
          controller.abort(new Error('codex app-server exited before responding'));
        }
      });

      const rpc = createJsonRpcStdio(child.stdin, child.stdout, controller.signal);
      try {
        const initRemaining = Math.max(500, deadline - Date.now());
        await rpc.request(
          'initialize',
          {
            clientInfo: { name: 'bubai', version: '1' },
            capabilities: { experimentalApi: true },
          },
          initRemaining,
        );
        rpc.notify('initialized');

        const readRemaining = Math.max(500, deadline - Date.now());
        const res = await rpc.request(
          'thread/read',
          {
            threadId: params.sessionId,
            includeTurns: true,
          },
          readRemaining,
        );
        if (res && typeof res === 'object') {
          const thread =
            'thread' in res && (res as { thread?: unknown }).thread !== undefined
              ? (res as { thread?: unknown }).thread
              : res;
          if (thread && typeof thread === 'object') {
            return thread;
          }
        }
      } finally {
        rpc.close();
      }
      return null;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        isMissingBin = true;
      }
      if (!isMissingBin) {
        return null;
      }
    } finally {
      clearTimeout(abortTimer);
      if (child) {
        try {
          child.stdin.end();
        } catch {
          // ignore
        }
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
      }
    }
  }

  return null;
}

function matchesCodexRolloutName(filename: string, sessionId: string): boolean {
  return (
    (filename.startsWith('rollout-') && filename.endsWith(`-${sessionId}.jsonl`)) ||
    filename.endsWith(`_${sessionId}.jsonl`)
  );
}

function findCodexRolloutCandidate(
  searchRoot: string,
  sessionId: string,
): { matchedPath?: string; unsafeReason?: string } {
  let visited = 0;
  const stack: Array<{ dir: string; depth: number }> = [{ dir: searchRoot, depth: 0 }];
  while (stack.length > 0 && visited < MAX_CODEX_WALK_ENTRIES) {
    const current = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      visited += 1;
      if (visited > MAX_CODEX_WALK_ENTRIES) break;
      const fullPath = path.join(current.dir, entry.name);
      if (matchesCodexRolloutName(entry.name, sessionId)) {
        if (entry.isSymbolicLink() || !entry.isFile()) {
          return { unsafeReason: 'Refused symlink or non-regular Codex rollout file' };
        }
        return { matchedPath: fullPath };
      }
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory() && current.depth < MAX_CODEX_WALK_DEPTH) {
        stack.push({ dir: fullPath, depth: current.depth + 1 });
      }
    }
  }
  return {};
}

function serializeWithinLimit(
  value: unknown,
  maxBytes: number,
): { ok: true; rawJson: string; byteLength: number } | { ok: false; code: 'PAYLOAD_TOO_LARGE'; error: string } {
  const rawJson = JSON.stringify(value, null, 2);
  const byteLength = Buffer.byteLength(rawJson, 'utf8');
  if (byteLength > maxBytes) {
    return {
      ok: false,
      code: 'PAYLOAD_TOO_LARGE',
      error: `Serialized thread JSON (${byteLength} bytes) exceeds max limit (${maxBytes} bytes)`,
    };
  }
  return { ok: true, rawJson, byteLength };
}

async function readCodexThread(params: {
  cliId: 'codex-app' | 'codex';
  sessionId: string;
  executable?: string;
  env?: Record<string, string>;
  deps: ThreadExportDeps;
}): Promise<ThreadExportResponse> {
  const { cliId, sessionId, executable, env, deps } = params;
  const maxBytes = deps.maxRawBytes ?? MAX_RAW_THREAD_BYTES;

  // 1. Primary: short-lived read-only codex app-server JSON-RPC thread/read
  const rpcThread = await readCodexThreadViaAppServer({
    cliId,
    sessionId,
    executable,
    env,
    deps,
  });
  if (rpcThread && typeof rpcThread === 'object') {
    const serialized = serializeWithinLimit(rpcThread, maxBytes);
    if (!serialized.ok) return serialized;
    return {
      ok: true,
      cliId,
      sessionId,
      format: 'codex-thread-json',
      filename: `codex-thread-${sessionId}.json`,
      contentType: 'application/json; charset=utf-8',
      rawJson: serialized.rawJson,
      byteLength: serialized.byteLength,
    };
  }

  // 2. Fallback: rollout JSONL under CODEX_HOME/{sessions,archived_sessions}
  const codexHome = deps.codexHome ?? (process.env.CODEX_HOME?.trim() || path.join(os.homedir(), '.codex'));
  for (const subDir of ['sessions', 'archived_sessions'] as const) {
    const searchRoot = path.join(codexHome, subDir);
    const located = findCodexRolloutCandidate(searchRoot, sessionId);
    if (located.unsafeReason) {
      return { ok: false, code: 'INVALID_SESSION_ID', error: located.unsafeReason };
    }
    if (!located.matchedPath) continue;

    const fileRes = readRegularFileWithinRoot(searchRoot, located.matchedPath, maxBytes);
    if (fileRes.kind === 'not_found') continue;
    if (fileRes.kind === 'too_large') {
      return {
        ok: false,
        code: 'PAYLOAD_TOO_LARGE',
        error: `Codex rollout file exceeds ${maxBytes} bytes limit`,
      };
    }
    if (fileRes.kind === 'unsafe') {
      return { ok: false, code: 'INVALID_SESSION_ID', error: fileRes.reason };
    }

    const records = parseJsonlRecords(fileRes.buffer.toString('utf8'));
    const rolloutPath = `${subDir}/${fileRes.relativePath}`;
    const serialized = serializeWithinLimit(
      {
        id: sessionId,
        cliId,
        format: 'codex-rollout-json',
        rolloutPath,
        records,
      },
      maxBytes,
    );
    if (!serialized.ok) return serialized;
    return {
      ok: true,
      cliId,
      sessionId,
      format: 'codex-rollout-json',
      filename: `codex-thread-${sessionId}.json`,
      contentType: 'application/json; charset=utf-8',
      rawJson: serialized.rawJson,
      byteLength: serialized.byteLength,
    };
  }

  return {
    ok: false,
    code: 'SESSION_NOT_FOUND',
    error: `Codex session "${sessionId}" was not found locally`,
  };
}

function readAntigravityThread(params: {
  sessionId: string;
  deps: ThreadExportDeps;
}): ThreadExportResponse {
  const { sessionId, deps } = params;
  const maxBytes = deps.maxRawBytes ?? MAX_RAW_THREAD_BYTES;
  const brainDir = deps.antigravityBrainDir ?? resolveAntigravityBrainDir();

  for (const filename of ['transcript_full.jsonl', 'transcript.jsonl'] as const) {
    const candidate = path.join(brainDir, sessionId, '.system_generated', 'logs', filename);
    const fileRes = readRegularFileWithinRoot(brainDir, candidate, maxBytes);
    if (fileRes.kind === 'not_found') continue;
    if (fileRes.kind === 'too_large') {
      return {
        ok: false,
        code: 'PAYLOAD_TOO_LARGE',
        error: `Antigravity transcript file "${filename}" exceeds ${maxBytes} bytes limit`,
      };
    }
    if (fileRes.kind === 'unsafe') {
      return { ok: false, code: 'INVALID_SESSION_ID', error: fileRes.reason };
    }

    const records = parseJsonlRecords(fileRes.buffer.toString('utf8'));
    const serialized = serializeWithinLimit(
      {
        id: sessionId,
        cliId: 'antigravity',
        format: 'antigravity-transcript-json',
        sourceFile: filename,
        records,
      },
      maxBytes,
    );
    if (!serialized.ok) return serialized;
    return {
      ok: true,
      cliId: 'antigravity',
      sessionId,
      format: 'antigravity-transcript-json',
      filename: `antigravity-thread-${sessionId}.json`,
      contentType: 'application/json; charset=utf-8',
      rawJson: serialized.rawJson,
      byteLength: serialized.byteLength,
    };
  }

  return {
    ok: false,
    code: 'SESSION_NOT_FOUND',
    error: `Antigravity transcript for session "${sessionId}" was not found locally`,
  };
}

function readClaudeThread(params: {
  sessionId: string;
  deps: ThreadExportDeps;
}): ThreadExportResponse {
  const { sessionId, deps } = params;
  const maxBytes = deps.maxRawBytes ?? MAX_RAW_THREAD_BYTES;
  const claudeConfigDir =
    deps.claudeConfigDir ?? (process.env.CLAUDE_CONFIG_DIR?.trim() || path.join(os.homedir(), '.claude'));
  const projectsDir = path.join(claudeConfigDir, 'projects');

  let projectEntries: fs.Dirent[];
  try {
    projectEntries = fs.readdirSync(projectsDir, { withFileTypes: true });
  } catch {
    return {
      ok: false,
      code: 'SESSION_NOT_FOUND',
      error: `Claude session "${sessionId}" was not found locally`,
    };
  }

  let best: Extract<SafeFileReadResult, { kind: 'ok' }> | undefined;
  for (const entry of projectEntries) {
    const candidate = path.join(projectsDir, entry.name, `${sessionId}.jsonl`);
    const fileRes = readRegularFileWithinRoot(projectsDir, candidate, maxBytes);
    if (fileRes.kind === 'not_found') continue;
    if (fileRes.kind === 'too_large') {
      return {
        ok: false,
        code: 'PAYLOAD_TOO_LARGE',
        error: `Claude transcript file exceeds ${maxBytes} bytes limit`,
      };
    }
    if (fileRes.kind === 'unsafe') {
      return { ok: false, code: 'INVALID_SESSION_ID', error: fileRes.reason };
    }
    if (!best || fileRes.mtimeMs > best.mtimeMs) {
      best = fileRes;
    }
  }

  if (!best) {
    return {
      ok: false,
      code: 'SESSION_NOT_FOUND',
      error: `Claude session "${sessionId}" was not found locally`,
    };
  }

  const records = parseJsonlRecords(best.buffer.toString('utf8'));
  const serialized = serializeWithinLimit(
    {
      id: sessionId,
      cliId: 'claude',
      format: 'claude-transcript-json',
      sourceFile: `projects/${best.relativePath}`,
      records,
    },
    maxBytes,
  );
  if (!serialized.ok) return serialized;
  return {
    ok: true,
    cliId: 'claude',
    sessionId,
    format: 'claude-transcript-json',
    filename: `claude-thread-${sessionId}.json`,
    contentType: 'application/json; charset=utf-8',
    rawJson: serialized.rawJson,
    byteLength: serialized.byteLength,
  };
}

function readPiThread(params: {
  sessionId: string;
  stateDir?: string;
  deps: ThreadExportDeps;
}): ThreadExportResponse {
  const { sessionId, stateDir, deps } = params;
  const maxBytes = deps.maxRawBytes ?? MAX_RAW_THREAD_BYTES;
  const piSessionsDir =
    deps.piSessionsDir ??
    path.join(
      stateDir?.trim() || process.env.BUBAI_CONFIG_DIR?.trim() || path.join(os.homedir(), '.bubai'),
      'pi-sessions',
    );
  const candidate = path.join(piSessionsDir, `${sessionId}.jsonl`);
  const fileRes = readRegularFileWithinRoot(piSessionsDir, candidate, maxBytes);
  if (fileRes.kind === 'not_found') {
    return {
      ok: false,
      code: 'SESSION_NOT_FOUND',
      error: `Pi session "${sessionId}" was not found locally`,
    };
  }
  if (fileRes.kind === 'too_large') {
    return {
      ok: false,
      code: 'PAYLOAD_TOO_LARGE',
      error: `Pi session transcript exceeds ${maxBytes} bytes limit`,
    };
  }
  if (fileRes.kind === 'unsafe') {
    return { ok: false, code: 'INVALID_SESSION_ID', error: fileRes.reason };
  }

  const records = parseJsonlRecords(fileRes.buffer.toString('utf8'));
  const serialized = serializeWithinLimit(
    {
      id: sessionId,
      cliId: 'pi',
      format: 'pi-session-jsonl',
      sourceFile: fileRes.relativePath,
      records,
    },
    maxBytes,
  );
  if (!serialized.ok) return serialized;
  return {
    ok: true,
    cliId: 'pi',
    sessionId,
    format: 'pi-session-jsonl',
    filename: `pi-thread-${sessionId}.json`,
    contentType: 'application/json; charset=utf-8',
    rawJson: serialized.rawJson,
    byteLength: serialized.byteLength,
  };
}

export interface ExportNativeThreadParams {
  agent?: Pick<CliAgent, 'cliId' | 'executable' | 'runtime'>;
  request: Pick<
    ThreadExportRequest,
    'agentId' | 'externalId' | 'cliId' | 'sessionId' | 'channelId' | 'threadId' | 'messageId'
  >;
  stateDir?: string;
  scope?: string;
  sessions?: ReturnType<typeof openSessions>;
  deps?: ThreadExportDeps;
}

export async function exportNativeThread(
  params: ExportNativeThreadParams,
): Promise<ThreadExportResponse> {
  const { agent, request, stateDir, scope, sessions, deps = {} } = params;

  // Validate explicit sessionId immediately before any filesystem/RPC work.
  const hasExplicitSessionId =
    request.sessionId !== undefined && request.sessionId !== null && request.sessionId !== '';
  if (hasExplicitSessionId && !isValidSessionId(request.sessionId)) {
    return {
      ok: false,
      code: 'INVALID_SESSION_ID',
      error: 'Invalid sessionId format',
    };
  }

  const rawCliId =
    (typeof request.cliId === 'string' && request.cliId.trim()) ||
    agent?.cliId ||
    '';
  const cliId = resolveCliId(rawCliId);
  if (!cliId || !SUPPORTED_CLI_IDS.has(cliId)) {
    return {
      ok: false,
      code: 'UNSUPPORTED_RUNTIME',
      error: `Thread export is not supported for CLI runtime "${rawCliId || 'unknown'}"`,
    };
  }

  const resolvedSessionId = hasExplicitSessionId
    ? (request.sessionId as string)
    : resolveFallbackSessionId({
        stateDir,
        scope,
        agentId: request.agentId,
        externalId: request.externalId,
        channelId: request.channelId,
        threadId: request.threadId,
        messageId: request.messageId,
        sessions,
      });

  if (!resolvedSessionId) {
    return {
      ok: false,
      code: 'SESSION_NOT_FOUND',
      error: 'No local sessionId found for this message',
    };
  }

  if (!isValidSessionId(resolvedSessionId)) {
    return {
      ok: false,
      code: 'INVALID_SESSION_ID',
      error: 'Resolved sessionId has invalid format',
    };
  }

  if (cliId === 'codex-app' || cliId === 'codex') {
    return await readCodexThread({
      cliId,
      sessionId: resolvedSessionId,
      executable: agent?.executable,
      env: agent?.runtime?.env,
      deps,
    });
  }

  if (cliId === 'antigravity') {
    return readAntigravityThread({ sessionId: resolvedSessionId, deps });
  }

  if (cliId === 'pi') {
    return readPiThread({ sessionId: resolvedSessionId, stateDir, deps });
  }

  return readClaudeThread({ sessionId: resolvedSessionId, deps });
}
