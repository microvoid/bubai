import { waitForProcessGroups } from '@bubx/agent/process';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { version as pkgVersion } from '../package.json';
import { getConfigPath, loadCliConfig } from './config';
import { startRuntime } from './runtime';
import { configuredAgents, type RuntimeMode } from './direct-config';
import { type BotmuxBridgeOptions } from '@bubx/bot-adapters/runtimes/botmux';
import {
  DirectSessionPool,
  executeCli,
  findStdinAliasPath,
  isBusyCliSession,
  isMissingCliSession,
  loadOrCreatePostSecret,
  signPostToken,
  verifyPostToken,
} from '@bubx/bot-adapters/runtimes/cli';
import type { MessageAttachment } from '@buzz-botmux/chat-client';

export type Status = { version?: string; supportsActivation?: boolean; supportsDirectPresets?: boolean; supportsToolHydration?: boolean; supportsDrain?: boolean; supportsDelegate?: boolean; draining?: boolean; restartScheduled?: boolean; activeTurns?: number; legacyOwnerPid?: number; mode: RuntimeMode; piAgents?: string[]; directAgents: string[]; state: 'connecting' | 'online'; pid: number; online: number };

export function currentCliVersion(): string {
  return process.env.BUBAI_TEST_CLI_VERSION || pkgVersion;
}

export type DaemonScope = 'main' | 'companion';

function socketPath(namespace: DaemonScope = 'main') {
  const scope = createHash('sha256').update(path.resolve(getConfigPath())).digest('hex').slice(0, 24);
  if (process.platform === 'win32') return '\\\\.\\pipe\\bub-' + scope + (namespace === 'companion' ? '-companion' : '');
  // Unix socket paths have a small platform limit, even for deeply nested configs.
  const dir = path.join('/tmp', `bub-${os.userInfo().uid}-${scope}`);
  fs.mkdirSync(dir, { mode: 0o700, recursive: true });
  const st = fs.lstatSync(dir);
  if (!st.isDirectory() || st.uid !== os.userInfo().uid || (st.mode & 0o077)) {
    throw new Error(`Unsafe bridge runtime directory: ${dir}`);
  }
  return path.join(dir, namespace === 'companion' ? 'companion.sock' : 'bridge.sock');
}

function isCompiledBinary() {
  return import.meta.url.startsWith('file:///$bunfs/') || import.meta.url.startsWith('/$bunfs/');
}

function daemonSpawnArgs(entry: string | undefined, daemonArgs: string[]) {
  if (isCompiledBinary()) return ['_bridge-daemon', ...daemonArgs];
  const resolvedEntry = entry || process.argv[1]!;
  return [resolvedEntry, '_bridge-daemon', ...daemonArgs];
}

export function daemonEntryForRestart(): string {
  return isCompiledBinary() ? '' : (process.argv[1] ?? '');
}

const activationTimeoutMs = 60_000;

export interface DaemonPostRequest {
  token: string;
  text?: string;
  files?: string[];
  topLevel?: boolean;
}

export interface DaemonPostResponse {
  ok: true;
  message: { id: string; channelId: string; threadId?: string | null; content: string; attachments?: MessageAttachment[] };
}

export interface DaemonScheduleRequest {
  token: string;
  action: 'add' | 'list' | 'update' | 'pause' | 'resume' | 'remove' | 'run';
  id?: string;
  title?: string;
  prompt?: string;
  scheduleKind?: 'interval' | 'cron' | 'once';
  intervalSec?: number;
  cronExpr?: string;
  timezone?: string;
  runAt?: string;
  delaySec?: number;
  expiresAt?: string;
  silent?: boolean;
  topLevel?: boolean;
  maxRuns?: number;
}

export interface DaemonDelegateRequest {
  token?: string;
  action?: 'run' | 'list';
  agent?: string;
  prompt?: string;
  session?: string;
  timeoutMs?: number;
  depth?: number;
}

export interface DaemonDelegateAgentInfo {
  externalId: string;
  agentId?: string;
  name: string;
  cliId: string;
  workingDir: string;
  permissionMode: string;
  model?: string;
  reasoningEffort?: string;
  online: boolean;
}

export interface DaemonDelegateResponse {
  ok: true;
  agents?: DaemonDelegateAgentInfo[];
  agent?: { externalId: string; agentId?: string; name: string; cliId: string };
  sessionKey?: string;
  sessionId?: string;
  content?: string;
  durationMs?: number;
}

const DELEGATE_DEFAULT_TIMEOUT_MS = 300_000;
const DELEGATE_MAX_TIMEOUT_MS = 600_000;
const DELEGATE_MAX_DEPTH = 3;

const POST_RATE_LIMIT_MAX = 20;
const POST_RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000;
const POST_MAX_FILES = 16;
const POST_MAX_TOTAL_BYTES = 64 * 1024 * 1024;

const MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.json': 'application/json',
  '.pdf': 'application/pdf',
};

