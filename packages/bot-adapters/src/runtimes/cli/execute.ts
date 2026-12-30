import { accumulateTurnUsage, sanitizeTurnUsage, type TurnUsageSnapshot } from '@bubai/chat-client';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import {
  extractThoughtFullText,
  extractThoughtHeadline,
  normalizeProgressSnapshot,
  type AgentProgressNarrativeItem,
  type AgentProgressStep,
} from '../../core/progress/index.js';
import type {
  CliAgent,
  CliDiagnosticEvent,
  CliExecutionOptions,
  CliInteractionBridge,
  CliProgress,
  CliUserQuestion,
} from './types.js';
import { validateDirectRuntime } from './options.js';
import type { CliFiles } from './attachments.js';
import { codexSpawnOptions } from './adapters/codex.js';
import { cliExecutable, createCliAdapter } from './adapters/registry.js';
import { DirectSessionPool, isPersistentSessionsEnabled, isPoolableCliId } from './session-pool.js';

export { initialCliInstructions, type CliFiles } from './attachments.js';
export { buildHydrationPrompt } from './hydration.js';
export * from './adapters/registry.js';
export { superviseDirectCli } from './worker.js';
export {
  DELEGATE_VISIBILITIES,
  directRuntimeValues,
  isDirectEnvKey,
  isDirectLocalEnvKey,
  isValidWorktreeBaseRef,
  RESPONSE_STYLES,
  sanitizeDirectRuntimeForLoad,
  validateDirectRuntime,
  WORKSPACE_MODES,
  type BrowserCapabilityMode,
  type DelegateVisibility,
  type DirectCapabilities,
  type DirectFallbackRuntime,
  type DirectRuntimeOptions,
  type ResponseStyle,
  type SanitizedDirectRuntimeResult,
  type WorkspaceMode,
} from './options.js';
export {
  detectGitRepoRoot,
  isWorktreeDirty,
  listManagedWorktrees,
  pruneManagedWorktrees,
  resolveTurnWorkspace,
  WorkspaceTracker,
  worktreesIndexPath,
  type GitRepoInfo,
  type ManagedWorktreeRecord,
  type ManagedWorktreeStatus,
  type PruneManagedWorktreesOptions,
  type PruneManagedWorktreesResult,
  type ResolvedTurnWorkspace,
  type ResolveTurnWorkspaceParams,
} from './worktree.js';
export {
  DirectSessionPool,
  isPersistentSessionsEnabled,
  isPoolableCliId,
  type DirectSessionPoolFsOps,
  type DirectSessionPoolOptions,
} from './session-pool.js';
export {
  getCliPersistentCapabilities,
  supportsCliReadOnlySidecar,
  isAntigravityAcpEnabled,
  isClaudeStreamEnabled,
  isPersistentSessionUnsupportedError,
  isPiRpcEnabled,
  PersistentSessionUnsupportedError,
  type CliPersistentCapabilities,
  type PersistentRuntimeSession,
  type PersistentSessionCapabilities,
  type PersistentSessionSteerResult,
  type PersistentSessionTurnInput,
  type PersistentSessionTurnResult,
} from './session-contract.js';
export { supportedCliIds } from './types.js';
export type {
  CliAdapter,
  CliAgent,
  CliDiagnosticEvent,
  CliExecutionOptions,
  CliId,
  CliInteractionBridge,
  CliProgress,
  CliUserQuestion,
  CliUserQuestionOption,
  PermissionMode,
  StreamEvent,
  ToolHydrationSpec,
  TurnMode,
} from './types.js';

const STDERR_TAIL_BYTES = 16_000;

export function isMissingCliSession(_agent: CliAgent, error: unknown) {
  return error instanceof Error &&
    /(no conversation found with session id|(?:session|thread|rollout|conversation)[^\n]{0,100}(?:not found|does not exist)|no rollout found for thread)/i.test(error.message);
}

