import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { rmdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { antigravityAcpArgs, createAntigravityAcpSession } from './adapters/antigravity-acp.js';
import { claudeStreamArgs, createClaudeStreamSession } from './adapters/claude-stream.js';
import { createCodexAppSession } from './adapters/codex-app.js';
import { codexSpawnOptions } from './adapters/codex.js';
import { createDshSession } from './adapters/dsh.js';
import { createMinimaxSession } from './adapters/minimax.js';
import { createPiRpcSession, piRpcArgs } from './adapters/pi-rpc.js';
import { cliExecutable, createCliAdapter } from './adapters/registry.js';
import type { CliFiles } from './attachments.js';
import { validateDirectRuntime } from './options.js';
import {
  getCliPersistentCapabilities,
  isPersistentSessionUnsupportedError,
  type PersistentRuntimeSession,
  type PersistentSessionSteerResult,
  type PersistentSessionTurnResult,
} from './session-contract.js';
import type {
  CliAgent,
  CliDiagnosticEvent,
  CliExecutionOptions,
  CliId,
  CliProgress,
} from './types.js';

const DEFAULT_IDLE_TIMEOUT_MS = 15 * 60_000;
const DEFAULT_MAX_SESSIONS = 20;
const STDERR_TAIL_BYTES = 16_000;

const OUTPUT_LINK_FALLBACK_CODES = new Set([
  'EPERM',
  'EACCES',
  'ENOTSUP',
  'EOPNOTSUPP',
  'EXDEV',
  'EROFS',
  'EINVAL',
  'ENOSYS',
  'EBUSY',
  'EEXIST',
]);

class OutputLinkUnavailableError extends Error {
  readonly code?: string;
  constructor(cause: unknown) {
    const message = cause instanceof Error ? cause.message : String(cause);
    super(message, { cause });
    this.name = 'OutputLinkUnavailableError';
    this.code = (cause as NodeJS.ErrnoException | undefined)?.code;
  }
}

function isOutputLinkFallbackError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === 'string' && OUTPUT_LINK_FALLBACK_CODES.has(code);
}

export function isPoolableCliId(cliId: CliId): boolean {
  return getCliPersistentCapabilities(cliId).poolable;
}

export function isPersistentSessionsEnabled(): boolean {
  return process.env.BUBAI_DIRECT_PERSISTENT_SESSIONS !== '0';
}

interface PooledEntry {
  key: string;
  cliId: CliId;
  executable: string;
  child: ChildProcess;
  session: PersistentRuntimeSession;
  stderr: string;
  outputLink?: string;
  turnContextFile?: string;
  initialPostToken?: string;
  ipcSocket?: string;
  inFlight: boolean;
  retireAfterTurn?: boolean;
  lastUsedAt: number;
  idleTimer?: ReturnType<typeof setTimeout>;
  onActivity?: () => void;
  dispose: () => void;
}

export interface DirectSessionPoolFsOps {
  platform?: NodeJS.Platform;
  symlinkSync?: typeof symlinkSync;
  unlinkSync?: typeof unlinkSync;
  rmdirSync?: typeof rmdirSync;
}

export interface DirectSessionPoolOptions {
  idleTimeoutMs?: number;
  maxSessions?: number;
  fsOps?: DirectSessionPoolFsOps;
}

interface ResolvedSessionPoolFsOps {
  platform: NodeJS.Platform;
  symlinkSync: typeof symlinkSync;
  unlinkSync: typeof unlinkSync;
  rmdirSync: typeof rmdirSync;
}

/**
 * Session-scoped persistent process pool for stateful JSON-RPC CLI adapters
 * (`codex-app`, `minimax`, `dsh`).
 * Keeps initialized stdio servers (and their MCP/Chrome handles) warm across turns,
 * with automatic idle TTL reclamation, health eviction, and `turn/steer` support.
 */
