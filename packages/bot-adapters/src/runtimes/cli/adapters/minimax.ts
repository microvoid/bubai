import type { Readable, Writable } from 'node:stream';
import {
  extractThoughtHeadline,
  normalizeProgressSnapshot,
  truncateLabel,
  type AgentProgressNarrativeItem,
  type AgentProgressStep,
} from '../../../core/progress/index.js';
import { createDiagnosticReporter } from '../diagnostics.js';
import { createJsonRpcStdio } from '../jsonrpc.js';
import type {
  PersistentRuntimeSession,
  PersistentSessionTurnInput,
  PersistentSessionTurnResult,
} from '../session-contract.js';
import type { CliAdapter, CliAgent, CliInteractionBridge, CliProgress } from '../types.js';

export type MinimaxTurnInput = PersistentSessionTurnInput;
export interface MinimaxPersistentSession extends PersistentRuntimeSession {}

export function createMinimaxSession(
  agent: CliAgent,
  stdin: Writable,
  stdout: Readable,
): MinimaxPersistentSession {
  const lifecycle = new AbortController();
  let initResult: Record<string, any> | undefined;
  let activeSessionId: string | undefined;
  let closed = false;

  let activeTurn: {
    sessionId?: string;
    prompting: boolean;
    cancelled: boolean;
    cancelReason?: string;
    content: string;
    messageId?: string;
    nextMessage: boolean;
    steps: Map<string, AgentProgressStep>;
    narrative: Map<string, AgentProgressNarrativeItem>;
    thoughtBuffer: string;
    thoughtSeq: number;
    thoughtHeadline?: string;
    nextThought: boolean;
    signal: AbortSignal;
    progress: CliProgress;
    interaction?: CliInteractionBridge;
    onActivity?: () => void;
    diag: ReturnType<typeof createDiagnosticReporter>;
  } | null = null;

  const emitTurnProgress = (turn: NonNullable<typeof activeTurn>) => {
    const snapshot = normalizeProgressSnapshot({
      steps: [...turn.steps.values()],
      toolCount: turn.steps.size,
      narrative: [...turn.narrative.values()],
    });
    if (snapshot) void Promise.resolve(turn.progress(snapshot)).catch(() => {});
  };

  const settleRunningThoughts = (turn: NonNullable<typeof activeTurn>, exceptId?: string) => {
    for (const [id, item] of turn.narrative) {
      if (item.kind === 'thought' && item.status === 'running' && id !== exceptId) {
        turn.narrative.set(id, { ...item, status: 'done' });
      }
    }
  };

  const rpc = createJsonRpcStdio(stdin, stdout, lifecycle.signal, {
    onClose: () => {
      closed = true;
    },
    onRequest(id, method, params) {
      const turn = activeTurn;
      turn?.onActivity?.();

      if (method === 'session/request_permission') {
        const options = Array.isArray(params.options) ? params.options : [];
        const allow = options.find((opt: any) => opt?.kind === 'allow_once' || opt?.kind === 'allow_always');
        const reject = options.find((opt: any) => opt?.kind === 'reject_once' || opt?.kind === 'reject_always');

        if (agent.permissionMode !== 'read-only' && allow?.optionId) {
          rpc.respond(id, { outcome: { outcome: 'selected', optionId: allow.optionId } });
          return;
        }

        const label = String(params?.toolCall?.title || params?.title || '工具权限请求');
        if (agent.permissionMode === 'read-only') {
          turn?.diag.record({
            code: 'permission_declined_readonly',
            method,
            label: `权限请求被拒绝 (${label})`,
            detail: '当前为 read-only 模式，已拒绝工具授权',
          });
          rpc.respond(id, {
            outcome: reject?.optionId ? { outcome: 'selected', optionId: reject.optionId } : { outcome: 'cancelled' },
          });
          return;
        }

        if (turn?.interaction && allow?.optionId) {
          void turn.interaction
            .askPermission({ question: `MiniMax 请求工具权限：${label}，是否允许？` }, turn.signal)
            .then((decision) => {
              const chosen = decision === 'allow_once' ? allow : reject;
              if (decision !== 'allow_once') {
                turn.diag.record({
                  code: 'permission_rejected',
                  method,
                  label: `权限请求被拒绝 (${label})`,
                  detail: '用户拒绝了工具授权',
                });
              }
              rpc.respond(id, {
                outcome: chosen?.optionId
                  ? { outcome: 'selected', optionId: chosen.optionId }
                  : { outcome: 'cancelled' },
              });
            })
            .catch(() => {
              rpc.respond(id, {
                outcome: reject?.optionId ? { outcome: 'selected', optionId: reject.optionId } : { outcome: 'cancelled' },
              });
            });
          return;
        }

        turn?.diag.record({
          code: 'permission_unavailable',
          method,
          label: `权限请求被拒绝 (${label})`,
          detail: '未找到可用的允许选项且无交互审批通道',
        });
        rpc.respond(id, {
          outcome: reject?.optionId ? { outcome: 'selected', optionId: reject.optionId } : { outcome: 'cancelled' },
        });
        return;
      }

      if (method === 'elicitation/create' || method === 'elicitation/request') {
        const message = typeof params?.message === 'string' && params.message.trim()
          ? params.message.trim()
          : 'MiniMax 请求用户确认，是否允许？';
        if (turn?.interaction) {
          void turn.interaction
            .askPermission({ question: message }, turn.signal)
            .then((decision) => {
              if (decision === 'allow_once') {
                turn.diag.record({
                  code: 'elicitation_approved',
                  method,
                  label: 'MiniMax 交互确认已批准',
                  status: 'done',
                });
                rpc.respond(id, { action: 'accept', content: {} });
              } else {
                turn.diag.record({
                  code: 'elicitation_rejected',
                  method,
                  label: 'MiniMax 交互确认被拒绝',
                  detail: '用户拒绝了确认请求',
                });
                rpc.respond(id, { action: 'cancel' });
              }
            })
            .catch((err) => {
              turn.diag.record({
                code: 'elicitation_failed',
                method,
                label: 'MiniMax 交互确认未完成',
                detail: err instanceof Error ? err.message : String(err),
              });
              rpc.respond(id, { action: 'cancel' });
            });
          return;
        }
        turn?.diag.record({
          code: 'elicitation_no_interaction',
          method,
          label: `MiniMax 交互请求被拒绝 (${method})`,
          detail: `${message}（当前无交互审批通道）`,
        });
        rpc.respond(id, { action: 'cancel' });
        return;
      }

      turn?.diag.record({
        code: 'unsupported_rpc_request',
        method,
        label: `未支持的 MiniMax 服务端请求 (${method})`,
        detail: '当前适配器未实现该双向 RPC 方法，已取消',
      });
      rpc.respond(id, { action: 'cancel' });
    },
    onNotification(method, params) {
      const turn = activeTurn;
      if (!turn || method !== 'session/update' || !turn.prompting) return;
      turn.onActivity?.();
      if (params.sessionId && turn.sessionId && params.sessionId !== turn.sessionId) return;
      const update = params.update;
      if (!update || typeof update !== 'object') return;
      if (update.sessionUpdate === 'agent_thought_chunk') {
        const text =
          typeof update.content?.text === 'string'
            ? update.content.text
            : typeof update.text === 'string'
              ? update.text
              : '';
        if (!text) return;
        if (turn.nextThought) {
          turn.thoughtSeq += 1;
          turn.thoughtBuffer = '';
          turn.thoughtHeadline = undefined;
          turn.nextThought = false;
        }
        turn.thoughtBuffer += text;
        const headline = extractThoughtHeadline(turn.thoughtBuffer);
        if (headline && headline !== turn.thoughtHeadline) {
          turn.thoughtHeadline = headline;
          const narId = `thought:${turn.thoughtSeq}`;
          if (!turn.narrative.has(narId)) settleRunningThoughts(turn, narId);
          turn.narrative.set(narId, { id: narId, kind: 'thought', text: headline, status: 'running' });
          emitTurnProgress(turn);
        }
        return;
      }
      if (update.sessionUpdate === 'plan') {
        const rawEntries = Array.isArray(update.entries)
          ? update.entries
          : Array.isArray(update.plan)
            ? update.plan
            : [];
        let changed = false;
        for (let i = 0; i < rawEntries.length; i += 1) {
          const entry = rawEntries[i];
          if (!entry || typeof entry !== 'object') continue;
          const rawStatus = String(entry.status || '').toLowerCase();
          const status =
            rawStatus === 'in_progress' || rawStatus === 'running'
              ? 'running'
              : rawStatus === 'completed' || rawStatus === 'done'
                ? 'done'
                : rawStatus === 'failed'
                  ? 'failed'
                  : undefined;
          if (!status) continue;
          const rawText = String(entry.content || entry.step || entry.title || entry.text || '').trim();
          if (!rawText) continue;
          const text = truncateLabel(rawText, 96);
          const narId = `plan:${i}`;
          const prev = turn.narrative.get(narId);
          if (prev?.text !== text || prev?.status !== status) {
            turn.narrative.set(narId, { id: narId, kind: 'phase', text, status });
            changed = true;
          }
        }
        if (changed) emitTurnProgress(turn);
        return;
      }
      if (update.sessionUpdate === 'agent_message_chunk' && typeof update.content?.text === 'string') {
        const id = typeof update.messageId === 'string' ? update.messageId : undefined;
        if ((id && id !== turn.messageId) || (!id && turn.nextMessage)) turn.content = '';
        turn.messageId = id;
        turn.nextMessage = false;
        turn.nextThought = true;
        settleRunningThoughts(turn);
        turn.content += update.content.text;
        return;
      }
      if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
        turn.nextMessage = true;
        turn.nextThought = true;
        settleRunningThoughts(turn);
        const id = String(update.toolCallId || update.id || update.title || 'tool');
        const status =
          update.status === 'failed' || update.status === 'error'
            ? 'failed'
            : update.status === 'completed' || update.status === 'done'
              ? 'done'
              : 'running';
        const prev = turn.steps.get(id);
        turn.steps.set(id, {
          kind: 'tool',
          label: String(update.title || update.name || prev?.label || 'Tool'),
          ...prev,
          id,
          status,
        });
        emitTurnProgress(turn);
      }
    },
  });

  const close = () => {
    if (closed) return;
    closed = true;
    lifecycle.abort(new Error('Session closed'));
    rpc.close();
    try {
      stdin.end();
    } catch {
      // ignore
    }
  };

  const cancel = async (reason?: string): Promise<boolean> => {
    if (closed || !activeTurn?.sessionId || !activeTurn.prompting) return false;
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
      if (closed) throw new Error('MiniMax session is closed');
      signal.throwIfAborted();

      const steps = new Map<string, AgentProgressStep>();
      const narrative = new Map<string, AgentProgressNarrativeItem>();
      const diag = createDiagnosticReporter(
        steps,
        (snapshot) => {
          const merged =
            narrative.size > 0
              ? normalizeProgressSnapshot({ ...snapshot, narrative: [...narrative.values()] }) ?? snapshot
              : snapshot;
          return progress(merged);
        },
        onDiagnostic,
      );
      activeTurn = {
        sessionId: session,
        prompting: false,
        cancelled: false,
        content: '',
        nextMessage: false,
        steps,
        narrative,
        thoughtBuffer: '',
        thoughtSeq: 1,
        nextThought: false,
        signal,
        progress,
        interaction,
        onActivity,
        diag,
      };

      const onAbort = () => {
        if (activeTurn?.sessionId && activeTurn.prompting) {
          rpc.notify('session/cancel', { sessionId: activeTurn.sessionId });
        }
      };
      signal.addEventListener('abort', onAbort, { once: true });

      try {
        if (!initResult) {
          initResult = await rpc.request(
            'initialize',
            {
              protocolVersion: 1,
              clientInfo: { name: 'bubai', version: '1' },
              clientCapabilities: {},
            },
            30_000,
          );
        }

        let sessionId = session;
        let control: Record<string, any> | undefined;
        if (sessionId && sessionId === activeSessionId) {
          // Reuse already-warm ACP session in this persistent process.
        } else if (sessionId) {
          const resumeMethod = initResult?.agentCapabilities?.sessionCapabilities?.resume
            ? 'session/resume'
            : 'session/load';
          control = await rpc.request(resumeMethod, { sessionId, cwd: agent.workingDir, mcpServers: [] }, 30_000);
          activeSessionId = sessionId;
        } else {
          control = await rpc.request('session/new', { cwd: agent.workingDir, mcpServers: [] }, 30_000);
          if (typeof control?.sessionId !== 'string' || !control.sessionId) {
            throw new Error('minimax ACP returned no sessionId');
          }
          sessionId = control.sessionId;
          activeSessionId = sessionId;
        }
        activeTurn.sessionId = sessionId;

        if (control) {
          const permOption = Array.isArray(control.configOptions)
            ? control.configOptions.find((opt: any) => opt?.id === 'permissionMode')
            : undefined;
          const desiredPerm = agent.permissionMode === 'full-access' ? 'bypassPermissions' : 'auto';
          if (
            permOption?.currentValue !== desiredPerm &&
            permOption?.options?.some((opt: any) => opt?.value === desiredPerm)
          ) {
            await rpc.request(
              'session/set_config_option',
              { sessionId, configId: 'permissionMode', value: desiredPerm },
              15_000,
            );
          }
        }

        activeTurn.prompting = true;
        const result = await rpc.request('session/prompt', {
          sessionId,
          prompt: [{ type: 'text', text: prompt }],
        });
        if (activeTurn.cancelled || result?.stopReason === 'cancelled') {
          return {
            content: activeTurn.cancelReason || 'Turn cancelled by user',
            sessionId,
            cancelled: true,
          };
        }
        if (result?.stopReason && result.stopReason !== 'end_turn') {
          throw new Error(`minimax ACP stopped with reason: ${result.stopReason}`);
        }
        if (!activeTurn.content.trim()) throw new Error('minimax returned no final reply');
        return { content: activeTurn.content.trim(), sessionId };
      } finally {
        signal.removeEventListener('abort', onAbort);
        activeTurn = null;
      }
    },
    close,
  };
}

export const minimax: CliAdapter = {
  args: () => ['acp'],
  parse: () => ({}),
  async run({ agent, prompt, session, stdin, stdout, signal, progress, onDiagnostic, interaction }) {
    const persistent = createMinimaxSession(agent, stdin, stdout);
    try {
      return await persistent.runTurn({ prompt, session, signal, progress, onDiagnostic, interaction });
    } finally {
      persistent.close();
    }
  },
};