function sendRawDaemonCommand<T>(command: string, sock: string, timeoutMs: number): Promise<T | null> {
  return new Promise((resolve, reject) => {
    const req = net.createConnection(sock, () => req.write(command + '\n'));
    let body = '';
    req.setEncoding('utf8').on('data', part => { body += part; });
    req.on('end', () => {
      if (!body.trim()) {
        resolve(null);
        return;
      }
      try {
        const response = JSON.parse(body);
        if (response.error) throw new Error(response.error);
        resolve(response as T);
      } catch (err) { reject(err); }
    });
    req.on('error', (err: NodeJS.ErrnoException) => {
      if (
        err.code === 'ENOENT' ||
        err.code === 'ECONNREFUSED' ||
        err.code === 'ECONNRESET' ||
        err.code === 'EPIPE'
      ) {
        resolve(null);
      } else {
        reject(err);
      }
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error('Local bridge did not respond')));
  });
}

function sendDaemonCommand(command: string, scope: DaemonScope, timeoutMs: number): Promise<Status | null> {
  return sendRawDaemonCommand<Status>(command, socketPath(scope), timeoutMs);
}

export async function postViaDaemon(
  payload: DaemonPostRequest,
  customSocketPath?: string,
): Promise<DaemonPostResponse> {
  const sock = customSocketPath || socketPath('main');
  const response = await sendRawDaemonCommand<DaemonPostResponse>('post ' + JSON.stringify(payload), sock, 35_000);
  if (!response?.ok) throw new Error('Local bridge is not running or did not accept the post request.');
  return response;
}

export async function scheduleViaDaemon(
  payload: DaemonScheduleRequest,
  customSocketPath?: string,
): Promise<Record<string, unknown>> {
  const sock = customSocketPath || socketPath('main');
  const response = await sendRawDaemonCommand<Record<string, unknown>>('schedule ' + JSON.stringify(payload), sock, 15_000);
  if (!response?.ok) throw new Error('Local bridge is not running or did not accept the schedule request.');
  return response;
}

export async function delegateViaDaemon(
  payload: DaemonDelegateRequest,
  customSocketPath?: string,
): Promise<DaemonDelegateResponse> {
  const sock = customSocketPath || socketPath('main');
  const timeoutMs =
    typeof payload.timeoutMs === 'number' && Number.isFinite(payload.timeoutMs)
      ? Math.min(Math.max(payload.timeoutMs, 5_000), DELEGATE_MAX_TIMEOUT_MS)
      : payload.action === 'list'
        ? 10_000
        : DELEGATE_DEFAULT_TIMEOUT_MS;
  const response = await sendRawDaemonCommand<DaemonDelegateResponse>(
    'delegate ' + JSON.stringify(payload),
    sock,
    timeoutMs + 15_000,
  );
  if (!response?.ok) throw new Error('Local bridge is not running or did not accept the delegate request.');
  return response;
}

export function daemonRequest(stop = false, scope: DaemonScope = 'main') {
  return sendDaemonCommand(stop ? 'stop' : 'status', scope, 3000);
}

export function drainDaemon(timeoutMs?: number, scope: DaemonScope = 'main') {
  const payload = timeoutMs !== undefined ? JSON.stringify({ timeoutMs }) : '{}';
  return sendDaemonCommand('drain ' + payload, scope, 5000);
}

export function restartDaemon(
  payload: { execPath?: string; entry: string; args: string[]; timeoutMs?: number },
  scope: DaemonScope = 'main',
) {
  return sendDaemonCommand('restart ' + JSON.stringify(payload), scope, 5000);
}

export async function activateOnDaemon(ids: string[], scope: DaemonScope = 'main') {
  const response = await sendDaemonCommand('activate ' + JSON.stringify(ids), scope, activationTimeoutMs + 5000);
  if (!response?.supportsActivation) throw new Error('The bridge changed during activation. Retry the add command.');
}

async function clearStaleSocket(scope: DaemonScope) {
  if (process.platform === 'win32') return;
  const socket = socketPath(scope);
  const stale = fs.lstatSync(socket, { throwIfNoEntry: false });
  if (stale?.isSocket() && !await daemonRequest(false, scope)) {
    const current = fs.lstatSync(socket, { throwIfNoEntry: false });
    if (current?.ino === stale.ino) fs.rmSync(socket, { force: true });
  }
}

