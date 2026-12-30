import type { Readable, Writable } from 'node:stream';
import { sanitizeTurnUsage, type TurnUsageSnapshot } from '@bubai/chat-client';
import {
  extractThoughtHeadline,
  normalizeProgressSnapshot,
  summarizeShellCommand,
  type AgentProgressNarrativeItem,
  type AgentProgressStep,
} from '../../../core/progress/index.js';
import { createDiagnosticReporter } from '../diagnostics.js';
import { createJsonRpcStdio, type JsonRpcClient } from '../jsonrpc.js';
import {
  type PersistentRuntimeSession,
  type PersistentSessionSteerResult,
  type PersistentSessionTurnInput,
  type PersistentSessionTurnResult,
} from '../session-contract.js';
import type { CliAdapter, CliAgent, CliDiagnosticEvent, CliInteractionBridge, CliProgress } from '../types.js';
import type { DirectRuntimeOptions } from '../options.js';
import {
  codexChromeDeveloperInstructions,
  discoverCodexChromeClientPath,
  resolveCodexElicitation,
  shouldEnableCodexChrome,
} from './codex-browser.js';

export type CodexAppTurnInput = PersistentSessionTurnInput;
export type CodexAppSteerResult = PersistentSessionSteerResult;

export interface CodexAppPersistentSession extends PersistentRuntimeSession {
  readonly activeThreadId: string | undefined;
  steer(text: string): Promise<boolean>;
  steerDetailed(text: string): Promise<CodexAppSteerResult>;
  cancel(reason?: string): Promise<boolean>;
}

function isExpectedTurnIdSchemaError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return (
    /expectedTurnId|missing field [`'"]?turnId[`'"]?|unknown field [`'"]?expectedTurnId[`'"]?|invalid params|-32602/i.test(
      msg,
    )
  );
}

function mapUserInputQuestions(params: Record<string, any>): {
  questionIds: string[];
  questions: Array<{ question: string; options: Array<{ key: string; label: string }> }>;
} {
  const rawQuestions = Array.isArray(params?.questions) ? params.questions : [];
  const questionIds: string[] = [];
  const questions: Array<{ question: string; options: Array<{ key: string; label: string }> }> = [];
  for (let i = 0; i < rawQuestions.length; i += 1) {
    const item = rawQuestions[i];
    if (!item || typeof item !== 'object') continue;
    const id = String(item.id || `q-${i + 1}`);
    const prompt = String(item.question || item.header || '请选择');
    const rawOptions = Array.isArray(item.options) ? item.options : [];
    const options = rawOptions.length
      ? rawOptions.map((opt: any, idx: number) => {
          const label = String(opt?.label || opt?.key || `选项 ${idx + 1}`);
          const key = String(opt?.key || label);
          return { key, label };
        })
      : [
          { key: 'yes', label: '确认' },
          { key: 'no', label: '取消' },
        ];
    questionIds.push(id);
    questions.push({ question: prompt, options });
  }
  return { questionIds, questions };
}

/**
 * Create a reusable `codex app-server` JSON-RPC session over a long-lived child process's stdio.
 * Keeps `initialize`, `node_repl`, and active thread state warm across turns.
 */