export class DirectSessionPool {
  private readonly entries = new Map<string, PooledEntry>();
  private readonly retiring = new Set<PooledEntry>();
  private readonly unsupportedExecutables = new Set<string>();
  private readonly idleTimeoutMs: number;
  private readonly maxSessions: number;
  private readonly fsOps: ResolvedSessionPoolFsOps;

  constructor(options: DirectSessionPoolOptions = {}) {
    const envIdle = Number(process.env.BUBAI_DIRECT_SESSION_IDLE_MS);
    this.idleTimeoutMs =
      options.idleTimeoutMs ??
      (Number.isFinite(envIdle) && envIdle > 0 ? envIdle : DEFAULT_IDLE_TIMEOUT_MS);
    this.maxSessions = options.maxSessions ?? DEFAULT_MAX_SESSIONS;
    this.fsOps = {
      platform: options.fsOps?.platform ?? process.platform,
      symlinkSync: options.fsOps?.symlinkSync ?? symlinkSync,
      unlinkSync: options.fsOps?.unlinkSync ?? unlinkSync,
      rmdirSync: options.fsOps?.rmdirSync ?? rmdirSync,
    };
  }

  private createOutputLink(targetDir: string, linkPath: string): void {
    try {
      if (this.fsOps.platform === 'win32') {
        // NTFS directory junctions require neither Administrator privileges nor Developer Mode
        // on Windows, unlike CreateSymbolicLinkW ('dir'/'file'), which throws EPERM for standard users.
        this.fsOps.symlinkSync(resolve(targetDir), linkPath, 'junction');
      } else {
        this.fsOps.symlinkSync(targetDir, linkPath);
      }
    } catch (err) {
      if (isOutputLinkFallbackError(err)) {
        throw new OutputLinkUnavailableError(err);
      }
      throw err;
    }
  }

