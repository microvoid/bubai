import { randomUUID } from 'node:crypto';
import type { Readable, Writable } from 'node:stream';
import { normalizeProgressSnapshot, type AgentProgressStep } from '../../../core/progress/index.js';
import { createDiagnosticReporter } from '../diagnostics.js';
import { createJsonRpcStdio } from '../jsonrpc.js';
import type { CliAdapter, CliAgent, CliDiagnosticEvent, CliInteractionBridge, CliProgress } from '../types.js';

export interface DshTurnInput {
  prompt: string;
  session?: string;
  signal: AbortSignal;
  progress: CliProgress;
  onDiagnostic?: (event: CliDiagnosticEvent) => void;
  interaction?: CliInteractionBridge;
  onActivity?: () => void;
}

export interface DshPersistentSession {
  readonly isClosed: boolean;
  runTurn(input: DshTurnInput): Promise<{ content: string; sessionId?: string }>;
  close(): void;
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
        } else if (ev.type === 'turn/end') {
          const reason = ev.data?.reason;
          if (reason?.kind === 'error') {
            turn.turnError = String(reason.error?.message || `dsh turn failed (${reason.kind})`);
          }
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

  return {
    get isClosed() {
      return closed;
    },
    async runTurn({ prompt, session, signal, progress, onDiagnostic, interaction, onActivity }) {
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
        if (activeTurn.turnError) throw new Error(activeTurn.turnError);
        const reply = activeTurn.textBuffer.trim();
        if (!reply) throw new Error('dsh returned no final reply');
        return { content: reply, sessionId };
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
