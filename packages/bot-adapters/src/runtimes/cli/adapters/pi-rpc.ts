import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { accumulateTurnUsage, type TurnUsageSnapshot } from '@bubai/chat-client';
import { normalizeProgressSnapshot, type AgentProgressStep } from '../../../core/progress/index.js';
import type { DirectRuntimeOptions } from '../options.js';
import {
  PersistentSessionUnsupportedError,
  type PersistentRuntimeSession,
  type PersistentSessionSteerResult,
  type PersistentSessionTurnInput,
  type PersistentSessionTurnResult,
} from '../session-contract.js';
import type { CliAgent, PermissionMode } from '../types.js';
import { pi } from './pi.js';

export function piRpcArgs(_permission: PermissionMode, _runtime?: DirectRuntimeOptions): string[] {
  return ['--mode', 'rpc'];
}

interface PendingRpcCommand {
  resolve: (data: Record<string, any>) => void;
  reject: (err: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}

interface ActivePiRpcTurn {
  steeringOpen: boolean;
  cancelled: boolean;
  cancelReason?: string;
  sessionId?: string;
  content: string;
  turnStartedAt: number;
  steps: Map<string, AgentProgressStep>;
  stepUsages: Array<Partial<TurnUsageSnapshot>>;
  progress: PersistentSessionTurnInput['progress'];
  onActivity?: () => void;
  resolve: () => void;
  reject: (err: Error) => void;
}

/**
 * Persistent `pi --mode rpc` session speaking PiBot's native JSONL RPC protocol:
 * - `{"id","type":"prompt","message"}`
 * - `{"id","type":"steer","message"}` (native mid-turn live steer)
 * - `{"id","type":"abort"}` (native graceful turn cancellation)
 * Falls back cleanly to one-shot `pi -p --mode json` if the binary rejects `--mode rpc`.
 */
export function createPiRpcSession(
  _agent: CliAgent,
  stdin: Writable,
  stdout: Readable,
): PersistentRuntimeSession {
  let closed = false;
  let sawValidRpcFrame = false;
  let activeSessionId: string | undefined;
  let activeTurn: ActivePiRpcTurn | null = null;
  const pendingCommands = new Map<string, PendingRpcCommand>();

  const failPendingCommands = (err: Error) => {
    for (const entry of pendingCommands.values()) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    pendingCommands.clear();
  };

  const sendCommand = (
    payload: Record<string, unknown>,
    timeoutMs = 10_000,
  ): Promise<Record<string, any>> => {
    if (closed) return Promise.reject(new Error('Pi RPC session is closed'));
    const id = `pi-rpc-${randomUUID()}`;
    return new Promise<Record<string, any>>((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              if (!pendingCommands.delete(id)) return;
              reject(new Error(`Pi RPC command "${String(payload.type)}" timed out after ${timeoutMs}ms`));
            }, timeoutMs)
          : undefined;
      timer?.unref?.();
      pendingCommands.set(id, { resolve, reject, timer });
      try {
        stdin.write(JSON.stringify({ id, ...payload }) + '\n');
      } catch (err) {
        pendingCommands.delete(id);
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  };

  const lines = createInterface({ input: stdout, crlfDelay: Infinity });
  lines.on('line', (line) => {
    if (closed || !line.trim()) return;
    let record: Record<string, any>;
    try {
      const parsed = JSON.parse(line);
      if (!parsed || typeof parsed !== 'object') return;
      record = parsed as Record<string, any>;
    } catch {
      return;
    }

    const turn = activeTurn;
    turn?.onActivity?.();

    if (typeof record.sessionId === 'string') {
      activeSessionId = record.sessionId;
      if (turn) turn.sessionId = record.sessionId;
    } else if (typeof record.session_id === 'string') {
      activeSessionId = record.session_id;
      if (turn) turn.sessionId = record.session_id;
    }

    if (record.type === 'response' && typeof record.id === 'string') {
      sawValidRpcFrame = true;
      const pending = pendingCommands.get(record.id);
      if (pending) {
        pendingCommands.delete(record.id);
        clearTimeout(pending.timer);
        if (record.success === false) {
          pending.reject(new Error(String(record.error || `Pi RPC ${record.command || ''} failed`)));
        } else {
          pending.resolve(record);
        }
      }
      return;
    }

    if (
      record.type === 'agent_start' ||
      record.type === 'turn_start' ||
      record.type === 'agent_end' ||
      record.type === 'message_end' ||
      record.type === 'tool_execution_start' ||
      record.type === 'tool_execution_end'
    ) {
      sawValidRpcFrame = true;
    }

    if (!turn) return;

    if (record.type === 'agent_end') {
      turn.steeringOpen = false;
      turn.resolve();
      return;
    }

    const parsedEvent = pi.parse(record);
    if (parsedEvent.session) {
      activeSessionId = parsedEvent.session;
      turn.sessionId = parsedEvent.session;
    }
    if (parsedEvent.error) {
      turn.steeringOpen = false;
      turn.reject(new Error(parsedEvent.error));
      return;
    }
    if (parsedEvent.usage) {
      turn.stepUsages.push(parsedEvent.usage);
    }
    if (parsedEvent.result !== undefined && parsedEvent.result.trim()) {
      turn.content = parsedEvent.result;
    }
    if (parsedEvent.steps?.length) {
      for (const step of parsedEvent.steps) {
        if (!step.id) continue;
        const prev = turn.steps.get(step.id);
        turn.steps.set(step.id, {
          kind: 'tool',
          label: 'Tool',
          status: 'running',
          ...prev,
          ...step,
          id: step.id,
        });
      }
      const snapshot = normalizeProgressSnapshot({
        steps: [...turn.steps.values()],
        toolCount: turn.steps.size,
      });
      if (snapshot) void Promise.resolve(turn.progress(snapshot)).catch(() => {});
    }
  });

  lines.once('close', () => {
    closed = true;
    const err = sawValidRpcFrame
      ? new Error('Pi RPC session closed')
      : new PersistentSessionUnsupportedError('Pi executable closed before speaking --mode rpc');
    failPendingCommands(err);
    if (activeTurn) {
      activeTurn.steeringOpen = false;
      activeTurn.reject(err);
    }
  });

  const close = () => {
    if (closed) return;
    closed = true;
    if (activeTurn) activeTurn.steeringOpen = false;
    failPendingCommands(new Error('Pi RPC session closed'));
    lines.close();
    try {
      stdin.end();
    } catch {
      // ignore
    }
  };

  const steerDetailed = async (text: string): Promise<PersistentSessionSteerResult> => {
    const turn = activeTurn;
    if (closed) return { accepted: false, reason: 'closed' };
    if (!turn || !turn.steeringOpen || turn.cancelled) {
      return { accepted: false, reason: 'window_closed' };
    }
    try {
      await sendCommand({ type: 'steer', message: text }, 10_000);
      return { accepted: true };
    } catch (err) {
      return {
        accepted: false,
        reason: closed || !turn.steeringOpen ? 'window_closed' : 'rpc_error',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  };

  const cancel = async (reason?: string): Promise<boolean> => {
    const turn = activeTurn;
    if (closed || !turn) return false;
    turn.steeringOpen = false;
    turn.cancelled = true;
    turn.cancelReason = reason || 'Turn cancelled by user';
    try {
      await sendCommand({ type: 'abort' }, 10_000);
      return true;
    } catch {
      return false;
    }
  };

  return {
    capabilities: { liveSteer: true, cancel: true },
    get isClosed() {
      return closed;
    },
    steerDetailed,
    async steer(text: string) {
      return (await steerDetailed(text)).accepted;
    },
    cancel,
    async runTurn({
      prompt,
      session,
      signal,
      progress,
      onActivity,
    }): Promise<PersistentSessionTurnResult> {
      if (closed) throw new Error('Pi RPC session is closed');
      signal.throwIfAborted();

      let settled = false;
      let resolveTurn!: () => void;
      let rejectTurn!: (err: Error) => void;
      const turnDone = new Promise<void>((resolve, reject) => {
        resolveTurn = () => {
          if (!settled) {
            settled = true;
            resolve();
          }
        };
        rejectTurn = (err) => {
          if (!settled) {
            settled = true;
            reject(err);
          }
        };
      });
      void turnDone.catch(() => {});

      const turn: ActivePiRpcTurn = {
        steeringOpen: true,
        cancelled: false,
        sessionId: session ?? activeSessionId,
        content: '',
        turnStartedAt: Date.now(),
        steps: new Map(),
        stepUsages: [],
        progress,
        onActivity,
        resolve: resolveTurn,
        reject: rejectTurn,
      };
      activeTurn = turn;

      const onAbort = () => {
        turn.steeringOpen = false;
        void sendCommand({ type: 'abort' }, 3_000).catch(() => {});
        rejectTurn(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));
      };
      signal.addEventListener('abort', onAbort, { once: true });

      try {
        await sendCommand({ type: 'prompt', message: prompt }, 15_000);
        await turnDone;
        if (turn.cancelled) {
          return {
            content: turn.cancelReason || 'Turn cancelled by user',
            sessionId: turn.sessionId ?? activeSessionId,
            cancelled: true,
          };
        }
        const reply = turn.content.trim();
        if (!reply) throw new Error('Pi RPC returned no final reply');
        const elapsedMs = Math.max(1, Date.now() - turn.turnStartedAt);
        const usage = accumulateTurnUsage(turn.stepUsages, {
          durationMs: elapsedMs,
          source: 'cli_stream',
        });
        return {
          content: reply,
          sessionId: turn.sessionId ?? activeSessionId,
          ...(usage ? { usage } : {}),
        };
      } finally {
        signal.removeEventListener('abort', onAbort);
        turn.steeringOpen = false;
        if (activeTurn === turn) {
          activeTurn = null;
        }
      }
    },
    close,
  };
}