export function isBusyCliSession(_agent: CliAgent, error: unknown) {
  return error instanceof Error &&
    /(?:thread|session)[^\n]{0,100}already has an active writer/i.test(error.message);
}

const QUOTA_OR_RATE_LIMIT_RE =
  /(?:you(?:'ve| have)\s+hit\s+your\s+(?:usage|weekly|daily|monthly|rate)\s+limit|usage\s+limit\s+(?:reached|exceeded)|(?:weekly|daily|monthly|individual)\s+(?:quota|usage\s+limit)\s+(?:reached|exceeded|exhausted)|quota\s+(?:exceeded|exhausted|reached|limit)|insufficient_quota|rate[\s_-]*limit(?:ed|\s+exceeded|\s+reached)?|too\s+many\s+requests|\bhttp\s*429\b|\bstatus(?:\s*code)?\s*[:=]?\s*429\b|resource_exhausted|billing\s+hard\s+limit|credit\s+balance\s+is\s+too\s+low)/i;

export function isQuotaOrRateLimitError(error: unknown): boolean {
  if (!error) return false;
  if (error instanceof Error && error.name === 'AbortError') return false;
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  if (!message) return false;
  return QUOTA_OR_RATE_LIMIT_RE.test(message);
}

const ACCOUNT_VERIFICATION_RE =
  /(?:verification\s+required|verify\s+your\s+account\s+to\s+continue)/i;

export function isAccountVerificationError(error: unknown): boolean {
  if (!error) return false;
  if (error instanceof Error && error.name === 'AbortError') return false;
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  if (!message) return false;
  return ACCOUNT_VERIFICATION_RE.test(message);
}

interface DirectTurnWorkerRequest {
  type?: 'start';
  agent: CliAgent;
  prompt: string;
  session?: string;
  files?: CliFiles;
  workerCommand?: readonly string[];
  turnEnv?: Record<string, string>;
  hasInteraction?: boolean;
  activityThrottleMs?: number;
}

type DirectTurnHostToWorkerMessage =
  | DirectTurnWorkerRequest
  | { type: 'ask_permission_result'; requestId: string; decision?: 'allow_once' | 'reject'; error?: string }
  | { type: 'ask_user_result'; requestId: string; selections?: string[][]; error?: string };

type DirectTurnWorkerMessage =
  | { type: 'progress'; snapshot: Parameters<CliProgress>[0] }
  | { type: 'diagnostic'; event: CliDiagnosticEvent }
  | { type: 'ask_permission'; requestId: string; question: string; detail?: string }
  | { type: 'ask_user'; requestId: string; title?: string; prompt?: string; questions: CliUserQuestion[] }
  | { type: 'activity' }
  | { type: 'result'; result: { content: string; sessionId?: string; usage?: TurnUsageSnapshot } }
  | { type: 'error'; message: string };

async function executeCliViaTurnWorker(
  agent: CliAgent,
  prompt: string,
  session: string | undefined,
  signal: AbortSignal,
  progress: CliProgress,
  files: CliFiles | undefined,
  options: CliExecutionOptions,
): Promise<{ content: string; sessionId?: string; usage?: TurnUsageSnapshot }> {
  signal.throwIfAborted();
  const child = spawn(process.execPath, [...options.turnWorkerCommand!], {
    cwd: agent.workingDir,
    env: process.env,
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  let stderr = '';
  child.stderr!.setEncoding('utf8').on('data', (data) => {
    stderr = (stderr + data).slice(-STDERR_TAIL_BYTES);
    options.onActivity?.();
  });
  const abort = () => {
    if (child.connected) child.disconnect();
  };
  signal.addEventListener('abort', abort, { once: true });

  return await new Promise<{ content: string; sessionId?: string; usage?: TurnUsageSnapshot }>((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', abort);
      abort();
      fn();
    };
    const sendReply = (msg: DirectTurnHostToWorkerMessage) => {
      if (settled || !child.connected) return;
      child.send(msg, () => {});
    };

    child.on('message', (msg: DirectTurnWorkerMessage) => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'activity') {
        options.onActivity?.();
        return;
      }
      if (msg.type === 'diagnostic') {
        options.onActivity?.();
        options.onDiagnostic?.(msg.event);
        return;
      }
      if (msg.type === 'progress') {
        options.onActivity?.();
        void Promise.resolve(progress(msg.snapshot)).catch(() => {});
        return;
      }
      if (msg.type === 'ask_permission') {
        options.onActivity?.();
        if (!options.interaction) {
          sendReply({ type: 'ask_permission_result', requestId: msg.requestId, decision: 'reject' });
          return;
        }
        void options.interaction
          .askPermission({ question: msg.question, detail: msg.detail }, signal)
          .then((decision) => sendReply({ type: 'ask_permission_result', requestId: msg.requestId, decision }))
          .catch((err) =>
            sendReply({
              type: 'ask_permission_result',
              requestId: msg.requestId,
              error: err instanceof Error ? err.message : String(err),
            }),
          );
        return;
      }
      if (msg.type === 'ask_user') {
        options.onActivity?.();
        if (!options.interaction) {
          sendReply({ type: 'ask_user_result', requestId: msg.requestId, error: 'No interaction bridge' });
          return;
        }
        void options.interaction
          .askUser({ title: msg.title, prompt: msg.prompt, questions: msg.questions }, signal)
          .then((selections) => sendReply({ type: 'ask_user_result', requestId: msg.requestId, selections }))
          .catch((err) =>
            sendReply({
              type: 'ask_user_result',
              requestId: msg.requestId,
              error: err instanceof Error ? err.message : String(err),
            }),
          );
        return;
      }
      if (msg.type === 'result') {
        finish(() => resolve(msg.result));
        return;
      }
      if (msg.type === 'error') {
        finish(() => reject(new Error(msg.message)));
      }
    });
    child.once('error', (err) => finish(() => reject(err)));
    child.once('exit', (code) => {
      if (settled) return;
      if (signal.aborted) {
        finish(() => reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted')));
        return;
      }
      finish(() => reject(new Error(stderr.trim() || `Direct turn worker exited with code ${code}`)));
    });
    const payload: DirectTurnWorkerRequest = {
      type: 'start',
      agent,
      prompt,
      session,
      files,
      workerCommand: options.workerCommand,
      turnEnv: options.turnEnv,
      hasInteraction: Boolean(options.interaction),
      ...(options.activityThrottleMs !== undefined
        ? { activityThrottleMs: options.activityThrottleMs }
        : {}),
    };
    child.send(payload, (err) => {
      if (err) finish(() => reject(err));
    });
  });
}

export function runDirectTurnWorker() {
  if (!process.connected || !process.send) {
    throw new Error('Invalid internal Direct turn worker');
  }
  const controller = new AbortController();
  const abort = () => controller.abort(new Error('Aborted'));
  process.once('disconnect', abort);
  process.once('SIGTERM', abort);

  const send = (msg: DirectTurnWorkerMessage) =>
    new Promise<void>((resolve) => {
      if (!process.connected || !process.send) {
        resolve();
        return;
      }
      process.send(msg, () => resolve());
    });

  const pendingPermissions = new Map<
    string,
    { resolve: (decision: 'allow_once' | 'reject') => void; reject: (err: Error) => void }
  >();
  const pendingUserAsks = new Map<
    string,
    { resolve: (selections: string[][]) => void; reject: (err: Error) => void }
  >();

  let started = false;
  process.on('message', (raw: unknown) => {
    const msg = raw as DirectTurnHostToWorkerMessage | null;
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'ask_permission_result') {
      const entry = pendingPermissions.get(msg.requestId);
      if (!entry) return;
      pendingPermissions.delete(msg.requestId);
      if (msg.error) entry.reject(new Error(msg.error));
      else entry.resolve(msg.decision === 'allow_once' ? 'allow_once' : 'reject');
      return;
    }

    if (msg.type === 'ask_user_result') {
      const entry = pendingUserAsks.get(msg.requestId);
      if (!entry) return;
      pendingUserAsks.delete(msg.requestId);
      if (msg.error) entry.reject(new Error(msg.error));
      else entry.resolve(Array.isArray(msg.selections) ? msg.selections : []);
      return;
    }

    if (started) return;
    started = true;

    const req = msg as DirectTurnWorkerRequest;
    if (!req.agent || typeof req.prompt !== 'string') {
      void send({ type: 'error', message: 'Invalid Direct turn request' }).finally(() => process.exit(1));
      return;
    }

    const activityThrottleMs =
      typeof req.activityThrottleMs === 'number' &&
      Number.isFinite(req.activityThrottleMs) &&
      req.activityThrottleMs >= 50
        ? Math.floor(req.activityThrottleMs)
        : 5_000;
    let lastActivitySentAt = 0;
    const reportActivity = () => {
      const now = Date.now();
      if (now - lastActivitySentAt < activityThrottleMs) return;
      lastActivitySentAt = now;
      void send({ type: 'activity' });
    };

    const interaction: CliInteractionBridge | undefined = req.hasInteraction
      ? {
          askPermission({ question, detail }, signal) {
            signal.throwIfAborted();
            const requestId = randomUUID();
            return new Promise<'allow_once' | 'reject'>((resolve, reject) => {
              const onAbort = () => {
                pendingPermissions.delete(requestId);
                reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));
              };
              signal.addEventListener('abort', onAbort, { once: true });
              pendingPermissions.set(requestId, {
                resolve: (decision) => {
                  signal.removeEventListener('abort', onAbort);
                  resolve(decision);
                },
                reject: (err) => {
                  signal.removeEventListener('abort', onAbort);
                  reject(err);
                },
              });
              void send({ type: 'ask_permission', requestId, question, detail });
            });
          },
          askUser({ title, prompt, questions }, signal) {
            signal.throwIfAborted();
            const requestId = randomUUID();
            return new Promise<string[][]>((resolve, reject) => {
              const onAbort = () => {
                pendingUserAsks.delete(requestId);
                reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));
              };
              signal.addEventListener('abort', onAbort, { once: true });
              pendingUserAsks.set(requestId, {
                resolve: (selections) => {
                  signal.removeEventListener('abort', onAbort);
                  resolve(selections);
                },
                reject: (err) => {
                  signal.removeEventListener('abort', onAbort);
                  reject(err);
                },
              });
              void send({ type: 'ask_user', requestId, title, prompt, questions });
            });
          },
        }
      : undefined;

    void executeCli(
      req.agent,
      req.prompt,
      req.session,
      controller.signal,
      (snapshot) => {
        lastActivitySentAt = Date.now();
        return send({ type: 'progress', snapshot });
      },
      req.files,
      {
        workerCommand: req.workerCommand,
        turnEnv: req.turnEnv,
        onActivity: reportActivity,
        onDiagnostic: (event) => {
          lastActivitySentAt = Date.now();
          void send({ type: 'diagnostic', event });
        },
        interaction,
      },
    )
      .then(async (result) => {
        await send({ type: 'result', result });
        process.exit(0);
      })
      .catch(async (err) => {
        const message = err instanceof Error ? err.message : String(err);
        await send({ type: 'error', message });
        process.exit(1);
      });
  });
}

