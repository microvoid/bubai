import type { TurnUsageSnapshot } from '@bubai/chat-client';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { symlinkSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCodexAppSession, type CodexAppPersistentSession } from './adapters/codex-app.js';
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

export interface DirectSessionPoolOptions {
  idleTimeoutMs?: number;
  maxSessions?: number;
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

  constructor(options: DirectSessionPoolOptions = {}) {
    const envIdle = Number(process.env.BUBAI_DIRECT_SESSION_IDLE_MS);
    this.idleTimeoutMs =
      options.idleTimeoutMs ??
      (Number.isFinite(envIdle) && envIdle > 0 ? envIdle : DEFAULT_IDLE_TIMEOUT_MS);
    this.maxSessions = options.maxSessions ?? DEFAULT_MAX_SESSIONS;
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
   * Send a mid-turn steer message to an active `codex-app` pooled session.
   * Returns `true` if accepted by the live server, `false` otherwise.
   */
  async steer(key: string, text: string): Promise<boolean> {
    const entry = this.entries.get(key);
    if (!entry || !entry.inFlight || entry.cliId !== 'codex-app') return false;
    return await (entry.session as CodexAppPersistentSession).steer(text);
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
      // Stable symlink so long-lived child processes always write to the current turn's output dir.
      outputLink = join(tmpdir(), `bubai-out-${randomUUID()}`);
      symlinkSync(files.output, outputLink);
      env.BUBAI_OUTPUT_DIR = outputLink;
      env.BUBAI_INPUT_FILES = JSON.stringify(files.inputs);
    }
    if (options.turnEnv) {
      Object.assign(env, options.turnEnv);
    }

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
          try {
            unlinkSync(entry.outputLink);
          } catch {
            // ignore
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
      }
    }

    if (!entry) {
      if (this.entries.size >= this.maxSessions) {
        this.evictOldestIdle();
      }
      entry = this.spawnEntry(key, agent, files, options);
      this.entries.set(key, entry);
    } else if (files && entry.outputLink) {
      // Repoint the stable output symlink to this turn's fresh output directory.
      try {
        unlinkSync(entry.outputLink);
      } catch {
        // ignore
      }
      symlinkSync(files.output, entry.outputLink);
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