export function createCodexAppSession(
  agent: CliAgent,
  stdin: Writable,
  stdout: Readable,
): CodexAppPersistentSession {
  const lifecycle = new AbortController();
  let initialized = false;
  let activeThreadId: string | undefined;
  let activeTurnId: string | undefined;
  let steeringOpen = false;
  let closed = false;

  interface CodexUsageTotals {
    inputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
    reasoningOutputTokens: number;
    totalTokens: number;
    contextWindowTokens?: number;
    lastInputTokens?: number;
  }

  let lastThreadUsageTotals: CodexUsageTotals | null = null;

  // Per-turn mutable state, swapped cleanly on each `runTurn`.
  let activeTurn: {
    steps: Map<string, AgentProgressStep>;
    narrative: Map<string, AgentProgressNarrativeItem>;
    reasoningBuffers: Map<string, string>;
    reasoningHeadlines: Map<string, string>;
    itemText: Map<string, string>;
    commentaryItemIds: Set<string>;
    finalText: string;
    lastNonEmptyText: string;
    turnStartedAt: number;
    turnModel?: string;
    usageBaseline: CodexUsageTotals | null;
    usageLatest: CodexUsageTotals | null;
    usageSteps: number;
    cancelled: boolean;
    cancelReason?: string;
    turnError?: string;
    signal: AbortSignal;
    progress: CliProgress;
    onDiagnostic?: (event: CliDiagnosticEvent) => void;
    interaction?: CliInteractionBridge;
    onActivity?: () => void;
    diag: ReturnType<typeof createDiagnosticReporter>;
    resolve: () => void;
    reject: (err: Error) => void;
  } | null = null;

  const promoteBufferedProseToCommentary = (turn: NonNullable<typeof activeTurn>): boolean => {
    let changed = false;
    for (const [msgId, rawText] of turn.itemText) {
      const trimmed = rawText.trim();
      if (!trimmed) continue;
      turn.lastNonEmptyText = trimmed;
      turn.commentaryItemIds.add(msgId);
      const headline = extractThoughtHeadline(trimmed);
      if (headline) {
        const narId = `commentary:${msgId}`;
        if (!turn.narrative.has(narId)) {
          settleRunningThoughts(turn, narId);
          turn.narrative.set(narId, { id: narId, kind: 'thought', text: headline, status: 'done' });
          changed = true;
        }
      }
    }
    if (turn.itemText.size > 0) {
      turn.itemText.clear();
    }
    if (turn.finalText.trim()) {
      const trimmed = turn.finalText.trim();
      turn.lastNonEmptyText = trimmed;
      const headline = extractThoughtHeadline(trimmed);
      if (headline) {
        const narId = `commentary:pre-tool:${turn.narrative.size}`;
        settleRunningThoughts(turn, narId);
        turn.narrative.set(narId, { id: narId, kind: 'thought', text: headline, status: 'done' });
        changed = true;
      }
      turn.finalText = '';
    }
    return changed;
  };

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

  const sandbox = agent.permissionMode === 'full-access' ? 'danger-full-access' : agent.permissionMode;
  const approveDecision = agent.permissionMode === 'read-only' ? 'decline' : 'acceptForSession';
  const chromeClientPath = shouldEnableCodexChrome(agent.permissionMode, agent.runtime)
    ? discoverCodexChromeClientPath()
    : undefined;

  const rpc: JsonRpcClient = createJsonRpcStdio(stdin, stdout, lifecycle.signal, {
    onClose: (err) => {
      closed = true;
      activeTurn?.reject(err);
    },
    onRequest(id, method, params) {
      const turn = activeTurn;
      turn?.onActivity?.();

      if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval') {
        if (approveDecision === 'decline') {
          turn?.diag.record({
            code: 'approval_declined',
            method,
            label: method === 'item/fileChange/requestApproval' ? '文件修改审批被拒绝' : '命令执行审批被拒绝',
            detail: '当前为 read-only 模式，已拒绝修改/执行操作',
          });
        }
        rpc.respond(id, { decision: approveDecision });
        return;
      }

      if (method === 'item/permissions/requestApproval') {
        const requested = params?.permissions && typeof params.permissions === 'object' ? params.permissions : {};
        const hasRequested = Object.keys(requested).length > 0;
        if (hasRequested && turn?.interaction && agent.permissionMode !== 'read-only') {
          const reason = typeof params?.reason === 'string' && params.reason.trim()
            ? params.reason.trim()
            : `Agent 请求额外权限 (${Object.keys(requested).join(', ')})，是否允许本轮使用？`;
          void turn.interaction
            .askPermission({ question: reason, detail: JSON.stringify(requested) }, turn.signal)
            .then((decision) => {
              if (decision === 'allow_once') {
                turn.diag.record({
                  code: 'permissions_approved',
                  method,
                  label: '额外权限已批准',
                  detail: Object.keys(requested).join(', '),
                  status: 'done',
                });
                rpc.respond(id, { permissions: requested, scope: 'turn' });
              } else {
                turn.diag.record({
                  code: 'permissions_rejected',
                  method,
                  label: '额外权限审批被拒绝',
                  detail: '用户拒绝了权限请求',
                });
                rpc.respond(id, { permissions: {}, scope: 'turn' });
              }
            })
            .catch((err) => {
              turn.diag.record({
                code: 'permissions_failed',
                method,
                label: '额外权限审批未完成',
                detail: err instanceof Error ? err.message : String(err),
              });
              rpc.respond(id, { permissions: {}, scope: 'turn' });
            });
          return;
        }
        turn?.diag.record({
          code: 'permissions_denied',
          method,
          label: '额外权限请求被拒绝',
          detail: hasRequested
            ? `请求权限 [${Object.keys(requested).join(', ')}] 无法在无交互通道下自动授予`
            : '未提供可授予的权限声明',
        });
        rpc.respond(id, { permissions: {}, scope: 'turn' });
        return;
      }

      if (method === 'mcpServer/elicitation/request') {
        const signal = turn?.signal ?? lifecycle.signal;
        void resolveCodexElicitation(params, agent.permissionMode, {
          runtime: agent.runtime,
          interaction: turn?.interaction,
          signal,
        })
          .then((resolution) => {
            if (resolution.outcome === 'user-approved') {
              turn?.diag.record({
                code: 'elicitation_approved',
                method,
                label: `${resolution.info.label} (已批准)`,
                detail: resolution.reason,
                status: 'done',
              });
            } else if (resolution.outcome !== 'auto-approved') {
              turn?.diag.record({
                code: `elicitation_${resolution.outcome}`,
                method,
                label: `${resolution.info.label} 被拒绝`,
                detail: resolution.reason,
                status: 'failed',
              });
            }
            rpc.respond(id, resolution.response);
          })
          .catch((err) => {
            turn?.diag.record({
              code: 'elicitation_error',
              method,
              label: 'MCP 授权处理异常',
              detail: err instanceof Error ? err.message : String(err),
            });
            rpc.respond(id, { action: 'cancel', content: null, _meta: null });
          });
        return;
      }

      if (method === 'item/tool/requestUserInput') {
        const { questionIds, questions } = mapUserInputQuestions(params);
        if (turn?.interaction && questions.length > 0) {
          void turn.interaction
            .askUser(
              {
                title: questions[0]?.question,
                questions,
              },
              turn.signal,
            )
            .then((selections) => {
              const answers: Record<string, { answers: string[] }> = {};
              questionIds.forEach((qid, idx) => {
                answers[qid] = { answers: Array.isArray(selections[idx]) ? selections[idx] : [] };
              });
              turn.diag.record({
                code: 'user_input_answered',
                method,
                label: '已收到用户选择',
                status: 'done',
              });
              rpc.respond(id, { answers });
            })
            .catch((err) => {
              turn.diag.record({
                code: 'user_input_failed',
                method,
                label: '等待用户输入失败',
                detail: err instanceof Error ? err.message : String(err),
              });
              rpc.respond(id, { answers: {} });
            });
          return;
        }
        turn?.diag.record({
          code: 'user_input_unavailable',
          method,
          label: '需要用户输入但无交互通道',
          detail: questions.map((q) => q.question).join(' / ') || 'item/tool/requestUserInput',
        });
        rpc.respond(id, { answers: {} });
        return;
      }

      turn?.diag.record({
        code: 'unsupported_rpc_request',
        method,
        label: `未支持的 Codex 服务端请求 (${method})`,
        detail: '当前适配器未实现该双向 RPC 方法，已返回失败',
      });
      rpc.respond(id, { contentItems: [], success: false });
    },
    onNotification(method, params) {
      const turn = activeTurn;
      if (!turn) return;
      turn.onActivity?.();
      if (activeThreadId && typeof params.threadId === 'string' && params.threadId !== activeThreadId) {
        return;
      }
      if (method === 'item/started' || method === 'item/updated' || method === 'item/completed') {
        const item = params.item;
        if (!item || typeof item !== 'object') return;
        if (item.type === 'reasoning') {
          const id = String(item.id || 'reasoning');
          const rawReasoning = Array.isArray(item.summary)
            ? item.summary.filter((s: unknown): s is string => typeof s === 'string').join('\n')
            : typeof item.summary === 'string'
              ? item.summary
              : typeof item.text === 'string'
                ? item.text
                : '';
          if (rawReasoning) {
            turn.reasoningBuffers.set(id, rawReasoning);
          }
          const combined = turn.reasoningBuffers.get(id) ?? rawReasoning;
          const headline = extractThoughtHeadline(combined);
          const narId = `thought:${id}`;
          const status = method === 'item/completed' ? 'done' : 'running';
          const prev = turn.narrative.get(narId);
          if (headline) {
            turn.reasoningHeadlines.set(id, headline);
            if (!prev) settleRunningThoughts(turn, narId);
            if (prev?.text !== headline || prev?.status !== status) {
              turn.narrative.set(narId, { id: narId, kind: 'thought', text: headline, status });
              emitTurnProgress(turn);
            }
          } else if (method === 'item/completed' && prev && prev.status === 'running') {
            turn.narrative.set(narId, { ...prev, status: 'done' });
            emitTurnProgress(turn);
          }
          return;
        }
        if (item.type === 'agentMessage') {
          const id = String(item.id || 'msg');
          if (method === 'item/completed') {
            const text = typeof item.text === 'string' ? item.text : (turn.itemText.get(id) ?? '');
            const trimmed = text.trim();
            if (trimmed) {
              turn.lastNonEmptyText = trimmed;
            }
            if (item.phase && item.phase !== 'final_answer') {
              // Explicit commentary: move into narrative rail and never keep in final prose buffer.
              turn.commentaryItemIds.add(id);
              turn.itemText.delete(id);
              const headline = extractThoughtHeadline(trimmed);
              if (headline) {
                const narId = `commentary:${id}`;
                settleRunningThoughts(turn, narId);
                turn.narrative.set(narId, { id: narId, kind: 'thought', text: headline, status: 'done' });
                emitTurnProgress(turn);
              }
            } else if (item.phase === 'final_answer' && typeof item.text === 'string') {
              turn.finalText = item.text;
              turn.itemText.delete(id);
            } else if (typeof item.text === 'string' && !turn.commentaryItemIds.has(id)) {
              turn.itemText.set(id, item.text);
            }
          }
          return;
        }
        if (
          item.type === 'commandExecution' ||
          item.type === 'fileChange' ||
          item.type === 'mcpToolCall' ||
          item.type === 'webSearch' ||
          item.type === 'toolCall'
        ) {
          promoteBufferedProseToCommentary(turn);
          const id = String(item.id || item.type);
          const kind =
            item.type === 'commandExecution'
              ? 'shell'
              : item.type === 'fileChange'
                ? 'edit'
                : item.type === 'webSearch'
                  ? 'web'
                  : 'tool';
          let label: string;
          let detail: string | undefined;
          if (item.type === 'commandExecution') {
            const rawCmd =
              typeof item.command === 'string'
                ? item.command
                : Array.isArray(item.command)
                  ? item.command.join(' ')
                  : String(item.command || '');
            label = summarizeShellCommand(rawCmd) || rawCmd.replace(/\s+/g, ' ').trim() || item.type;
            detail = rawCmd.trim() ? rawCmd : undefined;
          } else {
            label = String(item.command || item.tool || item.type);
          }
          const status =
            item.status === 'failed' || (typeof item.exitCode === 'number' && item.exitCode !== 0)
              ? 'failed'
              : method === 'item/completed'
                ? 'done'
                : 'running';
          if (status === 'running' || !turn.steps.has(id)) {
            settleRunningThoughts(turn);
          }
          turn.steps.set(id, detail ? { id, kind, label, status, detail } : { id, kind, label, status });
          emitTurnProgress(turn);
        }
        return;
      }
      if (method === 'item/reasoning/summaryTextDelta') {
        const id = String(params.itemId || params.id || 'reasoning');
        const delta =
          typeof params.delta === 'string'
            ? params.delta
            : typeof params.text === 'string'
              ? params.text
              : '';
        if (!delta) return;
        const nextBuf = (turn.reasoningBuffers.get(id) ?? '') + delta;
        turn.reasoningBuffers.set(id, nextBuf);
        const headline = extractThoughtHeadline(nextBuf);
        if (headline && headline !== turn.reasoningHeadlines.get(id)) {
          turn.reasoningHeadlines.set(id, headline);
          const narId = `thought:${id}`;
          if (!turn.narrative.has(narId)) settleRunningThoughts(turn, narId);
          turn.narrative.set(narId, { id: narId, kind: 'thought', text: headline, status: 'running' });
          emitTurnProgress(turn);
        }
        return;
      }
      if (method === 'turn/plan/updated') {
        const rawPlan = Array.isArray(params.plan) ? params.plan : [];
        let changed = false;
        for (let i = 0; i < rawPlan.length; i += 1) {
          const entry = rawPlan[i];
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
          const rawText = String(entry.step || entry.title || entry.text || '').trim();
          if (!rawText) continue;
          const text = rawText.replace(/\s+/g, ' ').trim();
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
      if (method === 'item/agentMessage/delta') {
        const id = String(params.itemId || 'msg');
        if (!turn.commentaryItemIds.has(id)) {
          const nextText = (turn.itemText.get(id) ?? '') + String(params.delta ?? '');
          turn.itemText.set(id, nextText);
          if (nextText.trim()) turn.lastNonEmptyText = nextText.trim();
        }
        return;
      }
      if (method === 'thread/tokenUsage/updated') {
        const tu = params?.tokenUsage;
        if (tu && typeof tu === 'object') {
          const total = tu.total && typeof tu.total === 'object' ? tu.total : null;
          const last = tu.last && typeof tu.last === 'object' ? tu.last : null;
          const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);
          const cw = num(tu.modelContextWindow);
          const src = total ?? last;
          if (src) {
            const parsed: CodexUsageTotals = {
              inputTokens: num(src.inputTokens ?? src.input_tokens),
              cachedInputTokens: num(src.cachedInputTokens ?? src.cached_input_tokens),
              outputTokens: num(src.outputTokens ?? src.output_tokens),
              reasoningOutputTokens: num(src.reasoningOutputTokens ?? src.reasoning_output_tokens),
              totalTokens: num(src.totalTokens ?? src.total_tokens),
              ...(cw > 0 ? { contextWindowTokens: cw } : {}),
              ...(last ? { lastInputTokens: num(last.inputTokens ?? last.input_tokens) } : {}),
            };
            if (total) lastThreadUsageTotals = parsed;
            turn.usageLatest = parsed;
            turn.usageSteps += 1;
          }
        }
        return;
      }
      if (method === 'turn/completed' || method === 'turn/failed') {
        const turnInfo = params.turn;
        const turnStatus = String(turnInfo?.status || '').toLowerCase();
        if (turnStatus === 'interrupted' || turnStatus === 'cancelled' || turn.cancelled) {
          turn.cancelled = true;
        } else if (method === 'turn/failed' || turnStatus === 'failed' || turnInfo?.error) {
          turn.turnError = String(
            turnInfo?.error?.message || turnInfo?.error || params.error?.message || params.error || 'Codex App turn failed',
          );
        }
        steeringOpen = false;
        activeTurnId = undefined;
        turn.resolve();
      }
    },
  });

  const close = () => {
    if (closed) return;
    closed = true;
    steeringOpen = false;
    activeTurnId = undefined;
    lifecycle.abort(new Error('Session closed'));
    rpc.close();
    try {
      stdin.end();
    } catch {
      // ignore
    }
  };

  const steerDetailed = async (text: string): Promise<CodexAppSteerResult> => {
    if (closed) return { accepted: false, reason: 'closed' };
    if (!steeringOpen || !activeThreadId || !activeTurnId) {
      return { accepted: false, reason: 'window_closed' };
    }
    const threadId = activeThreadId;
    const targetTurnId = activeTurnId;
    const input = [{ type: 'text', text }];
    try {
      await rpc.request(
        'turn/steer',
        {
          threadId,
          expectedTurnId: targetTurnId,
          input,
        },
        10_000,
      );
      return { accepted: true };
    } catch (firstErr) {
      if (closed || !steeringOpen || activeTurnId !== targetTurnId) {
        return {
          accepted: false,
          reason: 'window_closed',
          error: firstErr instanceof Error ? firstErr.message : String(firstErr),
        };
      }
      if (isExpectedTurnIdSchemaError(firstErr)) {
        try {
          await rpc.request(
            'turn/steer',
            {
              threadId,
              turnId: targetTurnId,
              input,
            },
            10_000,
          );
          return { accepted: true };
        } catch (fallbackErr) {
          const fallbackMsg = fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr);
          return {
            accepted: false,
            reason: !steeringOpen || closed ? 'window_closed' : 'rpc_error',
            error: fallbackMsg,
          };
        }
      }
      return {
        accepted: false,
        reason: 'rpc_error',
        error: firstErr instanceof Error ? firstErr.message : String(firstErr),
      };
    }
  };

  const cancel = async (reason?: string): Promise<boolean> => {
    const turn = activeTurn;
    if (closed || !turn || !activeThreadId || !activeTurnId) return false;
    steeringOpen = false;
    turn.cancelled = true;
    turn.cancelReason = reason || 'Turn cancelled by user';
    try {
      await rpc.request(
        'turn/interrupt',
        { threadId: activeThreadId, turnId: activeTurnId },
        10_000,
      );
      return true;
    } catch {
      return false;
    }
  };

  return {
    capabilities: { liveSteer: true, cancel: true },
    get activeThreadId() {
      return activeThreadId;
    },
    get isClosed() {
      return closed;
    },
    steerDetailed,
    async steer(text: string) {
      return (await steerDetailed(text)).accepted;
    },
    cancel,
    async runTurn({ prompt, session, runtime: turnRuntime, signal, progress, onDiagnostic, interaction, onActivity }): Promise<PersistentSessionTurnResult> {
      if (closed) throw new Error('Codex App session is closed');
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
      const runtime = turnRuntime ?? agent.runtime;
      activeTurn = {
        steps,
        narrative,
        reasoningBuffers: new Map<string, string>(),
        reasoningHeadlines: new Map<string, string>(),
        itemText: new Map<string, string>(),
        commentaryItemIds: new Set<string>(),
        finalText: '',
        lastNonEmptyText: '',
        turnStartedAt: Date.now(),
        turnModel: runtime?.model,
        usageBaseline: session && session === activeThreadId ? lastThreadUsageTotals : null,
        usageLatest: null,
        usageSteps: 0,
        cancelled: false,
        signal,
        progress,
        onDiagnostic,
        interaction,
        onActivity,
        diag,
        resolve: resolveTurn,
        reject: rejectTurn,
      };

      const onAbort = () => {
        steeringOpen = false;
        activeTurnId = undefined;
        rejectTurn(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));
      };
      signal.addEventListener('abort', onAbort, { once: true });

      try {
        if (!initialized) {
          await rpc.request(
            'initialize',
            {
              clientInfo: { name: 'bubai', version: '1' },
              capabilities: { experimentalApi: true },
            },
            30_000,
          );
          rpc.notify('initialized');
          initialized = true;
        }

        const runtime = turnRuntime ?? agent.runtime;
        const threadConfig: Record<string, unknown> = {
          shell_environment_policy: { inherit: 'all' },
          ...(runtime?.reasoningEffort ? { model_reasoning_effort: runtime.reasoningEffort } : {}),
        };
        const threadOverrides = {
          ...(runtime?.model ? { model: runtime.model } : {}),
          ...(runtime?.serviceTier ? { serviceTier: runtime.serviceTier } : {}),
          ...(chromeClientPath
            ? { developerInstructions: codexChromeDeveloperInstructions(chromeClientPath) }
            : {}),
        };

        let threadId = session;
        if (threadId && threadId === activeThreadId) {
          // Reuse already-warm thread in this persistent codex app-server process!
        } else if (threadId) {
          await rpc.request(
            'thread/resume',
            {
              threadId,
              cwd: agent.workingDir,
              approvalPolicy: 'never',
              sandbox,
              ...threadOverrides,
              config: threadConfig,
            },
            30_000,
          );
          activeThreadId = threadId;
        } else {
          const started = await rpc.request(
            'thread/start',
            {
              cwd: agent.workingDir,
              approvalPolicy: 'never',
              sandbox,
              ...threadOverrides,
              config: threadConfig,
            },
            30_000,
          );
          threadId = started?.thread?.id || started?.threadId;
          if (!threadId) throw new Error('codex-app thread/start returned no threadId');
          activeThreadId = threadId;
        }

        const turnStarted = await rpc.request(
          'turn/start',
          {
            threadId,
            input: [{ type: 'text', text: prompt }],
            ...(runtime?.model ? { model: runtime.model } : {}),
            ...(runtime?.reasoningEffort ? { effort: runtime.reasoningEffort } : {}),
            ...(runtime?.serviceTier ? { serviceTier: runtime.serviceTier } : {}),
          },
          30_000,
        );
        const resolvedTurnId =
          typeof turnStarted?.turnId === 'string'
            ? turnStarted.turnId
            : typeof turnStarted?.turn?.id === 'string'
              ? turnStarted.turn.id
              : undefined;
        if (resolvedTurnId && !settled && !closed && !signal.aborted) {
          activeTurnId = resolvedTurnId;
          steeringOpen = true;
        }

        await turnDone;
        if (activeTurn.cancelled) {
          return {
            content: activeTurn.cancelReason || 'Turn cancelled by user',
            sessionId: threadId,
            cancelled: true,
          };
        }
        if (activeTurn.turnError) throw new Error(activeTurn.turnError);
        const postToolText = [...activeTurn.itemText.values()]
          .map((s) => s.trim())
          .filter(Boolean)
          .join('\n\n');
        const reply = (activeTurn.finalText.trim() || postToolText || activeTurn.lastNonEmptyText).trim();
        if (!reply) throw new Error('codex-app returned no final reply');
        let usage: TurnUsageSnapshot | undefined;
        if (activeTurn.usageLatest) {
          const cur = activeTurn.usageLatest;
          const base = activeTurn.usageBaseline;
          const deltaInput = base ? Math.max(0, cur.inputTokens - base.inputTokens) : cur.inputTokens;
          const deltaCached = base ? Math.max(0, cur.cachedInputTokens - base.cachedInputTokens) : cur.cachedInputTokens;
          const deltaOutput = base ? Math.max(0, cur.outputTokens - base.outputTokens) : cur.outputTokens;
          const deltaReasoning = base
            ? Math.max(0, cur.reasoningOutputTokens - base.reasoningOutputTokens)
            : cur.reasoningOutputTokens;
          const uncachedInputTokens = Math.max(0, deltaInput - deltaCached);
          const totalTokens = uncachedInputTokens + deltaCached + deltaOutput;
          const cw = cur.contextWindowTokens;
          const promptSize = cur.lastInputTokens ?? deltaInput;
          usage = sanitizeTurnUsage({
            v: 1,
            provider: 'openai',
            model: activeTurn.turnModel || 'codex',
            totalTokens,
            uncachedInputTokens,
            cacheReadTokens: deltaCached,
            outputTokens: deltaOutput,
            ...(deltaReasoning > 0 ? { reasoningTokens: deltaReasoning } : {}),
            durationMs: Math.max(1, Date.now() - activeTurn.turnStartedAt),
            ...(cw && cw > 0
              ? {
                  contextWindowTokens: cw,
                  contextUsageRate: Math.min(1, promptSize / cw),
                }
              : {}),
            ...(activeTurn.usageSteps > 0 ? { llmCalls: activeTurn.usageSteps } : {}),
            source: 'cli_stream',
          });
        }
        return { content: reply, sessionId: threadId, ...(usage ? { usage } : {}) };
      } finally {
        signal.removeEventListener('abort', onAbort);
        steeringOpen = false;
        activeTurn = null;
        activeTurnId = undefined;
      }
    },
    close,
  };
}

export const codexApp: CliAdapter = {
  args: () => ['app-server', '--listen', 'stdio://'],
  parse: () => ({}),
  async run({ agent, prompt, session, stdin, stdout, signal, progress, onDiagnostic, interaction }) {
    const persistent = createCodexAppSession(agent, stdin, stdout);
    try {
      return await persistent.runTurn({ prompt, session, signal, progress, onDiagnostic, interaction });
    } finally {
      persistent.close();
    }
  },
};