export async function runDaemon(
  options: BotmuxBridgeOptions & { includeDesktopBotmux?: boolean }, mode: RuntimeMode, concurrency?: number, selectedAgents?: string[],
  scope: DaemonScope = 'main', legacyOwnerPid?: number,
) {
  const online = new Set<string>();
  const postSecret = loadOrCreatePostSecret(options.stateDir);
  const postRateLimits = new Map<string, { count: number; windowStart: number }>();
  const delegatePool = new DirectSessionPool();
  const delegateSessions = new Map<string, string>();
  let bridge: Awaited<ReturnType<typeof startRuntime>> | undefined;
  let draining = false;
  let restartScheduled = false;
  function status(): Status {
    return {
      version: currentCliVersion(),
      supportsActivation: true,
      supportsDirectPresets: true,
      supportsToolHydration: true,
      supportsDrain: true,
      supportsDelegate: true,
      ...(draining ? { draining: true } : {}),
      ...(restartScheduled ? { restartScheduled: true } : {}),
      activeTurns: bridge?.activeTurnCount() ?? 0,
      ...(legacyOwnerPid ? { legacyOwnerPid } : {}),
      state: bridge && bridge.agentIds.every(id => online.has(id)) ? 'online' : 'connecting',
      mode: bridge?.mode ?? mode,
      pid: process.pid,
      online: online.size,
      directAgents: bridge?.directIds.filter(id => online.has(id)) ?? [],
      piAgents: bridge?.piIds.filter(id => online.has(id)) ?? [],
    };
  }

  async function activate(command: string) {
    const ids: unknown = JSON.parse(command.slice('activate '.length));
    if (!Array.isArray(ids) || !ids.length || ids.some(id => typeof id !== 'string' || !id)) {
      throw new Error('Expected a list of configured agent IDs');
    }
    const deadline = Date.now() + activationTimeoutMs;
    while (!closing && !bridge && Date.now() < deadline) await delay(100);
    if (!bridge || closing) throw new Error('Bridge unavailable during agent activation');
    await bridge.activateAgents(ids);
    while (!closing && Date.now() < deadline) {
      if (ids.every(id => online.has(bridge!.agentIdFor(id) ?? ''))) return;
      await delay(100);
    }
    throw new Error('The gateway did not confirm the added agents online. Check bridge.log and retry.');
  }

  async function handlePost(command: string): Promise<DaemonPostResponse> {
    const raw = JSON.parse(command.slice('post '.length)) as Partial<DaemonPostRequest>;
    if (!raw || typeof raw !== 'object' || typeof raw.token !== 'string' || !raw.token) {
      throw new Error('Missing BUBAI_POST_TOKEN');
    }
    const claims = verifyPostToken(postSecret, raw.token);
    const now = Date.now();
    const bucket = postRateLimits.get(claims.turnId);
    if (bucket && now - bucket.windowStart < POST_RATE_LIMIT_WINDOW_MS) {
      if (bucket.count >= POST_RATE_LIMIT_MAX) {
        throw new Error(`Proactive post rate limit exceeded (max ${POST_RATE_LIMIT_MAX} per hour for this turn)`);
      }
      bucket.count += 1;
    } else {
      postRateLimits.set(claims.turnId, { count: 1, windowStart: now });
    }
    const text = typeof raw.text === 'string' ? raw.text.trim() : '';
    const filePaths = Array.isArray(raw.files) ? raw.files.filter((f): f is string => typeof f === 'string' && f.trim().length > 0) : [];
    if (!text && !filePaths.length) throw new Error('Message text or --file is required');
    if (filePaths.length > POST_MAX_FILES) throw new Error(`Too many attachments (max ${POST_MAX_FILES})`);
    const stdinAlias = findStdinAliasPath(filePaths);
    if (stdinAlias) throw new Error(`Cannot attach stdin alias "${stdinAlias}" via --file`);

    const sdk = bridge?.sdkFor(claims.botId);
    if (!sdk) throw new Error(`Bot ${claims.botId} is not online on this local bridge`);

    const attachments: MessageAttachment[] = [];
    let totalBytes = 0;
    for (const filePath of filePaths) {
      const resolved = path.resolve(filePath);
      const stat = await fs.promises.stat(resolved);
      if (!stat.isFile()) throw new Error(`Attachment is not a regular file: ${filePath}`);
      totalBytes += stat.size;
      if (totalBytes > POST_MAX_TOTAL_BYTES) throw new Error('Attachments exceed 64 MiB limit');
      const bytes = await fs.promises.readFile(resolved);
      const ext = path.extname(resolved).toLowerCase();
      const mimeType = MIME_BY_EXT[ext] || 'application/octet-stream';
      const form = new FormData();
      form.set('file', new File([bytes], path.basename(resolved), { type: mimeType }));
      attachments.push(await sdk.uploadFile(form, { turnId: claims.turnId, signal: AbortSignal.timeout(30_000) }));
    }

    const threadId = raw.topLevel ? null : (claims.threadId ?? null);
    const res = await sdk.sendBotMessage({
      botId: claims.botId,
      channelId: claims.channelId,
      threadId,
      content: text,
      standalone: true,
      ...(attachments.length ? { attachments } : {}),
    });
    return { ok: true, message: res.message };
  }

  async function handleSchedule(command: string): Promise<Record<string, unknown>> {
    const raw = JSON.parse(command.slice('schedule '.length)) as Partial<DaemonScheduleRequest>;
    if (!raw || typeof raw !== 'object' || typeof raw.token !== 'string' || !raw.token) {
      throw new Error('Missing BUBAI_POST_TOKEN');
    }
    const claims = verifyPostToken(postSecret, raw.token);
    const sdk = bridge?.sdkFor(claims.botId);
    if (!sdk) throw new Error(`Bot ${claims.botId} is not online on this local bridge`);

    switch (raw.action) {
      case 'add': {
        if (!raw.prompt?.trim()) throw new Error('Schedule --prompt is required');
        const hasInterval = raw.intervalSec !== undefined && Number.isFinite(raw.intervalSec);
        const hasCron = typeof raw.cronExpr === 'string' && raw.cronExpr.trim().length > 0;
        const hasRunAt = typeof raw.runAt === 'string' && raw.runAt.trim().length > 0;
        const hasDelay = raw.delaySec !== undefined && Number.isFinite(raw.delaySec);
        if (!hasInterval && !hasCron && !hasRunAt && !hasDelay) {
          throw new Error('Specify one of --every, --cron, --at, or --in');
        }
        return sdk.createBotSchedule({
          botId: claims.botId,
          channelId: claims.channelId,
          threadId: raw.topLevel ? null : (claims.threadId ?? null),
          ...(raw.title !== undefined ? { title: raw.title } : {}),
          prompt: raw.prompt.trim(),
          ...(raw.scheduleKind ? { scheduleKind: raw.scheduleKind } : {}),
          ...(hasInterval ? { intervalSec: Math.floor(raw.intervalSec!) } : {}),
          ...(hasCron ? { cronExpr: raw.cronExpr!.trim() } : {}),
          ...(raw.timezone ? { timezone: raw.timezone.trim() } : {}),
          ...(hasRunAt ? { runAt: raw.runAt!.trim() } : {}),
          ...(hasDelay ? { delaySec: Math.floor(raw.delaySec!) } : {}),
          ...(raw.expiresAt ? { expiresAt: raw.expiresAt.trim() } : {}),
          silent: Boolean(raw.silent),
          ...(raw.maxRuns !== undefined ? { maxRuns: raw.maxRuns } : {}),
        });
      }
      case 'list':
        return sdk.listBotSchedules(claims.channelId, claims.botId);
      case 'update': {
        if (!raw.id) throw new Error('Schedule id is required');
        const hasInterval = raw.intervalSec !== undefined && Number.isFinite(raw.intervalSec);
        const hasCron = typeof raw.cronExpr === 'string' && raw.cronExpr.trim().length > 0;
        const hasRunAt = typeof raw.runAt === 'string' && raw.runAt.trim().length > 0;
        const hasDelay = raw.delaySec !== undefined && Number.isFinite(raw.delaySec);
        return sdk.updateBotSchedule(raw.id, {
          channelId: claims.channelId,
          botId: claims.botId,
          ...(raw.title !== undefined ? { title: raw.title } : {}),
          ...(raw.prompt !== undefined ? { prompt: raw.prompt } : {}),
          ...(raw.scheduleKind ? { scheduleKind: raw.scheduleKind } : {}),
          ...(hasInterval ? { intervalSec: Math.floor(raw.intervalSec!) } : {}),
          ...(hasCron ? { cronExpr: raw.cronExpr!.trim() } : {}),
          ...(raw.timezone ? { timezone: raw.timezone.trim() } : {}),
          ...(hasRunAt ? { runAt: raw.runAt!.trim() } : {}),
          ...(hasDelay ? { delaySec: Math.floor(raw.delaySec!) } : {}),
          ...(raw.expiresAt ? { expiresAt: raw.expiresAt.trim() } : {}),
          ...(raw.silent !== undefined ? { silent: Boolean(raw.silent) } : {}),
          ...(raw.maxRuns !== undefined ? { maxRuns: raw.maxRuns } : {}),
        });
      }
      case 'pause':
        if (!raw.id) throw new Error('Schedule id is required');
        return sdk.updateBotSchedule(raw.id, { channelId: claims.channelId, botId: claims.botId, enabled: false });
      case 'resume':
        if (!raw.id) throw new Error('Schedule id is required');
        return sdk.updateBotSchedule(raw.id, { channelId: claims.channelId, botId: claims.botId, enabled: true });
      case 'remove':
        if (!raw.id) throw new Error('Schedule id is required');
        return sdk.deleteBotSchedule(raw.id, claims.channelId, claims.botId);
      case 'run':
        if (!raw.id) throw new Error('Schedule id is required');
        return sdk.runBotSchedule(raw.id, claims.channelId, claims.botId);
      default:
        throw new Error(`Unsupported schedule action: ${String(raw.action)}`);
    }
  }

  async function handleDelegate(command: string, clientSignal: AbortSignal): Promise<DaemonDelegateResponse> {
    const raw = JSON.parse(command.slice('delegate '.length)) as Partial<DaemonDelegateRequest>;
    if (!raw || typeof raw !== 'object') throw new Error('Invalid delegate payload');
    const claims = raw.token ? verifyPostToken(postSecret, raw.token) : undefined;
    const depth = typeof raw.depth === 'number' && Number.isFinite(raw.depth) ? Math.max(0, Math.floor(raw.depth)) : 0;
    const agents = configuredAgents();

    if (raw.action === 'list') {
      return {
        ok: true,
        agents: agents.map(agent => {
          const agentId = bridge?.agentIdFor(agent.externalId);
          return {
            externalId: agent.externalId,
            ...(agentId ? { agentId } : {}),
            name: agent.name,
            cliId: agent.cliId,
            workingDir: agent.workingDir,
            permissionMode: agent.permissionMode,
            ...(agent.runtime?.model ? { model: agent.runtime.model } : {}),
            ...(agent.runtime?.reasoningEffort ? { reasoningEffort: agent.runtime.reasoningEffort } : {}),
            online: Boolean(agentId && online.has(agentId)),
          };
        }),
      };
    }

    if (depth >= DELEGATE_MAX_DEPTH) {
      throw new Error(`Delegate recursion depth limit exceeded (max ${DELEGATE_MAX_DEPTH})`);
    }
    const targetRef = typeof raw.agent === 'string' ? raw.agent.trim() : '';
    const prompt = typeof raw.prompt === 'string' ? raw.prompt.trim() : '';
    if (!targetRef) throw new Error('Delegate --agent <name|id> is required');
    if (!prompt) throw new Error('Delegate --prompt <task> is required');

    const refLower = targetRef.toLowerCase();
    const exactMatches = agents.filter(agent => {
      const agentId = bridge?.agentIdFor(agent.externalId);
      return agent.externalId === targetRef || agentId === targetRef || agent.name === targetRef;
    });
    const matches = exactMatches.length
      ? exactMatches
      : agents.filter(agent => agent.name.toLowerCase() === refLower);
    if (matches.length === 0) {
      const available = agents.map(a => `"${a.name}" (${a.externalId})`).join(', ');
      throw new Error(`Local agent "${targetRef}" not found. Available: ${available || 'none'}`);
    }
    if (matches.length > 1) {
      throw new Error(`Ambiguous local agent "${targetRef}". Specify its externalId.`);
    }
    const target = matches[0]!;
    const targetAgentId = bridge?.agentIdFor(target.externalId);
    if (claims && (claims.botId === target.externalId || (targetAgentId && claims.botId === targetAgentId))) {
      throw new Error(`Cannot delegate to yourself ("${target.name}")`);
    }

    const timeoutMs =
      typeof raw.timeoutMs === 'number' && Number.isFinite(raw.timeoutMs)
        ? Math.min(Math.max(Math.floor(raw.timeoutMs), 5_000), DELEGATE_MAX_TIMEOUT_MS)
        : DELEGATE_DEFAULT_TIMEOUT_MS;
    const explicitSession = typeof raw.session === 'string' ? raw.session.trim() : '';
    const persistSession = Boolean(explicitSession || claims?.turnId);
    const sessionKey = explicitSession || (claims?.turnId ? `turn:${claims.turnId}` : `oneshot:${randomUUID()}`);
    const sessionPoolKey = JSON.stringify(['delegate', target.externalId, sessionKey]);
    const existingSessionId = persistSession ? delegateSessions.get(sessionPoolKey) : undefined;

    const compiled = isCompiledBinary();
    const bundled = !import.meta.url.endsWith('.ts');
    const entry = bundled && !compiled ? fileURLToPath(import.meta.url) : undefined;
    const workerCommand = compiled ? ['_direct-worker'] : entry ? [entry, '_direct-worker'] : undefined;
    const turnWorkerCommand = compiled ? ['_direct-turn'] : entry ? [entry, '_direct-turn'] : undefined;

    const turnEnv: Record<string, string> = {
      BUBAI_DELEGATE_DEPTH: String(depth + 1),
      ...(claims
        ? {
            BUBAI_CHANNEL_ID: claims.channelId,
            ...(claims.threadId ? { BUBAI_THREAD_ID: claims.threadId } : {}),
            BUBAI_IPC_SOCKET: socket,
            ...(targetAgentId
              ? {
                  BUBAI_BOT_ID: targetAgentId,
                  BUBAI_POST_TOKEN: signPostToken(postSecret, {
                    botId: targetAgentId,
                    channelId: claims.channelId,
                    ...(claims.threadId ? { threadId: claims.threadId } : {}),
                    turnId: claims.turnId,
                  }),
                }
              : {}),
          }
        : {}),
    };

    const controller = new AbortController();
    const onClientAbort = () => controller.abort(clientSignal.reason ?? new Error('Delegate aborted'));
    if (clientSignal.aborted) onClientAbort();
    else clientSignal.addEventListener('abort', onClientAbort, { once: true });
    const timer = setTimeout(() => controller.abort(new Error(`Delegate timed out after ${timeoutMs}ms`)), timeoutMs);
    timer.unref?.();

    const startedAt = Date.now();
    try {
      const invoke = (sessionId?: string) =>
        executeCli(target, prompt, sessionId, controller.signal, () => {}, undefined, {
          workerCommand,
          turnWorkerCommand,
          turnEnv,
          sessionPool: delegatePool,
          sessionPoolKey,
        });
      const reply = await invoke(existingSessionId).catch(err => {
        if (!existingSessionId || (!isMissingCliSession(target, err) && !isBusyCliSession(target, err))) throw err;
        delegatePool.evict(sessionPoolKey);
        delegateSessions.delete(sessionPoolKey);
        return invoke();
      });
      if (reply.sessionId && persistSession) {
        delegateSessions.set(sessionPoolKey, reply.sessionId);
      }
      return {
        ok: true,
        agent: {
          externalId: target.externalId,
          ...(targetAgentId ? { agentId: targetAgentId } : {}),
          name: target.name,
          cliId: target.cliId,
        },
        sessionKey,
        ...(reply.sessionId ? { sessionId: reply.sessionId } : {}),
        content: reply.content,
        durationMs: Date.now() - startedAt,
      };
    } finally {
      clearTimeout(timer);
      clientSignal.removeEventListener('abort', onClientAbort);
      if (!persistSession) delegatePool.evict(sessionPoolKey);
    }
  }

  const server = net.createServer(client => {
    client.on('error', () => client.destroy());
    client.setTimeout(3000, () => client.destroy());
    let input = '';
    function read(chunk: string) {
      input += chunk;
      if (input.length > 262_144) { client.destroy(); return; }
      const end = input.indexOf('\n');
      if (end < 0) return;
      client.off('data', read);
      const command = input.slice(0, end).trim();
      if (command.startsWith('activate ')) {
        client.setTimeout(activationTimeoutMs + 5000);
        void activate(command).then(
          () => client.end(JSON.stringify(status())),
          error => client.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) })),
        );
        return;
      }
      if (command.startsWith('post ')) {
        client.setTimeout(35_000);
        void handlePost(command).then(
          result => client.end(JSON.stringify(result)),
          error => client.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) })),
        );
        return;
      }
      if (command.startsWith('schedule ')) {
        client.setTimeout(15_000);
        void handleSchedule(command).then(
          result => client.end(JSON.stringify(result)),
          error => client.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) })),
        );
        return;
      }
      if (command.startsWith('delegate ')) {
        let reqTimeoutMs = DELEGATE_DEFAULT_TIMEOUT_MS;
        try {
          const parsed = JSON.parse(command.slice('delegate '.length)) as Partial<DaemonDelegateRequest>;
          if (parsed.action === 'list') reqTimeoutMs = 10_000;
          else if (typeof parsed.timeoutMs === 'number' && Number.isFinite(parsed.timeoutMs)) {
            reqTimeoutMs = Math.min(Math.max(Math.floor(parsed.timeoutMs), 5_000), DELEGATE_MAX_TIMEOUT_MS);
          }
        } catch { /* handleDelegate will report parse error */ }
        client.setTimeout(reqTimeoutMs + 15_000);
        const delegateAbort = new AbortController();
        let responded = false;
        client.once('close', () => {
          if (!responded) delegateAbort.abort(new Error('Delegate client disconnected'));
        });
        void handleDelegate(command, delegateAbort.signal).then(
          result => {
            responded = true;
            client.end(JSON.stringify(result));
          },
          error => {
            responded = true;
            client.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
          },
        );
        return;
      }
      if (command.startsWith('drain')) {
        let timeoutMs: number | undefined;
        const jsonPart = command.slice('drain'.length).trim();
        if (jsonPart) {
          try {
            const parsed = JSON.parse(jsonPart) as { timeoutMs?: number };
            if (typeof parsed.timeoutMs === 'number' && parsed.timeoutMs >= 0) timeoutMs = parsed.timeoutMs;
          } catch { /* ignore */ }
        }
        draining = true;
        client.end(JSON.stringify(status()));
        void gracefulShutdown({ timeoutMs });
        return;
      }
      if (command.startsWith('restart ')) {
        let parsed: { execPath?: string; entry?: string; args?: string[]; timeoutMs?: number } = {};
        try {
          parsed = JSON.parse(command.slice('restart '.length)) as typeof parsed;
        } catch {
          client.end(JSON.stringify({ error: 'Invalid restart payload' }));
          return;
        }
        const execPath = typeof parsed.execPath === 'string' && parsed.execPath ? parsed.execPath : process.execPath;
        const entry = typeof parsed.entry === 'string' ? parsed.entry : (isCompiledBinary() ? '' : (process.argv[1] ?? ''));
        const args = Array.isArray(parsed.args) ? parsed.args.filter((a): a is string => typeof a === 'string') : [];
        const timeoutMs = typeof parsed.timeoutMs === 'number' && parsed.timeoutMs >= 0 ? parsed.timeoutMs : undefined;
        draining = true;
        restartScheduled = true;
        client.end(JSON.stringify(status()));
        void gracefulShutdown({ timeoutMs, respawn: { execPath, entry, args } });
        return;
      }
      if (command === 'stop') {
        client.end(JSON.stringify(status()), () => {
          void shutdown();
        });
        return;
      }
      client.end(JSON.stringify(status()));
    }
    client.setEncoding('utf8').on('data', read);
  });
  let ownerWatch: NodeJS.Timeout | undefined;
  let configWatcher: fs.FSWatcher | undefined;
  let configReloadTimer: NodeJS.Timeout | undefined;
  let keepaliveTimer: NodeJS.Timeout | undefined;
  let disconnectedSince: number | null = null;
  let lastWatchdogReconnectAt = 0;
  let closing = false;
  const logDaemonEvent = (event: string, extra?: Record<string, unknown>) => {
    try {
      console.error(JSON.stringify({
        ts: new Date().toISOString(),
        event,
        pid: process.pid,
        ...extra,
      }));
    } catch {
      /* ignore logging failures */
    }
  };
  const onUncaughtException = (err: unknown) => {
    logDaemonEvent('bridge.uncaught_exception', {
      error: err instanceof Error ? err.message : String(err),
      stack: err instanceof Error ? err.stack : undefined,
    });
  };
  const onUnhandledRejection = (reason: unknown) => {
    logDaemonEvent('bridge.unhandled_rejection', {
      error: reason instanceof Error ? reason.message : String(reason),
      stack: reason instanceof Error ? reason.stack : undefined,
    });
  };
  const onSighup = () => {
    logDaemonEvent('bridge.sighup_ignored');
  };
  const onExit = (code: number) => {
    logDaemonEvent('bridge.exit', { code, closing, online: online.size });
  };
  const cleanupProcessHooks = () => {
    clearInterval(keepaliveTimer);
    process.off('uncaughtException', onUncaughtException);
    process.off('unhandledRejection', onUnhandledRejection);
    process.off('SIGHUP', onSighup);
    process.off('exit', onExit);
  };
  async function finalizeShutdown(respawn?: { execPath?: string; entry: string; args: string[] }) {
    cleanupProcessHooks();
    clearInterval(ownerWatch);
    clearTimeout(configReloadTimer);
    configWatcher?.close();
    delegatePool.closeAll();
    await new Promise<void>((resolve) => {
      try {
        server.close(() => resolve());
      } catch {
        resolve();
      }
    });
    await clearStaleSocket(scope).catch(() => {});
    await waitForProcessGroups();
    if (respawn) {
      const dir = path.dirname(getConfigPath());
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const log = path.join(dir, scope === 'companion' ? 'bridge-companion.log' : 'bridge.log');
      const fd = fs.openSync(log, 'a', 0o600);
      try {
        const nextChild = spawn(respawn.execPath || process.execPath, daemonSpawnArgs(respawn.entry, respawn.args), {
          detached: true,
          stdio: ['ignore', fd, fd],
        });
        nextChild.unref();
      } finally {
        fs.closeSync(fd);
      }
    }
    process.exit(0);
  }
  async function shutdown() {
    if (closing) return;
    closing = true;
    await bridge?.stopAndReportInterrupted().catch(() => bridge?.stop());
    await finalizeShutdown();
  }
  async function gracefulShutdown(opts: { timeoutMs?: number; respawn?: { execPath?: string; entry: string; args: string[] } }) {
    if (closing) return;
    closing = true;
    draining = true;
    try {
      await bridge?.drain(opts.timeoutMs ?? 300_000);
    } catch {
      /* proceed to stop remaining */
    }
    await bridge?.stopAndReportInterrupted('本地 bub 排空超时已重启，本次回复已中断').catch(() => bridge?.stop());
    await finalizeShutdown(opts.respawn);
  }
  const socket = socketPath(scope);
  await clearStaleSocket(scope);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socket, resolve);
  });
  server.on('error', (err) => {
    logDaemonEvent('bridge.ipc_error', {
      error: err instanceof Error ? err.message : String(err),
    });
  });
  process.on('uncaughtException', onUncaughtException);
  process.on('unhandledRejection', onUnhandledRejection);
  process.on('SIGHUP', onSighup);
  process.on('exit', onExit);
  process.once('SIGTERM', () => {
    logDaemonEvent('bridge.signal', { signal: 'SIGTERM' });
    void shutdown();
  });
  process.once('SIGINT', () => {
    logDaemonEvent('bridge.signal', { signal: 'SIGINT' });
    void shutdown();
  });
  try {
    if (scope === 'companion') {
      const isOwnerRunning = async () => (await daemonRequest())?.pid === legacyOwnerPid;
      if (!legacyOwnerPid || !await isOwnerRunning()) throw new Error('The previous bridge is no longer running.');
      // The replacement daemon takes over registrations on the next full start.
      ownerWatch = setInterval(() => {
        void isOwnerRunning().then(running => { if (!running) shutdown(); }).catch(() => {});
      }, 2_000);
      ownerWatch.unref();
    } else {
      await stopDaemonAndWait('companion');
    }
    bridge = await startRuntime({
      ...options,
      postSocketPath: socket,
      onReady: info => {
        info.agentIds.forEach(id => online.add(id));
        disconnectedSince = null;
      },
      onDisconnect: ids => {
        ids.forEach(id => online.delete(id));
        if (online.size === 0 && disconnectedSince === null) {
          disconnectedSince = Date.now();
        }
      },
    }, mode, concurrency, selectedAgents);

    // Keep the event loop ref'd while reconnecting and force a fresh reconnect
    // if all agents remain offline for 60s (e.g. after a server restart / 502).
    const RECONNECT_WATCHDOG_MS = 60_000;
    keepaliveTimer = setInterval(() => {
      if (closing || draining || !bridge) return;
      const expectedAgents = bridge.directIds.length + bridge.piIds.length;
      if (expectedAgents === 0) return;
      if (online.size > 0) {
        disconnectedSince = null;
        return;
      }
      const now = Date.now();
      disconnectedSince ??= now;
      const offlineMs = now - disconnectedSince;
      if (offlineMs >= RECONNECT_WATCHDOG_MS && now - lastWatchdogReconnectAt >= RECONNECT_WATCHDOG_MS) {
        lastWatchdogReconnectAt = now;
        logDaemonEvent('bridge.reconnect_watchdog', { offlineMs, expectedAgents });
        bridge.reconnectAll();
      }
    }, 30_000);

    // Hot-reload Direct agent config changes (model, reasoningEffort, name, etc.) for subsequent turns.
    const configPath = path.resolve(getConfigPath());
    const configDir = path.dirname(configPath);
    const configBase = path.basename(configPath);
    if (fs.existsSync(configDir)) {
      const scheduleConfigReload = () => {
        if (closing || !bridge) return;
        clearTimeout(configReloadTimer);
        configReloadTimer = setTimeout(() => {
          if (closing || !bridge) return;
          try {
            const hosted = new Set(bridge.directExternalIds);
            const configured = (loadCliConfig().localAgents ?? [])
              .map(agent => agent.externalId)
              .filter(id => hosted.has(id));
            if (!configured.length) return;
            void bridge.activateAgents(configured).catch((err) => {
              if (!closing) {
                console.error(JSON.stringify({
                  ts: new Date().toISOString(),
                  event: 'bridge.config_reload_failed',
                  error: err instanceof Error ? err.message : String(err),
                }));
              }
            });
          } catch (err) {
            if (!closing) {
              console.error(JSON.stringify({
                ts: new Date().toISOString(),
                event: 'bridge.config_reload_failed',
                error: err instanceof Error ? err.message : String(err),
              }));
            }
          }
        }, 250);
        configReloadTimer.unref();
      };
      try {
        configWatcher = fs.watch(configDir, (_eventType, filename) => {
          if (!filename || String(filename) === configBase) scheduleConfigReload();
        });
        configWatcher.on('error', () => {});
        configWatcher.unref();
      } catch {
        // Ignore watch errors on unsupported filesystems; explicit `bub reload` still works.
      }
    }
  } catch (err) {
    cleanupProcessHooks();
    clearInterval(ownerWatch);
    clearTimeout(configReloadTimer);
    configWatcher?.close();
    server.close();
    throw err;
  }
}

