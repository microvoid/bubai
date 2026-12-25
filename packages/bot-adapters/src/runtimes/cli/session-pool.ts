import type { TurnUsageSnapshot } from '@bubai/chat-client';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { rmdirSync, symlinkSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createCodexAppSession,
  type CodexAppPersistentSession,
  type CodexAppSteerResult,
} from './adapters/codex-app.js';
import { codexSpawnOptions } from './adapters/codex.js';
import { createDshSession, type DshPersistentSession } from './adapters/dsh.js';
import { createMinimaxSession, type MinimaxPersistentSession } from './adapters/minimax.js';
import { cliExecutable, createCliAdapter } from './adapters/registry.js';
import type { CliFiles } from './attachments.js';
import { validateDirectRuntime } from './options.js';
import type {
  CliAgent,
  CliDiagnosticEvent,
  CliExecutionOptions,
  CliId,
  CliProgress,
} from './types.js';

type PooledSession = CodexAppPersistentSession | MinimaxPersistentSession | DshPersistentSession;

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
  return cliId === 'codex-app' || cliId === 'minimax' || cliId === 'dsh';
}

export function isPersistentSessionsEnabled(): boolean {
  return process.env.BUBAI_DIRECT_PERSISTENT_SESSIONS !== '0';
}

interface PooledEntry {
  key: string;
  cliId: CliId;
  child: ChildProcess;
  session: PooledSession;
  stderr: string;
  outputLink?: string;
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

  /**
   * Send a mid-turn steer message to an active `codex-app` pooled session with
   * atomic active-state verification (rejects retiring/closed/idle entries).
   */
  async steerDetailed(key: string, text: string): Promise<CodexAppSteerResult> {
    const entry = this.entries.get(key);
    if (!entry || entry.cliId !== 'codex-app') {
      return { accepted: false, reason: 'closed' };
    }
    if (
      !entry.inFlight ||
      entry.retireAfterTurn ||
      entry.session.isClosed ||
      entry.child.exitCode !== null
    ) {
      return { accepted: false, reason: 'window_closed' };
    }
    return await (entry.session as CodexAppPersistentSession).steerDetailed(text);
  }

  /**
   * Send a mid-turn steer message to an active `codex-app` pooled session.
   * Returns `true` if accepted by the live server, `false` otherwise.
   */
  async steer(key: string, text: string): Promise<boolean> {
    return (await this.steerDetailed(key, text)).accepted;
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
    const args = adapter.args(agent.permissionMode, undefined, undefined, agent.runtime);
    const workerCommand = options.workerCommand ?? [
      fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? './worker-entry.ts' : './worker-entry.js', import.meta.url)),
    ];
    const env = { ...process.env };
    for (const secret of ['BUBAI_TOKEN', 'BUBAI_BOT_TOKEN', 'BOTMUX_TOKEN', 'BUBAI_LLM_API_KEY']) delete env[secret];
    let outputLink: string | undefined;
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
      const session: PooledSession =
        agent.cliId === 'codex-app'
          ? createCodexAppSession(effectiveAgent, child.stdin!, child.stdout!)
          : agent.cliId === 'minimax'
            ? createMinimaxSession(effectiveAgent, child.stdin!, child.stdout!)
            : createDshSession(effectiveAgent, child.stdin!, child.stdout!);

      let disposed = false;
      const entry: PooledEntry = {
        key,
        cliId: agent.cliId,
        child,
        session,
        stderr: '',
        outputLink,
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
  }): Promise<{ content: string; sessionId?: string; usage?: TurnUsageSnapshot } | undefined> {
    const { key, agent, prompt, session, signal, progress, files, options } = params;
    signal.throwIfAborted();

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
    } else if (files && entry.outputLink) {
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
      const result =
        entry.cliId === 'codex-app'
          ? await (entry.session as CodexAppPersistentSession).runTurn({
              prompt,
              session,
              runtime: agent.runtime,
              signal,
              progress,
              onDiagnostic,
              interaction: options.interaction,
              onActivity: options.onActivity,
            })
          : await entry.session.runTurn({
              prompt,
              session,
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