  private removeOutputLink(linkPath: string, ignoreErrors: boolean): void {
    const handleRemovalError = (err: unknown): void => {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT') return;
      if (ignoreErrors) return;
      if (isOutputLinkFallbackError(err)) {
        throw new OutputLinkUnavailableError(err);
      }
      throw err;
    };

    if (this.fsOps.platform === 'win32') {
      // On Windows, NTFS directory junctions and directory symlinks carry FILE_ATTRIBUTE_DIRECTORY,
      // so unlinkSync throws EPERM while rmdirSync removes only the reparse point without touching
      // the target directory's contents.
      try {
        this.fsOps.rmdirSync(linkPath);
        return;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        if (code === 'ENOENT') return;
        if (code === 'ENOTDIR' || code === 'EINVAL') {
          try {
            this.fsOps.unlinkSync(linkPath);
            return;
          } catch (unlinkErr) {
            handleRemovalError(unlinkErr);
            return;
          }
        }
        handleRemovalError(err);
        return;
      }
    }

    try {
      this.fsOps.unlinkSync(linkPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT') return;
      if (code === 'EISDIR' || code === 'EPERM') {
        try {
          this.fsOps.rmdirSync(linkPath);
          return;
        } catch (rmdirErr) {
          handleRemovalError(rmdirErr);
          return;
        }
      }
      handleRemovalError(err);
    }
  }

  get size(): number {
    return this.entries.size;
  }

  has(key: string): boolean {
    const entry = this.entries.get(key);
    return Boolean(entry && !entry.session.isClosed && entry.child.exitCode === null);
  }

  isInFlight(key: string): boolean {
    const entry = this.entries.get(key);
    return Boolean(entry?.inFlight);
  }

  evict(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    this.retiring.delete(entry);
    entry.dispose();
  }

  evictMatching(
    predicate: (key: string) => boolean,
    opts: { deferInFlight?: boolean } = {},
  ): void {
    for (const [key, entry] of [...this.entries.entries()]) {
      if (!predicate(key)) continue;
      if (opts.deferInFlight && entry.inFlight) {
        this.entries.delete(key);
        entry.retireAfterTurn = true;
        this.retiring.add(entry);
      } else {
        this.evict(key);
      }
    }
  }

  closeAll(): void {
    for (const key of [...this.entries.keys()]) {
      this.evict(key);
    }
    for (const entry of [...this.retiring]) {
      this.retiring.delete(entry);
      entry.dispose();
    }
  }

  private unsupportedKey(cliId: CliId, executable: string): string {
    return `${cliId}::${executable}`;
  }

  isExecutableUnsupported(cliId: CliId, executable?: string): boolean {
    const resolved = executable ?? cliExecutable(cliId);
    return this.unsupportedExecutables.has(this.unsupportedKey(cliId, resolved));
  }

  supportsLiveSteerFor(cliId: CliId, executable?: string): boolean {
    if (!isPersistentSessionsEnabled()) return false;
    if (!getCliPersistentCapabilities(cliId).liveSteer) return false;
    return !this.isExecutableUnsupported(cliId, executable);
  }

  /**
   * Send a mid-turn steer message to any live-steer-capable persistent session
   * (`antigravity` ACP, `codex-app`, `pi` RPC) with atomic active-state verification.
   */
  async steerDetailed(key: string, text: string): Promise<PersistentSessionSteerResult> {
    const entry = this.entries.get(key);
    if (!entry) {
      return { accepted: false, reason: 'closed' };
    }
    if (!entry.session.capabilities.liveSteer || typeof entry.session.steerDetailed !== 'function') {
      return { accepted: false, reason: 'unsupported' };
    }
    if (
      !entry.inFlight ||
      entry.retireAfterTurn ||
      entry.session.isClosed ||
      entry.child.exitCode !== null
    ) {
      return { accepted: false, reason: 'window_closed' };
    }
    return await entry.session.steerDetailed(text);
  }

  /**
   * Send a mid-turn steer message to an active pooled session.
   * Returns `true` if accepted by the live server, `false` otherwise.
   */
  async steer(key: string, text: string): Promise<boolean> {
    return (await this.steerDetailed(key, text)).accepted;
  }

  /**
   * Gracefully cancel an in-flight turn on a pooled session while keeping the warm process alive.
   */
  async cancel(key: string, reason?: string): Promise<boolean> {
    const entry = this.entries.get(key);
    if (
      !entry ||
      !entry.inFlight ||
      entry.session.isClosed ||
      entry.child.exitCode !== null ||
      !entry.session.capabilities.cancel ||
      typeof entry.session.cancel !== 'function'
    ) {
      return false;
    }
    try {
      return await entry.session.cancel(reason);
    } catch {
      return false;
    }
  }

  private writeTurnContextFile(
    filePath: string,
    turnEnv?: Record<string, string>,
    binding?: { initialPostToken?: string; ipcSocket?: string },
  ): void {
    try {
      const ipcSocket = binding?.ipcSocket || turnEnv?.BUBAI_IPC_SOCKET;
      const payload = {
        ...(turnEnv?.BUBAI_POST_TOKEN ? { postToken: turnEnv.BUBAI_POST_TOKEN } : {}),
        ...(binding?.initialPostToken ? { initialPostToken: binding.initialPostToken } : {}),
        ...(ipcSocket ? { ipcSocket } : {}),
        ...(turnEnv?.BUBAI_TURN_ID ? { turnId: turnEnv.BUBAI_TURN_ID } : {}),
        ...(turnEnv?.BUBAI_ACTIVE_WORKDIR ? { activeWorkdir: turnEnv.BUBAI_ACTIVE_WORKDIR } : {}),
        updatedAt: Date.now(),
      };
      writeFileSync(filePath, JSON.stringify(payload), { mode: 0o600 });
    } catch {
      // Best-effort: fallback to static process.env values if tmpdir write fails.
    }
  }

  private evictOldestIdle(): void {
    let oldest: PooledEntry | undefined;
    for (const entry of this.entries.values()) {
      if (entry.inFlight) continue;
      if (!oldest || entry.lastUsedAt < oldest.lastUsedAt) oldest = entry;
    }
    if (oldest) this.evict(oldest.key);
  }

  private scheduleIdleEviction(entry: PooledEntry): void {
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    entry.idleTimer = setTimeout(() => {
      if (!entry.inFlight && this.entries.get(entry.key) === entry) {
        this.evict(entry.key);
      }
    }, this.idleTimeoutMs);
    entry.idleTimer.unref?.();
  }

  private spawnEntry(
    key: string,
    agent: CliAgent,
    files: CliFiles | undefined,
    options: CliExecutionOptions,
  ): PooledEntry {
    validateDirectRuntime(agent.cliId, agent.runtime);
    const adapter = createCliAdapter(agent.cliId);
    const args =
      agent.cliId === 'antigravity'
        ? antigravityAcpArgs(agent.permissionMode, agent.runtime)
        : agent.cliId === 'pi'
          ? piRpcArgs(agent.permissionMode, agent.runtime)
          : agent.cliId === 'claude'
            ? claudeStreamArgs(agent.permissionMode, agent.runtime)
            : adapter.args(agent.permissionMode, undefined, undefined, agent.runtime);
    const workerCommand = options.workerCommand ?? [
      fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? './worker-entry.ts' : './worker-entry.js', import.meta.url)),
    ];
    const env = { ...process.env };
    for (const secret of [
      'BUBAI_TOKEN',
      'BUBAI_BOT_TOKEN',
      'BOTMUX_TOKEN',
      'BUBAI_LLM_API_KEY',
      'BUBAI_POST_TOKEN',
      'BUBAI_IPC_SOCKET',
      'BUBAI_TURN_CONTEXT_FILE',
    ]) delete env[secret];
    let outputLink: string | undefined;
    let turnContextFile: string | undefined;
    let initialPostToken: string | undefined;
    let ipcSocket: string | undefined;
    if (files) {
      // Stable output link (NTFS directory junction on Windows, symlink on POSIX) so
      // long-lived child processes always write to the current turn's output dir.
      outputLink = join(tmpdir(), `bubai-out-${randomUUID()}`);
      this.createOutputLink(files.output, outputLink);
      env.BUBAI_OUTPUT_DIR = outputLink;
      env.BUBAI_INPUT_FILES = JSON.stringify(files.inputs);
    } else {
      delete env.BUBAI_OUTPUT_DIR;
      delete env.BUBAI_INPUT_FILES;
    }
    if (options.turnEnv) {
      Object.assign(env, options.turnEnv);
      initialPostToken = options.turnEnv.BUBAI_POST_TOKEN?.trim() || undefined;
      ipcSocket = options.turnEnv.BUBAI_IPC_SOCKET?.trim() || undefined;
      if (options.turnEnv.BUBAI_POST_TOKEN || options.turnEnv.BUBAI_TURN_ID) {
        turnContextFile = join(tmpdir(), `bubai-turn-ctx-${randomUUID()}.json`);
        this.writeTurnContextFile(turnContextFile, options.turnEnv, { initialPostToken, ipcSocket });
        env.BUBAI_TURN_CONTEXT_FILE = turnContextFile;
      }
    }