export async function stopDaemonAndWait(scope: DaemonScope) {
  const stopped = await daemonRequest(true, scope);
  if (!stopped) return null;
  const deadline = Date.now() + 10_000;
  while ((await daemonRequest(false, scope))?.pid === stopped.pid) {
    if (Date.now() >= deadline) throw new Error('The local bridge did not stop in time.');
    await delay(50);
  }
  return stopped;
}

export async function startDaemon(prepareArgs: () => Promise<string[]>, scope: DaemonScope = 'main', quiet = false) {
  let status = await daemonRequest(false, scope);
  if (status) {
    const deadline = Date.now() + 10_000;
    while (status?.state === 'connecting' && Date.now() < deadline) {
      await delay(150);
      status = await daemonRequest(false, scope);
    }
    if (status?.state === 'online') {
      if (!quiet) console.log(`Bridge already running (${status.state}, PID ${status.pid}).`);
      return;
    }
    if (status) {
      await stopDaemonAndWait(scope);
    }
  }
  const args = await prepareArgs();
  const dir = path.dirname(getConfigPath());
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const log = path.join(dir, scope === 'companion' ? 'bridge-companion.log' : 'bridge.log');
  const fd = fs.openSync(log, 'a', 0o600);
  const child = (() => {
    try {
      return spawn(process.execPath, daemonSpawnArgs(undefined, args), {
        detached: true, stdio: ['ignore', fd, fd, 'ipc'],
      });
    } finally { fs.closeSync(fd); }
  })();
  let failure: string | undefined;
  child.on('error', err => { failure = err.message; });
  child.on('message', msg => { if (typeof msg === 'string') failure = msg; });
  try {
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      status = await daemonRequest(false, scope);
      if (status?.state === 'online') {
        if (!quiet) console.log(`Bridge online: ${status.online} bot(s), PID ${status.pid}.`);
        return;
      }
      if (!status && (failure || child.exitCode !== null || child.signalCode)) {
        throw new Error(failure || `Bridge exited. See ${log}`);
      }
      await delay(150);
    }
    child.kill();
    throw new Error(`Timed out waiting for gateway registration. See ${log}`);
  } finally {
    if (child.connected) child.disconnect();
    child.unref();
  }
}
