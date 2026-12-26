import { accumulateTurnUsage, sanitizeTurnUsage, type TurnUsageSnapshot } from '@bubai/chat-client';
import { randomUUID } from 'node:crypto';
import type { Readable, Writable } from 'node:stream';
import { normalizeProgressSnapshot, type AgentProgressStep } from '../../../core/progress/index.js';
import { createDiagnosticReporter } from '../diagnostics.js';
import { createJsonRpcStdio } from '../jsonrpc.js';
import type {
  PersistentRuntimeSession,
  PersistentSessionTurnInput,
  PersistentSessionTurnResult,
} from '../session-contract.js';
import type { CliAdapter, CliAgent, CliInteractionBridge, CliProgress } from '../types.js';

export type DshTurnInput = PersistentSessionTurnInput;
export interface DshPersistentSession extends PersistentRuntimeSession {}

function parseDshUsageObject(raw: unknown, fallbackModel?: string): Partial<TurnUsageSnapshot> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const u = raw as Record<string, unknown>;
  const num = (v: unknown) =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : undefined;
  const cacheRead =
    num(u.cacheReadTokens) ??
    num(u.cache_read_input_tokens) ??
    num(u.prompt_cache_hit_tokens) ??
    num(u.cacheRead);
  const cacheWrite =
    num(u.cacheWriteTokens) ??
    num(u.cache_creation_input_tokens) ??
    num(u.cacheWrite);
  const rawInput =
    num(u.uncachedInputTokens) ??
    num(u.prompt_cache_miss_tokens) ??
    num(u.input_tokens) ??
    num(u.inputTokens) ??
    num(u.prompt_tokens) ??
    num(u.input);
  const uncachedInput =
    num(u.uncachedInputTokens) ??
    num(u.prompt_cache_miss_tokens) ??
    (rawInput !== undefined && cacheRead !== undefined && u.prompt_tokens !== undefined
      ? Math.max(0, rawInput - cacheRead)
      : rawInput);
  const output =
    num(u.outputTokens) ?? num(u.output_tokens) ?? num(u.completion_tokens) ?? num(u.output);
  const total =
    num(u.totalTokens) ??
    num(u.total_tokens) ??
    ((uncachedInput ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0) + (output ?? 0));
  if (!total || total <= 0) return undefined;
  const costUsd =
    typeof u.costUsd === 'number'
      ? u.costUsd
      : typeof u.cost_usd === 'number'
        ? u.cost_usd
        : typeof u.total_cost_usd === 'number'
          ? u.total_cost_usd
          : undefined;
  return {
    v: 1,
    provider: typeof u.provider === 'string' ? u.provider : 'deepseek',
    model: typeof u.model === 'string' ? u.model : fallbackModel,
    totalTokens: total,
    ...(uncachedInput !== undefined ? { uncachedInputTokens: uncachedInput } : {}),
    ...(cacheRead !== undefined ? { cacheReadTokens: cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cacheWriteTokens: cacheWrite } : {}),
    ...(output !== undefined ? { outputTokens: output } : {}),
    ...(costUsd !== undefined && costUsd > 0 ? { costUsd } : {}),
    source: 'cli_stream',
  };
}

