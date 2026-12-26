import type { TurnUsageSnapshot } from '@bubai/chat-client';
import type { DirectRuntimeOptions } from './options.js';
import type {
  CliDiagnosticEvent,
  CliId,
  CliInteractionBridge,
  CliProgress,
} from './types.js';

/**
 * Unified PiBot-aligned capability descriptor for a persistent runtime session.
 * Mirrors `@mariozechner/pi-agent-core`'s `Agent` contract (`prompt` / `steer` / `abort`).
 */
export interface PersistentSessionCapabilities {
  /** Native mid-turn message steering into an in-flight turn without cancelling tools. */
  readonly liveSteer: boolean;
  /** Native graceful turn cancellation while keeping the persistent session warm. */
  readonly cancel: boolean;
}

export interface PersistentSessionSteerResult {
  accepted: boolean;
  reason?: 'closed' | 'window_closed' | 'unsupported' | 'rpc_error';
  error?: string;
}

export interface PersistentSessionTurnInput {
  prompt: string;
  session?: string;
  runtime?: DirectRuntimeOptions;
  signal: AbortSignal;
  progress: CliProgress;
  onDiagnostic?: (event: CliDiagnosticEvent) => void;
  interaction?: CliInteractionBridge;
  onActivity?: () => void;
}

export interface PersistentSessionTurnResult {
  content: string;
  sessionId?: string;
  usage?: TurnUsageSnapshot;
  cancelled?: boolean;
}

/**
 * Thrown during persistent-session bootstrap (before any user prompt runs) when
 * the target CLI executable does not support the persistent stdio protocol
 * (e.g. an older binary or a one-shot test wrapper). `DirectSessionPool` catches
 * this error, caches the fallback decision per `(cliId, executable)`, and
 * transparently falls back to one-shot CLI execution.
 */
export class PersistentSessionUnsupportedError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'PersistentSessionUnsupportedError';
  }
}

export function isPersistentSessionUnsupportedError(
  err: unknown,
): err is PersistentSessionUnsupportedError {
  return err instanceof PersistentSessionUnsupportedError || (err instanceof Error && err.name === 'PersistentSessionUnsupportedError');
}

/**
 * Uniform persistent session handle implemented by all stateful CLI runtimes
 * (`antigravity` ACP, `codex-app`, `pi` RPC, `claude` stream-json, `minimax`, `dsh`).
 */
export interface PersistentRuntimeSession {
  readonly capabilities: PersistentSessionCapabilities;
  readonly isClosed: boolean;
  runTurn(input: PersistentSessionTurnInput): Promise<PersistentSessionTurnResult>;
  steerDetailed?(text: string): Promise<PersistentSessionSteerResult>;
  steer?(text: string): Promise<boolean>;
  cancel?(reason?: string): Promise<boolean>;
  close(): void;
}

export function isAntigravityAcpEnabled(): boolean {
  return process.env.BUBAI_ANTIGRAVITY_ACP !== '0';
}

export function isPiRpcEnabled(): boolean {
  return process.env.BUBAI_PI_RPC !== '0';
}

export function isClaudeStreamEnabled(): boolean {
  return process.env.BUBAI_CLAUDE_STREAM === '1';
}

export interface CliPersistentCapabilities {
  poolable: boolean;
  liveSteer: boolean;
  cancel: boolean;
}

/**
 * Whether `cliId` natively enforces strict `read-only` sandboxing (plan/read-only
 * sandbox + refusal of write/exec approvals) so it can safely execute parallel
 * Read-Only Sidecar turns alongside a busy host turn without mutating workspace files.
 */
export function supportsCliReadOnlySidecar(cliId: CliId): boolean {
  switch (cliId) {
    case 'antigravity':
    case 'codex-app':
    case 'codex':
    case 'claude':
    case 'grok':
      return true;
    default:
      return false;
  }
}

/**
 * Single source of truth for whether a `CliId` can run in `DirectSessionPool`
 * and which PiBot-aligned primitives (`liveSteer`, `cancel`) it supports natively.
 */
export function getCliPersistentCapabilities(cliId: CliId): CliPersistentCapabilities {
  switch (cliId) {
    case 'codex-app':
      return { poolable: true, liveSteer: true, cancel: true };
    case 'antigravity': {
      const enabled = isAntigravityAcpEnabled();
      return { poolable: enabled, liveSteer: enabled, cancel: enabled };
    }
    case 'pi': {
      const enabled = isPiRpcEnabled();
      return { poolable: enabled, liveSteer: enabled, cancel: enabled };
    }
    case 'claude': {
      const enabled = isClaudeStreamEnabled();
      return { poolable: enabled, liveSteer: false, cancel: enabled };
    }
    case 'minimax':
    case 'dsh':
      return { poolable: true, liveSteer: false, cancel: true };
    default:
      return { poolable: false, liveSteer: false, cancel: false };
  }
}