    try {
      const executable = agent.executable ?? cliExecutable(agent.cliId);
      const cliEnv = agent.runtime?.env;
      const withEnv = Boolean(cliEnv && Object.keys(cliEnv).length > 0);
      const spawnOptions =
        agent.cliId === 'codex-app'
          ? codexSpawnOptions(agent.workingDir, env)
          : { cwd: agent.workingDir, env };

      const child = spawn(
        process.execPath,
        [...workerCommand, ...(withEnv ? ['--with-env'] : []), agent.cliId, executable, ...args],
        {
          ...spawnOptions,
          stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
        },
      );
      if (withEnv) {
        child.send({ runtimeEnv: cliEnv }, (error) => {
          if (error && child.connected) child.disconnect();
        });
      }
      child.stdin!.on('error', () => {});

      const effectiveAgent: CliAgent = { ...agent, workingDir: spawnOptions.cwd };
      const session: PersistentRuntimeSession =
        agent.cliId === 'codex-app'
          ? createCodexAppSession(effectiveAgent, child.stdin!, child.stdout!)
          : agent.cliId === 'antigravity'
            ? createAntigravityAcpSession(effectiveAgent, child.stdin!, child.stdout!)
            : agent.cliId === 'pi'
              ? createPiRpcSession(effectiveAgent, child.stdin!, child.stdout!)
              : agent.cliId === 'claude'
                ? createClaudeStreamSession(effectiveAgent, child.stdin!, child.stdout!)
                : agent.cliId === 'minimax'
                  ? createMinimaxSession(effectiveAgent, child.stdin!, child.stdout!)
                  : createDshSession(effectiveAgent, child.stdin!, child.stdout!);

      let disposed = false;
      const entry: PooledEntry = {
        key,
        cliId: agent.cliId,
        executable,
        child,
        session,
        stderr: '',
        outputLink,
        turnContextFile,
        initialPostToken,
        ipcSocket,
        inFlight: false,
        lastUsedAt: Date.now(),
        dispose: () => {
          if (disposed) return;
          disposed = true;
          if (entry.idleTimer) clearTimeout(entry.idleTimer);
          session.close();
          if (child.connected) {
            try {
              child.disconnect();
            } catch {
              // ignore
            }
          }
          if (entry.outputLink) {
            this.removeOutputLink(entry.outputLink, true);
          }
          if (entry.turnContextFile) {
            try {
              unlinkSync(entry.turnContextFile);
            } catch {
              // ignore cleanup errors
            }
          }
        },
      };

      child.stderr!.setEncoding('utf8').on('data', (chunk) => {
        entry.stderr = (entry.stderr + chunk).slice(-STDERR_TAIL_BYTES);
        entry.onActivity?.();
      });
      child.once('exit', () => {
        if (this.entries.get(key) === entry) {
          this.entries.delete(key);
        }
        this.retiring.delete(entry);
        entry.dispose();
      });

      return entry;
    } catch (err) {
      if (outputLink) {
        this.removeOutputLink(outputLink, true);
      }
      if (turnContextFile) {
        try {
          unlinkSync(turnContextFile);
        } catch {
          // ignore
        }
      }
      throw err;
    }
  }

  /**
   * Run a turn using a pooled persistent process if available and idle.
   * Returns `undefined` when the key is currently busy (e.g. parallel turn mode),
   * signaling the caller to fall back to a one-shot process.
   */
  async runTurn(params: {
    key: string;
    agent: CliAgent;
    prompt: string;
    session?: string;
    signal: AbortSignal;
    progress: CliProgress;
    files?: CliFiles;
    options: CliExecutionOptions;
  }): Promise<PersistentSessionTurnResult | undefined> {
    const { key, agent, prompt, session, signal, progress, files, options } = params;
    signal.throwIfAborted();

    const executable = agent.executable ?? cliExecutable(agent.cliId);
    if (this.isExecutableUnsupported(agent.cliId, executable)) {
      return undefined;
    }

    let entry = this.entries.get(key);
    if (entry) {
      if (entry.inFlight) return undefined;
      if (entry.session.isClosed || entry.child.exitCode !== null) {
        this.evict(key);
        entry = undefined;
      } else if (files && !entry.outputLink) {
        // Previous pooled turn had no output link; respawn so this turn gets a valid BUBAI_OUTPUT_DIR.
        this.evict(key);
        entry = undefined;
      } else if (options.turnEnv?.BUBAI_POST_TOKEN && !entry.turnContextFile) {
        this.evict(key);
        entry = undefined;
      }
    }

    if (!entry) {
      if (this.entries.size >= this.maxSessions) {
        this.evictOldestIdle();
      }
      try {
        entry = this.spawnEntry(key, agent, files, options);
      } catch (err) {
        if (err instanceof OutputLinkUnavailableError) {
          options.onDiagnostic?.({
            code: 'session_pool.output_link_fallback',
            level: 'warn',
            message: `Could not create persistent session output link (${err.code ?? 'error'}: ${err.message}); falling back to direct per-turn execution without symlink`,
            timestamp: Date.now(),
          });
          return undefined;
        }
        throw err;
      }
      this.entries.set(key, entry);
    } else {
      if (files && entry.outputLink) {
        // Repoint the stable output link to this turn's fresh output directory.
        try {
          this.removeOutputLink(entry.outputLink, false);
          this.createOutputLink(files.output, entry.outputLink);
        } catch (err) {
          this.evict(key);
          if (err instanceof OutputLinkUnavailableError || isOutputLinkFallbackError(err)) {
            const code = (err as { code?: string }).code;
            const detail = err instanceof Error ? err.message : String(err);
            options.onDiagnostic?.({
              code: 'session_pool.output_link_fallback',
              level: 'warn',
              message: `Could not repoint persistent session output link (${code ?? 'error'}: ${detail}); evicting pooled process and falling back to direct per-turn execution`,
              timestamp: Date.now(),
            });
            return undefined;
          }
          throw err;
        }
      }
      if (entry.turnContextFile && options.turnEnv) {
        this.writeTurnContextFile(entry.turnContextFile, options.turnEnv, {
          initialPostToken: entry.initialPostToken,
          ipcSocket: entry.ipcSocket,
        });
      }
    }

    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }
    entry.inFlight = true;
    entry.lastUsedAt = Date.now();
    entry.onActivity = options.onActivity;

    const diagnostics: CliDiagnosticEvent[] = [];
    const onDiagnostic = (event: CliDiagnosticEvent) => {
      diagnostics.push(event);
      options.onDiagnostic?.(event);
    };

    try {
      const result = await entry.session.runTurn({
        prompt,
        session,
        runtime: agent.runtime,
        signal,
        progress,
        onDiagnostic,
        interaction: options.interaction,
        onActivity: options.onActivity,
      });
      entry.inFlight = false;
      entry.onActivity = undefined;
      entry.lastUsedAt = Date.now();
      if (entry.retireAfterTurn || entry.session.isClosed || entry.child.exitCode !== null) {
        if (this.entries.get(key) === entry) {
          this.entries.delete(key);
        }
        this.retiring.delete(entry);
        entry.dispose();
      } else {
        this.scheduleIdleEviction(entry);
      }
      return result;
    } catch (err) {
      const stderrTail = entry.stderr.trim();
      const exited = entry.child.exitCode !== null;
      if (this.entries.get(key) === entry) {
        this.entries.delete(key);
      }
      this.retiring.delete(entry);
      entry.dispose();
      if (isPersistentSessionUnsupportedError(err) && !signal.aborted) {
        this.unsupportedExecutables.add(this.unsupportedKey(agent.cliId, executable));
        options.onActivity?.();
        options.onDiagnostic?.({
          code: 'session_pool.persistent_unsupported_fallback',
          level: 'warn',
          message: `${agent.cliId} executable does not support persistent stdio mode (${err.message}); falling back to one-shot CLI execution`,
          timestamp: Date.now(),
        });
        return undefined;
      }
      signal.throwIfAborted();
      if (exited && stderrTail) {
        throw new Error(stderrTail, { cause: err });
      }
      const lastWarn = [...diagnostics].reverse().find((d) => d.level !== 'info');
      if (lastWarn && err instanceof Error && !err.message.includes(lastWarn.message)) {
        throw new Error(`${err.message} (${lastWarn.message})`, { cause: err });
      }
      throw err;
    }
  }
}