export async function executeCli(
  agent: CliAgent,
  prompt: string,
  session: string | undefined,
  signal: AbortSignal,
  progress: CliProgress,
  files?: CliFiles,
  options: CliExecutionOptions = {},
): Promise<import('./types.js').CliRunResult> {
  if (
    options.sessionPool &&
    options.sessionPoolKey &&
    isPoolableCliId(agent.cliId) &&
    isPersistentSessionsEnabled()
  ) {
    const pooledResult = await options.sessionPool.runTurn({
      key: options.sessionPoolKey,
      agent,
      prompt,
      session,
      signal,
      progress,
      files,
      options,
    });
    if (pooledResult !== undefined) {
      return pooledResult;
    }
    // Pool key was busy (e.g. parallel turn mode) or output link unavailable; fall through to one-shot execution.
  }

  if (options.turnWorkerCommand?.length) {
    return executeCliViaTurnWorker(agent, prompt, session, signal, progress, files, options);
  }
  signal.throwIfAborted();
  validateDirectRuntime(agent.cliId, agent.runtime);
  const adapter = createCliAdapter(agent.cliId);
  const promptMode = adapter.promptMode ?? 'stdin';
  const outputMode = adapter.outputMode ?? 'json-stream';
  const args = adapter.args(agent.permissionMode, session, promptMode === 'arg' ? prompt : undefined, agent.runtime);
  const workerCommand = options.workerCommand ?? [
    fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? './worker-entry.ts' : './worker-entry.js', import.meta.url)),
  ];
  const env = { ...process.env };
  for (const key of [
    'BUBAI_TOKEN',
    'BUBAI_BOT_TOKEN',
    'BOTMUX_TOKEN',
    'BUBAI_LLM_API_KEY',
    'BUBAI_POST_TOKEN',
    'BUBAI_IPC_SOCKET',
    'BUBAI_TURN_CONTEXT_FILE',
  ]) delete env[key];
  if (files) {
    env.BUBAI_OUTPUT_DIR = files.output;
    env.BUBAI_INPUT_FILES = JSON.stringify(files.inputs);
  }
  if (options.turnEnv) {
    Object.assign(env, options.turnEnv);
  }
  const executable = agent.executable ?? cliExecutable(agent.cliId);
  const cliEnv = agent.runtime?.env;
  const withEnv = cliEnv && Object.keys(cliEnv).length > 0;
  const spawnOptions = agent.cliId === 'codex' || agent.cliId === 'codex-app'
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
    // Keep per-bot values out of argv and out of the Node supervisor's own environment.
    child.send({ runtimeEnv: cliEnv }, error => { if (error && child.connected) child.disconnect(); });
  }
  const exit = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    // stdout is drained below. Node may omit 'close' after the parent disconnects IPC.
    child.once('exit', resolve);
  });
  void exit.catch(() => {});
  let stderr = '';
  child.stderr!.setEncoding('utf8').on('data', (data) => {
    stderr = (stderr + data).slice(-STDERR_TAIL_BYTES);
    options.onActivity?.();
  });
  child.stdin!.on('error', () => {});
  const abort = () => {
    if (child.connected) child.disconnect();
  };
  signal.addEventListener('abort', abort, { once: true });
  const steps = new Map<string, AgentProgressStep>();
  const narrative = new Map<string, AgentProgressNarrativeItem>();
  const settleRunningThoughts = (exceptId?: string) => {
    for (const [id, item] of narrative) {
      if (item.kind === 'thought' && item.status === 'running' && id !== exceptId) {
        narrative.set(id, { ...item, status: 'done' });
      }
    }
  };
  const diagnostics: CliDiagnosticEvent[] = [];
  const reportDiagnostic = (event: CliDiagnosticEvent) => {
    diagnostics.push(event);
    options.onDiagnostic?.(event);
  };
  let sessionId = session;
  let result: string | undefined;
  let postToolSegment: string | undefined;
  let accumulated = '';
  let fallbackText = '';
  const preToolSegments: string[] = [];
  let sawToolStep = false;
  let commentarySeq = 0;
  let error: string | undefined;
  const turnStartedAt = Date.now();
  const stepUsages: Array<Partial<TurnUsageSnapshot>> = [];
  let cumulativeUsage: Partial<TurnUsageSnapshot> | undefined;

  const promoteToCommentary = (rawText: string, addNarrative = true): boolean => {
    const trimmed = rawText.trim();
    if (!trimmed) return false;
    fallbackText = trimmed;
    if (!preToolSegments.includes(trimmed)) preToolSegments.push(trimmed);
    if (!addNarrative) return false;
    const headline = extractThoughtHeadline(trimmed);
    if (!headline) return false;
    const fullText = extractThoughtFullText(trimmed, headline);
    const id = `commentary:segment:${++commentarySeq}`;
    settleRunningThoughts(id);
    narrative.set(id, {
      id,
      kind: 'thought',
      text: headline,
      ...(fullText ? { fullText } : {}),
      status: 'done',
    });
    return true;
  };
  try {
    if (adapter.run) {
      try {
        return await adapter.run({
          agent: { ...agent, workingDir: spawnOptions.cwd },
          prompt,
          session,
          stdin: child.stdin!,
          stdout: child.stdout!,
          signal,
          progress,
          onDiagnostic: reportDiagnostic,
          interaction: options.interaction,
        });
      } catch (err) {
        signal.throwIfAborted();
        if (child.exitCode && stderr.trim()) throw new Error(stderr.trim(), { cause: err });
        const lastWarn = [...diagnostics].reverse().find((d) => d.level !== 'info');
        if (lastWarn && err instanceof Error && !err.message.includes(lastWarn.message)) {
          const wrapped = new Error(`${err.message} (${lastWarn.message})`, { cause: err });
          if ('code' in err && (err as { code?: unknown }).code !== undefined) {
            (wrapped as { code?: unknown }).code = (err as { code?: unknown }).code;
          }
          throw wrapped;
        }
        throw err;
      }
    }
    if (promptMode === 'stdin') {
      child.stdin!.end(prompt);
    } else {
      child.stdin!.end();
    }
    if (outputMode === 'text') {
      for await (const chunk of child.stdout!.setEncoding('utf8')) {
        options.onActivity?.();
        accumulated += chunk;
      }
    } else {
      for await (const line of createInterface({ input: child.stdout!, crlfDelay: Infinity })) {
        if (!line.trim()) continue;
        options.onActivity?.();
        let parsed: Record<string, any>;
        try {
          const value = JSON.parse(line);
          if (!value || typeof value !== 'object') continue;
          parsed = value as Record<string, any>;
        } catch {
          continue;
        }
        const event = adapter.parse(parsed, agent.runtime);
        let narrativeUpdated = false;
        if (event.session) {
          sessionId = event.session;
        }
        if (event.error) error = event.error;
        if (event.usage) {
          if (event.usageMode === 'cumulative') {
            cumulativeUsage = event.usage;
          } else {
            stepUsages.push(event.usage);
          }
        }

        if (event.commentary?.trim()) {
          const alreadyHasNarrative = Boolean(event.narrative && event.narrative.length > 0);
          narrativeUpdated = promoteToCommentary(event.commentary, !alreadyHasNarrative) || narrativeUpdated;
        }

        const hasToolBoundary = Boolean(
          event.steps?.some((step) => {
            if (step.id && steps.has(step.id)) return false;
            const kind = step.kind ?? 'tool';
            return kind !== 'thought' && kind !== 'phase';
          }),
        );
        if (hasToolBoundary) {
          sawToolStep = true;
          if (result?.trim()) {
            narrativeUpdated = promoteToCommentary(result) || narrativeUpdated;
            result = undefined;
          }
          if (postToolSegment?.trim()) {
            narrativeUpdated = promoteToCommentary(postToolSegment) || narrativeUpdated;
            postToolSegment = undefined;
          }
          if (accumulated.trim()) {
            narrativeUpdated = promoteToCommentary(accumulated) || narrativeUpdated;
            accumulated = '';
          }
        }

        if (event.segmentResult !== undefined) {
          const prevTrimmed = postToolSegment?.trim() ?? '';
          const nextTrimmed = event.segmentResult.trim();
          if (!prevTrimmed) {
            postToolSegment = event.segmentResult;
          } else if (!nextTrimmed || prevTrimmed.endsWith(nextTrimmed)) {
            // Keep existing post-tool prose intact on empty/duplicate tail segments.
          } else if (nextTrimmed === prevTrimmed || nextTrimmed.startsWith(prevTrimmed)) {
            postToolSegment = event.segmentResult;
          } else {
            postToolSegment = `${prevTrimmed}\n\n${nextTrimmed}`;
          }
          if (postToolSegment?.trim()) fallbackText = postToolSegment.trim();
        }
        if (event.result !== undefined) {
          const trimmedResult = event.result.trim();
          const trimmedPostTool = postToolSegment?.trim();
          if (
            sawToolStep &&
            trimmedPostTool &&
            trimmedResult &&
            trimmedResult !== trimmedPostTool &&
            preToolSegments.some((seg) => trimmedResult.includes(seg)) &&
            trimmedResult.endsWith(trimmedPostTool)
          ) {
            result = postToolSegment;
          } else if (
            trimmedPostTool &&
            trimmedResult &&
            trimmedPostTool.length > trimmedResult.length &&
            trimmedPostTool.endsWith(trimmedResult)
          ) {
            result = postToolSegment;
          } else {
            result = event.result;
          }
          if (result && result.trim()) fallbackText = result.trim();
        }
        if (event.delta) {
          accumulated += event.delta;
          if (accumulated.trim()) fallbackText = accumulated.trim();
        }

        for (const item of event.narrative ?? []) {
          if (!item.id) continue;
          const previous = narrative.get(item.id);
          if (!previous && !item.text) continue;
          const nextKind = item.kind ?? previous?.kind ?? 'thought';
          if (nextKind === 'thought' && !previous) {
            settleRunningThoughts(item.id);
          }
          narrative.set(item.id, {
            kind: 'thought',
            text: '',
            status: 'done',
            ...previous,
            ...item,
            id: item.id,
          });
        }
        for (const step of event.steps ?? []) {
          if (!step.id) continue;
          const previous = steps.get(step.id);
          if (!previous && !step.label) continue;
          const mergedStep: AgentProgressStep = {
            kind: 'tool',
            label: 'Tool',
            status: 'running',
            ...previous,
            ...step,
            id: step.id,
          };
          if (!previous || mergedStep.status === 'running') {
            settleRunningThoughts();
          }
          steps.set(step.id, mergedStep);
        }
        if (event.steps?.length || event.narrative?.length || narrativeUpdated) {
          const snapshot = normalizeProgressSnapshot({
            steps: [...steps.values()],
            toolCount: steps.size,
            narrative: [...narrative.values()],
          });
          if (snapshot) await progress(snapshot);
        }
      }
    }
    const code = await exit;
    signal.throwIfAborted();
    if (code !== 0 || error)
      throw new Error(error || stderr.trim() || `${agent.cliId} exited with code ${code}`);
    const finalContent =
      (result && result.trim() ? result : undefined) ??
      (postToolSegment && postToolSegment.trim() ? postToolSegment : undefined) ??
      (accumulated.trim() ? accumulated : undefined) ??
      fallbackText;
    if (!finalContent.trim()) throw new Error(`${agent.cliId} returned no final reply`);
    const elapsedMs = Math.max(1, Date.now() - turnStartedAt);
    const resolvedUsage = cumulativeUsage
      ? sanitizeTurnUsage({
          ...cumulativeUsage,
          durationMs: cumulativeUsage.durationMs ?? elapsedMs,
          source: cumulativeUsage.source ?? 'cli_stream',
        })
      : accumulateTurnUsage(stepUsages, {
          durationMs: elapsedMs,
          source: 'cli_stream',
        });
    return {
      content: finalContent.trim(),
      sessionId,
      ...(resolvedUsage ? { usage: resolvedUsage } : {}),
    };
  } finally {
    abort();
    signal.removeEventListener('abort', abort);
    await exit.catch(() => {});
  }
}