export function createDshSession(
  agent: CliAgent,
  stdin: Writable,
  stdout: Readable,
): DshPersistentSession {
  const lifecycle = new AbortController();
  let initialized = false;
  let closed = false;

  let activeTurn: {
    sessionId: string;
    steps: Map<string, AgentProgressStep>;
    toolNames: Map<string, string>;
    textBuffer: string;
    turnStartedAt: number;
    stepUsages: Array<Partial<TurnUsageSnapshot>>;
    cumulativeUsage?: Partial<TurnUsageSnapshot>;
    cancelled: boolean;
    cancelReason?: string;
    turnError?: string;
    prompting: boolean;
    signal: AbortSignal;
    progress: CliProgress;
    interaction?: CliInteractionBridge;
    onActivity?: () => void;
    diag: ReturnType<typeof createDiagnosticReporter>;
    resolve: () => void;
    reject: (err: Error) => void;
  } | null = null;

  const rpc = createJsonRpcStdio(stdin, stdout, lifecycle.signal, {
    onClose: (err) => {
      closed = true;
      activeTurn?.reject(err);
    },
    onRequest(id, method, params) {
      const turn = activeTurn;
      turn?.onActivity?.();
      if (turn?.interaction && /permission|approval|elicitation/i.test(method)) {
        const question =
          typeof params?.message === 'string' && params.message.trim()
            ? params.message.trim()
            : `dsh 请求授权 (${method})，是否允许？`;
        void turn.interaction
          .askPermission({ question }, turn.signal)
          .then((decision) => {
            if (decision === 'allow_once') {
              turn.diag.record({ code: 'dsh_request_approved', method, label: `dsh 授权已批准 (${method})`, status: 'done' });
              rpc.respond(id, { action: 'accept', approved: true, content: {} });
            } else {
              turn.diag.record({ code: 'dsh_request_rejected', method, label: `dsh 授权被拒绝 (${method})`, detail: '用户拒绝了授权请求' });
              rpc.respond(id, { action: 'cancel', approved: false });
            }
          })
          .catch((err) => {
            turn.diag.record({
              code: 'dsh_request_failed',
              method,
              label: `dsh 授权未完成 (${method})`,
              detail: err instanceof Error ? err.message : String(err),
            });
            rpc.respond(id, { action: 'cancel', approved: false });
          });
        return;
      }
      turn?.diag.record({
        code: 'unsupported_rpc_request',
        method,
        label: `未支持的 dsh 服务端请求 (${method})`,
        detail: '当前适配器未实现该双向 RPC 方法，已取消',
      });
      rpc.respond(id, { action: 'cancel', approved: false });
    },
    onNotification(method, params) {
      const turn = activeTurn;
      if (!turn) return;
      turn.onActivity?.();
      if (params.sessionId && params.sessionId !== turn.sessionId) return;
      if (method === 'session.event') {
        const ev = params.event;
        if (!ev || typeof ev !== 'object') return;
        if (ev.type === 'tool/call') {
          const callId = String(ev.data?.callId || ev.data?.name || 'tool');
          const name = String(ev.data?.name || 'tool');
          turn.toolNames.set(callId, name);
          turn.steps.set(callId, { id: callId, kind: 'tool', label: name, status: 'running' });
          const snapshot = normalizeProgressSnapshot({ steps: [...turn.steps.values()], toolCount: turn.steps.size });
          if (snapshot) void Promise.resolve(turn.progress(snapshot)).catch(() => {});
        } else if (ev.type === 'tool/result') {
          const callId = String(ev.data?.message?.source?.callId || '');
          const name = turn.toolNames.get(callId) || 'tool';
          const contentBlocks = ev.data?.message?.content;
          const isError = Array.isArray(contentBlocks) && contentBlocks.some((c: any) => c?.isError === true);
          if (callId) {
            turn.steps.set(callId, { id: callId, kind: 'tool', label: name, status: isError ? 'failed' : 'done' });
            const snapshot = normalizeProgressSnapshot({ steps: [...turn.steps.values()], toolCount: turn.steps.size });
            if (snapshot) void Promise.resolve(turn.progress(snapshot)).catch(() => {});
          }
        } else if (ev.type === 'assistant/message') {
          const blocks = ev.data?.message?.content;
          if (Array.isArray(blocks)) {
            turn.textBuffer = blocks
              .filter((b: any) => b?.type === 'text' && typeof b.text === 'string')
              .map((b: any) => b.text)
              .join('');
          }
          const msgUsage = parseDshUsageObject(
            ev.data?.usage ?? ev.data?.message?.usage,
            typeof ev.data?.model === 'string'
              ? ev.data.model
              : typeof ev.data?.message?.model === 'string'
                ? ev.data.message.model
                : agent.runtime?.model,
          );
          if (msgUsage) turn.stepUsages.push(msgUsage);
        } else if (ev.type === 'turn/end') {
          const reason = ev.data?.reason;
          if (reason?.kind === 'error') {
            turn.turnError = String(reason.error?.message || `dsh turn failed (${reason.kind})`);
          }
          const endUsage = parseDshUsageObject(
            ev.data?.usage ?? ev.data?.stats,
            typeof ev.data?.model === 'string' ? ev.data.model : agent.runtime?.model,
          );
          if (endUsage) turn.cumulativeUsage = endUsage;
        }
        return;
      }
      if (method === 'session.status' && params.status === 'idle' && turn.prompting) {
        turn.resolve();
      }
    },
  });

  const close = () => {
    if (closed) return;
    closed = true;
    rpc.notify('shutdown');
    lifecycle.abort(new Error('Session closed'));
    rpc.close();
    try {
      stdin.end();
    } catch {
      // ignore
    }
  };

  const cancel = async (reason?: string): Promise<boolean> => {
    if (closed || !activeTurn || !activeTurn.prompting) return false;
    activeTurn.cancelled = true;
    activeTurn.cancelReason = reason || 'Turn cancelled by user';
    rpc.notify('session/cancel', { sessionId: activeTurn.sessionId });
    return true;
  };

  return {
    capabilities: { liveSteer: false, cancel: true },
    get isClosed() {
      return closed;
    },
    cancel,
    async runTurn({ prompt, session, signal, progress, onDiagnostic, interaction, onActivity }): Promise<PersistentSessionTurnResult> {
      if (closed) throw new Error('dsh session is closed');
      signal.throwIfAborted();

      const sessionId = session || `session-${randomUUID()}`;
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

      const steps = new Map<string, AgentProgressStep>();
      const diag = createDiagnosticReporter(steps, progress, onDiagnostic);
      activeTurn = {
        sessionId,
        steps,
        toolNames: new Map<string, string>(),
        textBuffer: '',
        turnStartedAt: Date.now(),
        stepUsages: [],
        cancelled: false,
        prompting: false,
        signal,
        progress,
        interaction,
        onActivity,
        diag,
        resolve: resolveTurn,
        reject: rejectTurn,
      };

      const onAbort = () => rejectTurn(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));
      signal.addEventListener('abort', onAbort, { once: true });

      try {
        if (!initialized) {
          await rpc.request('initialize', { cwd: agent.workingDir }, 30_000);
          initialized = true;
        }
        activeTurn.prompting = true;
        await rpc.request(
          'session/prompt',
          {
            sessionId,
            contentBlocks: [{ type: 'text', text: prompt }],
          },
          30_000,
        );

        await turnDone;
        if (activeTurn.cancelled) {
          return {
            content: activeTurn.cancelReason || 'Turn cancelled by user',
            sessionId,
            cancelled: true,
          };
        }
        if (activeTurn.turnError) throw new Error(activeTurn.turnError);
        const reply = activeTurn.textBuffer.trim();
        if (!reply) throw new Error('dsh returned no final reply');
        const elapsedMs = Math.max(1, Date.now() - activeTurn.turnStartedAt);
        const usage = activeTurn.cumulativeUsage
          ? sanitizeTurnUsage({
              ...activeTurn.cumulativeUsage,
              durationMs: activeTurn.cumulativeUsage.durationMs ?? elapsedMs,
              source: 'cli_stream',
            })
          : accumulateTurnUsage(activeTurn.stepUsages, {
              durationMs: elapsedMs,
              source: 'cli_stream',
            });
        return { content: reply, sessionId, ...(usage ? { usage } : {}) };
      } finally {
        signal.removeEventListener('abort', onAbort);
        activeTurn = null;
      }
    },
    close,
  };
}

export const dsh: CliAdapter = {
  args: () => [],
  parse: () => ({}),
  async run({ agent, prompt, session, stdin, stdout, signal, progress, onDiagnostic, interaction }) {
    const persistent = createDshSession(agent, stdin, stdout);
    try {
      return await persistent.runTurn({ prompt, session, signal, progress, onDiagnostic, interaction });
    } finally {
      persistent.close();
    }
  },
};
