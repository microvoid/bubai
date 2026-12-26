import path from 'node:path';
import zlib from 'node:zlib';
import { turnAbortSignal } from './provider.js';
import {
  downloadEventAttachmentsToStore,
  persistOutputArtifactsToStore,
  pruneAttachmentStore,
  rewriteInlineMarkdownImageUrls,
  uploadArtifactsBestEffort,
  withTurnFiles,
  type TurnFiles,
} from './attachments.js';
import { openTurnSendLedger } from './turn-send-ledger.js';
import { clearCrossDaemonTurnActivity, readCrossDaemonTurnActivity } from './turn-activity.js';
import { setTimeout as delay } from 'node:timers/promises';
import {
  BubaiClient,
  normalizeServerUrl,
  type BotDelegateCancelPayload,
  type BotGatewayAgentDescriptor,
  type BotGatewayHandle,
  type BotTurnRequestedEvent,
  type MessageAttachment,
} from '@bubai/chat-client';
import { STATIC_SERVE_CAPABILITY } from '../../core/types.js';
import { LocalStaticServeHandler } from './static-serve.js';
import {
  hasMeaningfulStepInfo,
  isBareToolName,
  isInternalMetaTool,
  isShellWrapperCommand,
  normalizeProgressSnapshot,
  progressSnapshotEquals,
  summarizeShellCommand,
  truncateLabel,
  unwrapShellCommand,
  type AgentProgressNarrativeItem,
  type AgentProgressSnapshot,
  type AgentProgressStep,
  type AgentProgressStepStatus,
  type AgentProgressSubStep,
} from '../../core/progress/index.js';
import {
  isOwnedByAnotherLiveProcess,
  type CoalescedInboxEntry,
  type PendingTurn,
  type TurnCompletion,
  type TurnJournal,
} from './turn-journal.js';
import {
  ThreadTurnCoordinator,
  type AdmitTurnDecision,
  type FollowUpBatch,
} from './thread-coordinator.js';
import type { GatewayOptions, LocalAgentDescriptor, LocalRuntimeProvider } from './provider.js';

const NO_REPLY_SENTINEL = '[[NO_REPLY]]';

function shouldCoordinateTurn(event: BotTurnRequestedEvent): boolean {
  return Boolean(event.replyTarget.threadId || event.threadId || event.channel.kind === 'dm');
}

function isBotCredential(token?: string): boolean {
  return Boolean(token && (token.startsWith('bot_') || token.startsWith('bot-server_')));
}

export function explicitGatewayToken(options: GatewayOptions): string | undefined {
  return options.botToken || (isBotCredential(options.token) ? options.token : undefined);
}

export function isRetryable(status?: number): boolean {
  return status === undefined || status === 408 || status === 429 || status >= 500;
}

const THREAD_EXPORT_MAX_RAW_BYTES = 50 * 1024 * 1024;
const THREAD_EXPORT_MAX_COMPRESSED_BYTES = 16 * 1024 * 1024;
const THREAD_EXPORT_CHUNK_BASE64_BYTES = 512 * 1024;

/**
 * Default local idle-stall kill timeout (ms).
 * Disabled (`0`) by default — matching `agy --print-timeout 0s` and botmux — so live
 * long-running turns (native subagents, background tasks, schedules) are never killed
 * for stdout silence while their child process is alive. Server-side heartbeat timeout
 * still settles zombie turns if the daemon disconnects or crashes. Opt in explicitly via
 * `BUBAI_TURN_IDLE_TIMEOUT_MS` or `options.turnIdleTimeoutMs`.
 */
export const DEFAULT_TURN_IDLE_TIMEOUT_MS = 0;
export const DEFAULT_DRAIN_IDLE_GRACE_MS = 60_000;
export const DEFAULT_DRAIN_MAX_TIMEOUT_MS = 6 * 60 * 60_000;

function resolveTurnIdleTimeoutMs(explicitMs?: number): number {
  if (explicitMs !== undefined) return explicitMs;
  const raw = process.env.BUBAI_TURN_IDLE_TIMEOUT_MS;
  if (raw !== undefined && raw.trim() !== '') {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed === 0 ? 0 : Math.max(100, Math.floor(parsed));
  }
  return DEFAULT_TURN_IDLE_TIMEOUT_MS;
}

export function resolveDrainIdleTimeoutMs(turnIdleTimeoutMs: number): number {
  const raw = process.env.BUBAI_DRAIN_IDLE_TIMEOUT_MS;
  if (raw !== undefined && raw.trim() !== '') {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed === 0 ? 0 : Math.max(50, Math.floor(parsed));
  }
  if (Number.isFinite(turnIdleTimeoutMs) && turnIdleTimeoutMs > 0) {
    return turnIdleTimeoutMs + DEFAULT_DRAIN_IDLE_GRACE_MS;
  }
  return 0;
}

export function resolveDrainMaxTimeoutMs(): number {
  const raw = process.env.BUBAI_DRAIN_MAX_TIMEOUT_MS;
  if (raw !== undefined && raw.trim() !== '') {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed === 0 ? 0 : Math.max(50, Math.floor(parsed));
  }
  return DEFAULT_DRAIN_MAX_TIMEOUT_MS;
}

function resolveTurnHeartbeatIntervalMs(explicitMs?: number): number {
  if (explicitMs !== undefined) return explicitMs;
  const raw = process.env.BUBAI_TURN_HEARTBEAT_MS;
  if (raw !== undefined && raw.trim() !== '') {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed === 0 ? 0 : Math.max(50, Math.floor(parsed));
  }
  return 60_000;
}
export const DEFAULT_PROGRESS_THROTTLE_MS = 500;
export const DEFAULT_COMPLETE_TURN_TIMEOUT_MS = 15_000;

export function computeRetryBackoffMs(baseDelayMs: number, random: () => number = Math.random): number {
  const clampedRandom = Math.min(1, Math.max(0, random()));
  const factor = 0.75 + clampedRandom * 0.5;
  return Math.max(50, Math.round(baseDelayMs * factor));
}

export interface TurnProgressReporterOptions {
  throttleMs?: number;
  signal: AbortSignal;
  sendViaWs: (snapshot: AgentProgressSnapshot) => boolean;
  sendViaHttp: (snapshot: AgentProgressSnapshot, signal: AbortSignal) => Promise<void>;
  onSent?: (snapshot: AgentProgressSnapshot, transport: 'ws' | 'http') => void;
  now?: () => number;
}

export interface TurnProgressReporter {
  report(snapshot: AgentProgressSnapshot, progressSignal?: AbortSignal): Promise<void>;
  flush(options?: { preferHttp?: boolean }): Promise<void>;
  stop(): void;
}

/**
 * Per-turn single-flight + trailing-edge throttled progress reporter.
 * Prefers the authenticated Bot Gateway WebSocket frame when connected and
 * transparently falls back to HTTP POST when disconnected.
 */
export function createTurnProgressReporter(options: TurnProgressReporterOptions): TurnProgressReporter {
  const throttleMs =
    typeof options.throttleMs === 'number' && Number.isFinite(options.throttleMs) && options.throttleMs >= 0
      ? options.throttleMs
      : DEFAULT_PROGRESS_THROTTLE_MS;
  const getNow = options.now ?? Date.now;

  let lastSentSnapshot: AgentProgressSnapshot | undefined;
  let lastSentTransport: 'ws' | 'http' | undefined;
  let lastAttemptStartedAt = 0;
  let hasAttempted = false;
  let inFlight = false;
  let inFlightPromise: Promise<void> | null = null;
  let pendingSnapshot: AgentProgressSnapshot | undefined;
  let pendingSignal: AbortSignal | undefined;
  let trailingTimer: ReturnType<typeof setTimeout> | null = null;
  let stopped = options.signal.aborted;

  const clearTrailingTimer = () => {
    if (trailingTimer !== null) {
      clearTimeout(trailingTimer);
      trailingTimer = null;
    }
  };

  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearTrailingTimer();
    pendingSnapshot = undefined;
    pendingSignal = undefined;
    options.signal.removeEventListener('abort', stop);
  };

  options.signal.addEventListener('abort', stop, { once: true });

  const scheduleTrailing = (delayMs: number) => {
    if (stopped || options.signal.aborted || !pendingSnapshot) return;
    if (delayMs <= 0) {
      clearTrailingTimer();
      void flush();
      return;
    }
    if (trailingTimer !== null) return;
    trailingTimer = setTimeout(() => {
      trailingTimer = null;
      void flush();
    }, delayMs);
    trailingTimer.unref?.();
  };

  const flushInternal = (flushOpts?: { preferHttp?: boolean; resendLastViaHttp?: boolean }): Promise<void> => {
    if (stopped || options.signal.aborted || inFlight) return inFlightPromise ?? Promise.resolve();
    const preferHttp = Boolean(flushOpts?.preferHttp);
    let next = pendingSnapshot;
    let nextSignal = pendingSignal;
    pendingSnapshot = undefined;
    pendingSignal = undefined;
    let isResend = false;
    if (!next) {
      if (flushOpts?.resendLastViaHttp && lastSentSnapshot && lastSentTransport === 'ws') {
        next = lastSentSnapshot;
        nextSignal = undefined;
        isResend = true;
      } else {
        return Promise.resolve();
      }
    }
    if (!preferHttp && nextSignal?.aborted) return Promise.resolve();
    if (!isResend && progressSnapshotEquals(lastSentSnapshot, next) && !(preferHttp && lastSentTransport !== 'http')) {
      return Promise.resolve();
    }

    inFlight = true;
    hasAttempted = true;
    const attemptStartedAt = getNow();
    lastAttemptStartedAt = attemptStartedAt;
    const run = (async () => {
      let failed = false;
      try {
        let sentViaWs = false;
        if (!preferHttp) {
          try {
            sentViaWs = options.sendViaWs(next);
          } catch {
            sentViaWs = false;
          }
        }
        if (sentViaWs) {
          lastSentSnapshot = next;
          lastSentTransport = 'ws';
          options.onSent?.(next, 'ws');
        } else {
          const effectiveSignal = !preferHttp && nextSignal
            ? AbortSignal.any([options.signal, nextSignal])
            : options.signal;
          if (effectiveSignal.aborted) return;
          await options.sendViaHttp(next, effectiveSignal);
          lastSentSnapshot = next;
          lastSentTransport = 'http';
          options.onSent?.(next, 'http');
        }
      } catch {
        failed = true;
        /* Retry on the next snapshot. */
      } finally {
        inFlight = false;
        inFlightPromise = null;
        if (!stopped && !options.signal.aborted && pendingSnapshot) {
          if (progressSnapshotEquals(lastSentSnapshot, pendingSnapshot)) {
            pendingSnapshot = undefined;
            pendingSignal = undefined;
          } else {
            const remaining = failed
              ? throttleMs
              : Math.max(0, throttleMs - (getNow() - attemptStartedAt));
            scheduleTrailing(remaining);
          }
        }
      }
    })();
    if (inFlight) {
      inFlightPromise = run;
    }
    return run;
  };

  const flush = () => flushInternal();

  return {
    async report(snapshot: AgentProgressSnapshot, progressSignal?: AbortSignal): Promise<void> {
      if (stopped || options.signal.aborted || progressSignal?.aborted) return;
      if (pendingSnapshot && progressSnapshotEquals(pendingSnapshot, snapshot)) return;
      if (!pendingSnapshot && !inFlight && progressSnapshotEquals(lastSentSnapshot, snapshot)) return;

      pendingSnapshot = snapshot;
      pendingSignal = progressSignal;

      if (inFlight) return;

      const elapsed = hasAttempted ? getNow() - lastAttemptStartedAt : throttleMs;
      if (!hasAttempted || elapsed >= throttleMs) {
        clearTrailingTimer();
        await flush();
      } else {
        scheduleTrailing(throttleMs - elapsed);
      }
    },
    async flush(flushOpts?: { preferHttp?: boolean }): Promise<void> {
      if (stopped || options.signal.aborted) return;
      clearTrailingTimer();
      while (inFlightPromise) {
        await inFlightPromise;
      }
      if (stopped || options.signal.aborted) return;
      const preferHttp = Boolean(flushOpts?.preferHttp);
      if (pendingSnapshot) {
        await flushInternal({ preferHttp });
      } else if (preferHttp && lastSentSnapshot && lastSentTransport === 'ws') {
        await flushInternal({ preferHttp: true, resendLastViaHttp: true });
      }
    },
    stop,
  };
}

export function createIdleStallGuard(
  idleTimeoutMs: number,
  onStall: (elapsedMs: number) => void,
) {
  let active = false;
  let stalled = false;
  let lastActivityAt = Date.now();

  return {
    start(now = Date.now()) {
      active = true;
      stalled = false;
      lastActivityAt = now;
    },
    touch(now = Date.now()) {
      if (!Number.isFinite(now)) return;
      if (now > lastActivityAt) {
        lastActivityAt = now;
      }
    },
    /** Returns true if heartbeat is allowed; returns false and triggers onStall once idleTimeoutMs is exceeded. */
    checkHeartbeatAllowed(now = Date.now()): boolean {
      if (!active || !Number.isFinite(idleTimeoutMs) || idleTimeoutMs <= 0) return true;
      const elapsed = now - lastActivityAt;
      if (elapsed >= idleTimeoutMs) {
        if (!stalled) {
          stalled = true;
          onStall(elapsed);
        }
        return false;
      }
      return true;
    },
    isStalled() {
      return stalled;
    },
  };
}

export interface SubProgressEntry {
  sourceLabel: string;
  milestoneLabel?: string;
  steps: AgentProgressStep[];
  narrative?: AgentProgressNarrativeItem[];
  activeLabel?: string;
  outcome?: 'done' | 'failed' | 'cancelled';
  startedAt?: number;
  finishedAt?: number;
  resultSummary?: string;
}

export interface ExplicitProgressEntry {
  id: string;
  text: string;
  status: AgentProgressStepStatus;
}

const MAX_SUB_CHILDREN = 8;

function sanitizeCommandText(raw?: string): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.replace(/\s+/g, ' ').trim();
  if (!trimmed) return undefined;
  if (isShellWrapperCommand(trimmed)) {
    const summary = summarizeShellCommand(trimmed);
    if (summary) return summary;
    const unwrapped = unwrapShellCommand(trimmed);
    return unwrapped ? truncateLabel(unwrapped, 64) : '执行命令';
  }
  return trimmed;
}

function sanitizeSubProgressStep(step: AgentProgressStep): AgentProgressStep | undefined {
  if (step.id === 'queued') return undefined;
  const rawLabel = step.label.replace(/\s+/g, ' ').trim();
  if (!rawLabel) return undefined;
  if (step.status !== 'failed' && isInternalMetaTool(rawLabel)) return undefined;

  if (isShellWrapperCommand(rawLabel) || step.kind === 'shell') {
    const summary = summarizeShellCommand(rawLabel);
    if (summary) {
      return {
        ...step,
        label: summary,
        detail: step.detail?.trim() || rawLabel,
      };
    }
    if (isShellWrapperCommand(rawLabel)) {
      const unwrapped = unwrapShellCommand(rawLabel);
      return {
        ...step,
        label: unwrapped ? truncateLabel(unwrapped, 64) : '执行命令',
        detail: step.detail?.trim() || rawLabel,
      };
    }
  }
  return { ...step, label: rawLabel };
}

function settleChildStepStatus(
  childStatus: AgentProgressStepStatus,
  parentStatus: AgentProgressStepStatus,
): AgentProgressStepStatus {
  if (parentStatus !== 'running' && childStatus === 'running') {
    return parentStatus;
  }
  return childStatus;
}

function buildSubProgressChildren(
  entry: SubProgressEntry,
  sanitizedSteps: readonly AgentProgressStep[],
  parentStatus: AgentProgressStepStatus,
  milestoneText: string,
): AgentProgressSubStep[] | undefined {
  const narrativeChildren: AgentProgressSubStep[] = [];
  const narrativeIndexByKey = new Map<string, number>();

  for (const item of entry.narrative ?? []) {
    const label = sanitizeCommandText(item.text);
    if (!label) continue;
    const key = label.toLowerCase();
    const detail = item.resultSummary?.replace(/\s+/g, ' ').trim() || undefined;
    const child: AgentProgressSubStep = {
      id: `nar:${item.id}`,
      kind: item.kind === 'phase' ? 'phase' : 'thought',
      label,
      ...(detail && detail !== label ? { detail } : {}),
      status: settleChildStepStatus(item.status, parentStatus),
    };
    const existingIdx = narrativeIndexByKey.get(key);
    if (existingIdx !== undefined) {
      narrativeChildren[existingIdx] = child;
    } else {
      narrativeIndexByKey.set(key, narrativeChildren.length);
      narrativeChildren.push(child);
    }
  }

  const seenNarrativeLabels = new Set(narrativeIndexByKey.keys());
  const stepChildren: AgentProgressSubStep[] = [];
  let prevStepSig = '';

  for (const step of sanitizedSteps) {
    if (!hasMeaningfulStepInfo(step)) continue;
    const normalizedLabel = step.label.toLowerCase();
    if (seenNarrativeLabels.has(normalizedLabel) && step.status !== 'failed') continue;
    const detail =
      step.detail && step.detail.trim() && step.detail.trim() !== step.label
        ? step.detail.trim()
        : undefined;
    const sig = `${normalizedLabel}\0${detail ?? ''}`;
    const child: AgentProgressSubStep = {
      id: `step:${step.id}`,
      kind: step.kind,
      label: step.label,
      ...(detail ? { detail } : {}),
      status: settleChildStepStatus(step.status, parentStatus),
    };
    if (sig === prevStepSig && stepChildren.length > 0) {
      stepChildren[stepChildren.length - 1] = child;
    } else {
      stepChildren.push(child);
      prevStepSig = sig;
    }
  }

  if (narrativeChildren.length === 0 && stepChildren.length === 0) {
    return undefined;
  }

  const narBudget = Math.min(
    narrativeChildren.length,
    stepChildren.length > 0 ? Math.max(4, MAX_SUB_CHILDREN - stepChildren.length) : MAX_SUB_CHILDREN,
  );
  const selectedNarratives = narrativeChildren.slice(-narBudget);
  const stepBudget = Math.max(0, MAX_SUB_CHILDREN - selectedNarratives.length);
  const selectedSteps = stepChildren.slice(-stepBudget);
  const combined = [...selectedNarratives, ...selectedSteps];

  if (
    combined.length === 1 &&
    !combined[0]!.detail &&
    combined[0]!.status !== 'failed' &&
    combined[0]!.label === milestoneText
  ) {
    return undefined;
  }

  return combined.length > 0 ? combined : undefined;
}

function resolveSubCurrentAction(
  entry: SubProgressEntry,
  sanitizedSteps: readonly AgentProgressStep[],
  parentStatus: AgentProgressStepStatus,
  milestoneText: string,
): string | undefined {
  if (parentStatus !== 'running') return undefined;

  const narrativeItems = entry.narrative ?? [];
  const runningNarrative = [...narrativeItems]
    .reverse()
    .find((item) => item.status === 'running' && item.text.trim().length > 0);
  const runningStep = [...sanitizedSteps]
    .reverse()
    .find((step) => step.status === 'running' && hasMeaningfulStepInfo(step));
  const latestNarrative = [...narrativeItems]
    .reverse()
    .find((item) => item.text.trim().length > 0);
  const latestMeaningfulStep = [...sanitizedSteps]
    .reverse()
    .find((step) => hasMeaningfulStepInfo(step));

  const candidates = [
    runningNarrative?.text,
    runningStep?.label,
    latestNarrative?.text,
    latestMeaningfulStep?.label,
    entry.activeLabel,
  ];

  for (const raw of candidates) {
    const cleaned = sanitizeCommandText(raw);
    if (!cleaned) continue;
    if (cleaned === milestoneText) continue;
    if (isBareToolName(cleaned) || isInternalMetaTool(cleaned)) continue;
    return cleaned;
  }

  return undefined;
}

export function composeDelegatedProgressSnapshot(
  parentSnapshot: AgentProgressSnapshot | undefined,
  subProgress: ReadonlyMap<string, SubProgressEntry>,
  updatedAt = Date.now(),
  explicitProgress: readonly ExplicitProgressEntry[] = [],
): AgentProgressSnapshot | undefined {
  if (subProgress.size === 0 && explicitProgress.length === 0) return parentSnapshot;
  const mergedSteps: AgentProgressStep[] = [...(parentSnapshot?.steps ?? [])];
  const mergedNarrative: AgentProgressNarrativeItem[] = [...(parentSnapshot?.narrative ?? [])];
  let activeSubLabel: string | undefined;
  let activeExplicitLabel: string | undefined;

  for (const entry of explicitProgress) {
    mergedNarrative.push({
      id: entry.id,
      kind: 'phase',
      text: entry.text,
      status: entry.status,
    });
    mergedSteps.push({
      id: entry.id,
      kind: 'phase',
      label: entry.text,
      status: entry.status,
    });
    if (entry.status === 'running') {
      activeExplicitLabel = entry.text;
    }
  }

  for (const [subId, entry] of subProgress) {
    const status: AgentProgressStepStatus = entry.outcome ?? 'running';
    const sanitizedSteps = entry.steps
      .map((step) => sanitizeSubProgressStep(step))
      .filter((step): step is AgentProgressStep => Boolean(step));
    const latestChildNarrativeText = entry.narrative?.length
      ? sanitizeCommandText(entry.narrative[entry.narrative.length - 1]?.text)
      : undefined;
    const latestSanitizedStepLabel =
      sanitizedSteps.length > 0 ? sanitizedSteps[sanitizedSteps.length - 1]?.label : undefined;
    const cleanedMilestoneLabel = sanitizeCommandText(entry.milestoneLabel);
    const cleanedActiveLabel = sanitizeCommandText(entry.activeLabel);
    const usableActiveLabel =
      cleanedActiveLabel && !isBareToolName(cleanedActiveLabel) && !isInternalMetaTool(cleanedActiveLabel)
        ? cleanedActiveLabel
        : undefined;
    const milestoneText =
      cleanedMilestoneLabel ||
      latestChildNarrativeText ||
      usableActiveLabel ||
      (status === 'running'
        ? '执行中…'
        : status === 'done'
          ? '已完成'
          : status === 'cancelled'
            ? '已取消'
            : '执行失败');

    const currentAction = resolveSubCurrentAction(entry, sanitizedSteps, status, milestoneText);
    const children = buildSubProgressChildren(entry, sanitizedSteps, status, milestoneText);
    const resultSummary = entry.resultSummary?.replace(/\s+/g, ' ').trim() || undefined;

    mergedNarrative.push({
      id: `sub:${subId}`,
      kind: 'phase',
      actor: entry.sourceLabel,
      text: milestoneText,
      status,
      ...(entry.startedAt !== undefined ? { startedAt: entry.startedAt } : {}),
      ...(entry.finishedAt !== undefined ? { finishedAt: entry.finishedAt } : {}),
      ...(currentAction ? { currentAction } : {}),
      ...(children ? { children } : {}),
      ...(resultSummary ? { resultSummary } : {}),
    });

    const label = `[${entry.sourceLabel}] ${milestoneText}`;
    const detail =
      currentAction ||
      resultSummary ||
      latestSanitizedStepLabel ||
      latestChildNarrativeText;
    mergedSteps.push({
      id: `sub:${subId}`,
      kind: 'task',
      label,
      ...(detail ? { detail } : {}),
      status,
    });

    if (status === 'running') {
      activeSubLabel = label;
    }
  }

  const parentCount = parentSnapshot?.toolCount ?? parentSnapshot?.steps.length ?? 0;
  return normalizeProgressSnapshot({
    activeLabel: activeSubLabel ?? activeExplicitLabel ?? parentSnapshot?.activeLabel,
    toolCount: parentCount + subProgress.size + explicitProgress.length,
    steps: mergedSteps,
    narrative: mergedNarrative,
    updatedAt,
  });
}

export function buildQueuedProgressSnapshot(
  position: number,
  updatedAt = Date.now(),
): AgentProgressSnapshot {
  const activeLabel =
    position > 1
      ? `排队中（前方 ${position - 1} 个任务）`
      : '排队中，等待前序任务完成…';
  return {
    activeLabel,
    toolCount: 0,
    steps: [],
    updatedAt,
  };
}

export function startTurnHeartbeat(
  intervalMs: number,
  signal: AbortSignal,
  onTick: () => Promise<void>,
): () => void {
  if (!Number.isFinite(intervalMs) || intervalMs <= 0 || signal.aborted) {
    return () => {};
  }
  let inFlight = false;
  const timer = setInterval(() => {
    if (signal.aborted || inFlight) return;
    inFlight = true;
    void onTick()
      .catch(() => {
        /* Best-effort keepalive; next tick or progress update will retry. */
      })
      .finally(() => {
        inFlight = false;
      });
  }, intervalMs);
  timer.unref?.();
  const stop = () => {
    clearInterval(timer);
    signal.removeEventListener('abort', stop);
  };
  signal.addEventListener('abort', stop, { once: true });
  return stop;
}

export function formatErrorWithCause(err: unknown): string {
  const parts: string[] = [];
  const seen = new Set<unknown>();
  let current: unknown = err;
  while (current !== undefined && current !== null && !seen.has(current) && parts.length < 4) {
    seen.add(current);
    if (current instanceof Error) {
      const code = (current as { code?: unknown }).code;
      const codeText = typeof code === 'string' && code ? code : undefined;
      const msg = current.message.trim();
      const piece =
        msg && codeText && !msg.includes(codeText)
          ? `${msg} (${codeText})`
          : msg || codeText || current.name;
      if (piece && parts[parts.length - 1] !== piece) parts.push(piece);
      if (current instanceof AggregateError && current.errors.length > 0 && current.cause === undefined) {
        current = current.errors[0];
      } else {
        current = current.cause;
      }
    } else {
      const text = String(current).trim();
      if (text && parts[parts.length - 1] !== text) parts.push(text);
      break;
    }
  }
  return parts.join(': ') || 'Unknown error';
}

const GENERIC_ABORT_OR_TIMEOUT_RE =
  /^(?:the operation was aborted(?:\s+due to timeout)?|this operation was aborted(?:\s+due to timeout)?|the operation timed out|operation timed out|signal is aborted without reason|(?:request|turn) (?:was )?aborted|turn timed out|timed out|aborted|aborterror|timeouterror|unknown error)\.?$/i;

function isGenericAbortOrTimeoutError(err: unknown, formatted: string): boolean {
  const trimmed = formatted.trim();
  if (!trimmed) return true;
  if (GENERIC_ABORT_OR_TIMEOUT_RE.test(trimmed)) return true;
  if (/(?:the|this) operation was aborted(?:\s+due to timeout)?/i.test(trimmed)) return true;
  if (err instanceof Error && err.name === 'AbortError') return true;
  if (
    err instanceof Error &&
    err.name === 'TimeoutError' &&
    (!err.message.trim() || GENERIC_ABORT_OR_TIMEOUT_RE.test(err.message.trim()))
  ) {
    return true;
  }
  return false;
}

export function resolveTurnErrorContent(err: unknown, turnSignal?: AbortSignal): string {
  const errText = formatErrorWithCause(err);
  const reason = turnSignal?.aborted ? turnSignal.reason : undefined;
  const isTimeoutReason =
    Boolean(reason && typeof reason === 'object' && (reason as { name?: unknown }).name === 'TimeoutError');
  if (!isTimeoutReason) return errText;

  const reasonText = formatErrorWithCause(reason);
  if (!reasonText || isGenericAbortOrTimeoutError(reason, reasonText)) return errText;
  if (errText === reasonText || errText.includes(reasonText)) return errText;
  if (isGenericAbortOrTimeoutError(err, errText) || errText.length < reasonText.length) {
    return reasonText;
  }
  return errText;
}

const INLINE_DOC_EXT_RE = /\.(?:md|markdown|mdx|txt|log|csv|tsv|json|yaml|yml|xml|toml)$/i;

export function enrichAttachmentWithStaticPreview(
  attachment: MessageAttachment,
  staticServe: BotTurnRequestedEvent['staticServe'],
  botId: string,
): MessageAttachment {
  if (!staticServe?.enabled || staticServe.autoPreviewAttachments === false) {
    return attachment;
  }
  if (attachment.previewUrl) return attachment;

  let storedName: string | null = null;
  const pickLastSegment = (subPath: string): string | null => {
    const seg = subPath.split(/[?#]/)[0]?.split('/').filter(Boolean).pop() || '';
    return seg && seg !== '.' && seg !== '..' ? seg : null;
  };
  if (attachment.url.startsWith('/api/uploads/')) {
    storedName = pickLastSegment(attachment.url.slice('/api/uploads/'.length));
  } else {
    try {
      const parsed = new URL(attachment.url);
      if (parsed.pathname.startsWith('/api/uploads/')) {
        storedName = pickLastSegment(parsed.pathname.slice('/api/uploads/'.length));
      }
    } catch {
      storedName = null;
    }
  }
  if (!storedName) return attachment;

  let decodedStored = storedName;
  try {
    decodedStored = decodeURIComponent(storedName);
  } catch {
    decodedStored = storedName;
  }
  const previewUrl = `/api/static/upload/${encodeURIComponent(decodedStored)}`;
  const previewKind = INLINE_DOC_EXT_RE.test(attachment.name) ? 'inline-doc' : 'static-file';

  return {
    ...attachment,
    previewUrl,
    previewKind,
    staticMeta: {
      installationId: staticServe.installationId,
      botId,
      mode: 'upload',
    },
  };
}

export async function startRuntimeBridge(
  options: GatewayOptions,
  provider: LocalRuntimeProvider,
  journal: TurnJournal,
) {
  const agents = await provider.discoverAgents();
  if (!agents.length) throw new Error('No local agents configured');
  const activeTurns = new Set<string>();
  const sendLedger = openTurnSendLedger(options.stateDir);
  void pruneAttachmentStore(options.stateDir).catch(() => {});
  void sendLedger.prune().catch(() => {});

  const controller = new AbortController();
  const { signal } = controller;
  const wait = (ms: number) => delay(ms, undefined, { signal });
  const requestSignal = (ms: number) => AbortSignal.any([signal, AbortSignal.timeout(ms)]);
  const explicitBotToken = explicitGatewayToken(options);
  const humanToken = !isBotCredential(options.token) ? options.token : undefined;

  const provisionedEntries: Array<{
    descriptor: BotGatewayAgentDescriptor;
    gatewayToken?: string;
    localStaticServeRoots?: readonly { id: string; dir: string; writable?: boolean }[];
  }> = [];

  const provisionSdk = new BubaiClient({ baseUrl: options.serverUrl, token: humanToken });
  const omitExplicitAgentIdByExternalId = new Map<string, boolean>();
  async function register(agent: LocalAgentDescriptor, issueKey: boolean) {
    const { systemPrompt, omitExplicitAgentId, localStaticServeRoots, ...entry } = agent;
    const externalId = agent.externalId || agent.id;
    const shouldOmitAgentId =
      omitExplicitAgentId ?? (omitExplicitAgentIdByExternalId.get(externalId) || false);
    omitExplicitAgentIdByExternalId.set(externalId, shouldOmitAgentId);
    const descriptor = { ...entry, externalId };
    if (explicitBotToken) return { descriptor, gatewayToken: explicitBotToken, localStaticServeRoots };
    const channel = options.channelRef;
    const isUuid = channel && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(channel);
    const provisioned = await provisionSdk.provisionAgent({
      ...(shouldOmitAgentId ? {} : { agentId: agent.id }),
      adapterType: 'gateway',
      externalId,
      name: agent.name,
      description: agent.description,
      systemPrompt,
      cliId: agent.cliId,
      workingDir: agent.workingDir || undefined,
      capabilities: agent.capabilities,
      ...(isUuid ? { channelId: channel } : channel ? { channelName: channel } : {}),
      community: options.community,
      autoReply: options.autoReply,
      issueKey: issueKey && Boolean(humanToken),
      keyScope: 'bot',
    });
    return {
      descriptor: { ...descriptor, id: provisioned.agent.id },
      gatewayToken: provisioned.apiKey || humanToken,
      localStaticServeRoots,
    };
  }
  for (const agent of agents) provisionedEntries.push(await register(agent, true));

  const staticHandlers = new Map<string, LocalStaticServeHandler>();
  const createStaticHandlerFor = (
    descriptor: BotGatewayAgentDescriptor,
    localRoots?: readonly { id: string; dir: string; writable?: boolean }[],
  ): LocalStaticServeHandler | null => {
    if (!descriptor.capabilities?.includes(STATIC_SERVE_CAPABILITY)) return null;
    const handler = new LocalStaticServeHandler({
      stateDir: options.stateDir,
      externalId: descriptor.externalId ?? descriptor.id,
      workingDir: descriptor.workingDir,
      configuredRoots: localRoots,
      ensureStaticDir: true,
    });
    staticHandlers.set(descriptor.id, handler);
    if (descriptor.externalId) {
      staticHandlers.set(descriptor.externalId, handler);
    }
    if (!descriptor.staticServe) {
      descriptor.staticServe = handler.getHelloDescriptor();
    }
    return handler;
  };
  for (const entry of provisionedEntries) {
    createStaticHandlerFor(entry.descriptor, entry.localStaticServeRoots);
  }

  const gateways: BotGatewayHandle[] = [];
  const coordinator = new ThreadTurnCoordinator();
  const busyAdmissionChainByBinding = new Map<string, Promise<void>>();
  const inFlightSteerByBinding = new Map<string, Promise<void>>();
  let activeAbsorptions = 0;
  const activeTurnMeta = new Map<string, { sdk: BubaiClient; agentId: string }>();
  const activeTurnSubProgress = new Map<
    string,
    (
      subId: string,
      sourceLabel: string,
      snapshot: AgentProgressSnapshot | undefined,
      outcome?: 'done' | 'failed' | 'cancelled',
      milestoneLabel?: string,
      resultSummary?: string,
    ) => Promise<void>
  >();
  const activeTurnExplicitProgress = new Map<string, (text: string, slotId?: string) => Promise<boolean>>();
  const activeTurnTouchActivity = new Map<string, () => void>();
  const activeTurnSyncCrossDaemonActivity = new Map<string, () => boolean>();
  const drainWaiters = new Set<() => void>();
  let draining = false;
  let lastDrainActivityAt = Date.now();

  function touchDrainActivity(ts = Date.now()) {
    const clamped = Math.min(ts, Date.now());
    if (clamped > lastDrainActivityAt) {
      lastDrainActivityAt = clamped;
    }
  }

  function notifyDrainWaiters() {
    if (activeTurns.size > 0 || activeAbsorptions > 0) return;
    for (const resolve of drainWaiters) resolve();
    drainWaiters.clear();
  }

  function buildCoalescedSyntheticEvent(
    followUp: FollowUpBatch,
    newTurnId: string,
    refreshedHistory?: BotTurnRequestedEvent['history'],
  ): BotTurnRequestedEvent {
    const items = followUp.items;
    const latest = items[items.length - 1]!;
    const mergedAttachments: BotTurnRequestedEvent['triggerMessage']['attachments'] = [];
    const seenAttKeys = new Set<string>();
    for (const item of items) {
      for (const att of item.triggerMessage.attachments ?? []) {
        const key = `${item.triggerMessage.id}:${att.id || att.url || att.name}`;
        if (seenAttKeys.has(key)) continue;
        seenAttKeys.add(key);
        mergedAttachments.push({
          ...att,
          sourceMessageId: att.sourceMessageId || item.triggerMessage.id,
        });
      }
    }
    const combinedContent =
      items.length === 1
        ? latest.triggerMessage.content
        : items
            .map((item) => {
              const sender = item.triggerMessage.senderName || 'user';
              return `[${sender}] ${item.triggerMessage.content}`;
            })
            .join('\n\n');
    const base = followUp.baseEvent;
    const progressEndpoint = base.outboundApi.progressEndpoint.includes(base.replyTarget.messageId)
      ? base.outboundApi.progressEndpoint.replace(base.replyTarget.messageId, newTurnId)
      : `${base.outboundApi.endpoint.replace(/\/+$/, '')}/${newTurnId}/progress`;
    return {
      ...base,
      eventId: `coalesced:${newTurnId}`,
      turnId: newTurnId,
      history: refreshedHistory ?? base.history,
      triggerMessage: {
        ...latest.triggerMessage,
        content: combinedContent,
        attachments: mergedAttachments.slice(0, 16),
      },
      replyTarget: {
        ...base.replyTarget,
        messageId: newTurnId,
      },
      outboundApi: {
        ...base.outboundApi,
        placeholderMessageId: newTurnId,
        progressEndpoint,
      },
    };
  }

  async function absorbRedundantTurn(
    sdk: BubaiClient,
    absorbedTurnId: string,
    hostTurnId: string,
    absorbMode: 'steer' | 'coalesce',
  ): Promise<void> {
    let retryMs = 300;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      if (signal.aborted) return;
      try {
        await sdk.completeBotTurn(
          absorbedTurnId,
          {
            status: 'completed',
            content: NO_REPLY_SENTINEL,
            adapterMeta: { absorbedByTurnId: hostTurnId, absorbMode },
          },
          { signal: requestSignal(DEFAULT_COMPLETE_TURN_TIMEOUT_MS) },
        );
        return;
      } catch (error) {
        const status = (error as { status?: number }).status;
        if (status === 404 || status === 409) return;
        if (!isRetryable(status) || attempt + 1 >= 5) return;
        await wait(computeRetryBackoffMs(retryMs));
        retryMs = Math.min(retryMs * 2, 5_000);
      }
    }
  }

  async function launchCoalescedFollowUp(
    followUp: FollowUpBatch,
    sdk: BubaiClient,
    sendProgressOverWs?: (botId: string, turnMessageId: string, snapshot: AgentProgressSnapshot) => boolean,
    getGatewayToken?: () => string | undefined,
  ): Promise<void> {
    if (signal.aborted || draining) {
      const released = coordinator.releaseTransitioning(followUp.bindingKey);
      const mergedEntry = coordinator.buildPersistedInboxEntry(
        followUp.bindingKey,
        followUp.agentId,
        released.baseEvent ?? followUp.baseEvent,
        followUp.items,
        released.extraItems,
        { ownerTurnId: followUp.parentTurnId, handedOff: draining },
      );
      journal.save(mergedEntry);
      return;
    }

    activeAbsorptions += 1;
    try {
      const threadId = followUp.baseEvent.replyTarget.threadId || followUp.baseEvent.threadId || null;
      const triggerMessageIds = followUp.items
        .map((item) => item.triggerMessage.id)
        .filter((id): id is string => Boolean(id));
      const absorbedTurnIds = followUp.items
        .map((item) => item.turnId)
        .filter((id): id is string => Boolean(id));
      const parentTurnId =
        followUp.parentTurnId && !followUp.parentTurnId.startsWith('coalesced-inbox:')
          ? followUp.parentTurnId
          : undefined;

      let created:
        | {
            turnId: string;
            history?: BotTurnRequestedEvent['history'];
            activeTriggerMessageIds?: string[];
          }
        | undefined;
      let skippedAllDeleted = false;
      let useStandaloneFallback = typeof sdk.createBotFollowupTurn !== 'function';
      if (!useStandaloneFallback) {
        let retryMs = 250;
        for (let attempt = 0; attempt < 5; attempt += 1) {
          if (signal.aborted || draining) {
            const released = coordinator.releaseTransitioning(followUp.bindingKey);
            const mergedEntry = coordinator.buildPersistedInboxEntry(
              followUp.bindingKey,
              followUp.agentId,
              released.baseEvent ?? followUp.baseEvent,
              followUp.items,
              released.extraItems,
              { ownerTurnId: followUp.parentTurnId, handedOff: draining },
            );
            journal.save(mergedEntry);
            return;
          }
          try {
            const res = await sdk.createBotFollowupTurn(
              {
                botId: followUp.agentId,
                channelId: followUp.baseEvent.channel.id,
                threadId,
                ...(parentTurnId ? { parentTurnId } : {}),
                triggerMessageIds,
                absorbedTurnIds,
              },
              { signal: requestSignal(DEFAULT_COMPLETE_TURN_TIMEOUT_MS) },
            );
            if (res?.skipped) {
              skippedAllDeleted = true;
            } else if (typeof res?.turnId === 'string' && res.turnId.trim()) {
              created = {
                turnId: res.turnId,
                history: res.history,
                ...(Array.isArray(res.activeTriggerMessageIds)
                  ? { activeTriggerMessageIds: res.activeTriggerMessageIds }
                  : {}),
              };
            } else {
              useStandaloneFallback = true;
            }
            break;
          } catch (err) {
            const status = (err as { status?: number }).status;
            if (status === 404 || status === 405 || status === 501) {
              useStandaloneFallback = true;
              break;
            }
            if (isRetryable(status) && attempt + 1 < 5 && !signal.aborted && !draining) {
              await wait(computeRetryBackoffMs(retryMs));
              retryMs = Math.min(retryMs * 2, 4_000);
              continue;
            }
            const released = coordinator.releaseTransitioning(followUp.bindingKey);
            const isTerminalClientReject = status === 400 || status === 403;
            if (isTerminalClientReject) {
              // Channel archived, bot removed, or invalid batch: drop poisoned batch
              // instead of looping 400/403 on every reconnect/restart.
              if (released.extraItems.length > 0 && !draining && !signal.aborted) {
                const nextEntry = coordinator.buildPersistedInboxEntry(
                  followUp.bindingKey,
                  followUp.agentId,
                  released.baseEvent ?? followUp.baseEvent,
                  released.extraItems,
                );
                journal.save(nextEntry);
              } else {
                journal.remove(followUp.inboxJournalId);
              }
            } else {
              const mergedEntry = coordinator.buildPersistedInboxEntry(
                followUp.bindingKey,
                followUp.agentId,
                released.baseEvent ?? followUp.baseEvent,
                followUp.items,
                released.extraItems,
                { ownerTurnId: followUp.parentTurnId, handedOff: draining },
              );
              journal.save(mergedEntry);
            }
            if (!signal.aborted) {
              console.error(
                JSON.stringify({
                  ts: new Date().toISOString(),
                  event: isTerminalClientReject
                    ? 'bridge.coalesced_followup_dropped'
                    : 'bridge.coalesced_followup_failed',
                  agentId: followUp.agentId,
                  bindingKey: followUp.bindingKey,
                  ...(status !== undefined ? { status } : {}),
                  error: formatErrorWithCause(err),
                }),
              );
            }
            return;
          }
        }
      }

      if (skippedAllDeleted) {
        const released = coordinator.releaseTransitioning(followUp.bindingKey);
        if (released.extraItems.length > 0 && !draining && !signal.aborted) {
          const nextEntry = coordinator.buildPersistedInboxEntry(
            followUp.bindingKey,
            followUp.agentId,
            released.baseEvent ?? followUp.baseEvent,
            released.extraItems,
          );
          journal.save(nextEntry);
          const reserved = coordinator.reserveForRecovery(nextEntry);
          if (reserved.reserved) {
            void launchCoalescedFollowUp(
              {
                bindingKey: followUp.bindingKey,
                agentId: followUp.agentId,
                parentTurnId: followUp.parentTurnId,
                baseEvent: nextEntry.baseEvent,
                items: nextEntry.items,
                inboxJournalId: nextEntry.messageId,
                inboxJournalEntry: nextEntry,
              },
              sdk,
              sendProgressOverWs,
              getGatewayToken,
            );
          }
        } else {
          journal.remove(followUp.inboxJournalId);
        }
        return;
      }

      const activeIdSet = created?.activeTriggerMessageIds?.length
        ? new Set(created.activeTriggerMessageIds)
        : undefined;
      const effectiveItems = activeIdSet
        ? followUp.items.filter((item) => activeIdSet.has(item.triggerMessage.id))
        : followUp.items;
      const effectiveFollowUp: FollowUpBatch =
        effectiveItems.length > 0 && effectiveItems.length !== followUp.items.length
          ? { ...followUp, items: effectiveItems }
          : followUp;

      const preloadedInputPaths = [
        ...new Set(effectiveFollowUp.items.flatMap((item) => item.localInputPaths)),
      ];

      if (created) {
        const syntheticEvent = buildCoalescedSyntheticEvent(
          effectiveFollowUp,
          created.turnId,
          created.history,
        );
        const prepared = provider.prepareTurn(syntheticEvent);
        const nextTurn: PendingTurn = {
          ...prepared,
          messageId: created.turnId,
          bindingKey: effectiveFollowUp.bindingKey,
          ownerPid: process.pid,
        };
        clearCrossDaemonTurnActivity(options.stateDir, created.turnId);
        journal.save(nextTurn);
        coordinator.activateFollowUp(
          effectiveFollowUp.bindingKey,
          created.turnId,
          syntheticEvent,
          effectiveFollowUp.items,
        );
        trackTurn(
          created.turnId,
          sdk,
          () => ({ turn: nextTurn, event: syntheticEvent }),
          sendProgressOverWs,
          getGatewayToken,
          {
            coalescedItems: effectiveFollowUp.items,
            preloadedInputPaths,
            inboxJournalIdToClear: effectiveFollowUp.inboxJournalId,
            alreadyAdmitted: true,
          },
        );
        return;
      }

      // Backward-compatible fallback for older servers without POST /api/bot/turns/followup.
      const fallbackTurnId = followUp.items[followUp.items.length - 1]!.turnId;
      const syntheticEvent = buildCoalescedSyntheticEvent(followUp, fallbackTurnId);
      const prepared = provider.prepareTurn(syntheticEvent);
      const fallbackTurn: PendingTurn = {
        ...prepared,
        messageId: fallbackTurnId,
        bindingKey: followUp.bindingKey,
        ownerPid: process.pid,
      };
      const limiter = provider.limiterFor?.(fallbackTurn, syntheticEvent) ?? options.limiter;
      const runFallback = async () =>
        withTurnFiles(
          syntheticEvent,
          sdk,
          signal,
          async (files) => {
            const out = await provider.executeTurn({
              files,
              sdk,
              gatewayToken: getGatewayToken?.(),
              signal,
              initial: fallbackTurn,
              event: syntheticEvent,
              coalescedItems: followUp.items,
              idleTimeoutMs: resolveTurnIdleTimeoutMs(options.turnIdleTimeoutMs),
              activity() {
                touchDrainActivity();
              },
              async progress() {
                touchDrainActivity();
              },
            });
            return out;
          },
          { stateDir: options.stateDir, preloadedInputPaths },
        );
      const result = await (limiter ? limiter.run(followUp.bindingKey, signal, runFallback) : runFallback());
      let postedMessageId: string | undefined;
      if (result.content?.trim() && typeof sdk.sendBotMessage === 'function') {
        const posted = await sdk.sendBotMessage({
          botId: followUp.agentId,
          channelId: followUp.baseEvent.channel.id,
          ...(threadId ? { threadId } : {}),
          content: result.content,
          standalone: true,
          adapterMeta: {
            ...(result.adapterMeta ?? {}),
            coalescedFromTurnIds: absorbedTurnIds,
            coalescedTriggerMessageIds: triggerMessageIds,
          },
        });
        postedMessageId = posted?.message?.id;
      }
      await Promise.resolve(
        provider.onTurnSettled?.({
          event: syntheticEvent,
          turn: fallbackTurn,
          completion: result,
          replyMessageId: postedMessageId,
          suppressedByLedger: false,
          uploadedAttachments: result.attachments ?? [],
          persistedOutputPaths: [],
          coalescedTriggerMessageIds: triggerMessageIds,
        }),
      ).catch(() => {});

      const released = coordinator.releaseTransitioning(followUp.bindingKey);
      if (released.extraItems.length > 0 && !draining && !signal.aborted) {
        const nextEntry = coordinator.buildPersistedInboxEntry(
          followUp.bindingKey,
          followUp.agentId,
          released.baseEvent ?? followUp.baseEvent,
          released.extraItems,
        );
        journal.save(nextEntry);
        const reserved = coordinator.reserveForRecovery(nextEntry);
        if (reserved.reserved) {
          void launchCoalescedFollowUp(
            {
              bindingKey: followUp.bindingKey,
              agentId: followUp.agentId,
              parentTurnId: postedMessageId ?? fallbackTurnId,
              baseEvent: nextEntry.baseEvent,
              items: nextEntry.items,
              inboxJournalId: nextEntry.messageId,
              inboxJournalEntry: nextEntry,
            },
            sdk,
            sendProgressOverWs,
            getGatewayToken,
          );
        }
      } else {
        journal.remove(followUp.inboxJournalId);
      }
    } finally {
      activeAbsorptions -= 1;
      touchDrainActivity();
      notifyDrainWaiters();
    }
  }

  function handleBusyInboundTurn(
    turn: PendingTurn,
    event: BotTurnRequestedEvent,
    initialDecision: Extract<AdmitTurnDecision, { kind: 'busy' }>,
    sdk: BubaiClient,
    sendProgressOverWs?: (botId: string, turnMessageId: string, snapshot: AgentProgressSnapshot) => boolean,
    getGatewayToken?: () => string | undefined,
  ) {
    if (signal.aborted || draining) return;
    const arrivedAt = Date.now();
    activeAbsorptions += 1;
    const prevChain = busyAdmissionChainByBinding.get(turn.bindingKey) ?? Promise.resolve();
    const runAdmission = async () => {
      let localInputPaths: string[] = [];
      if (event.triggerMessage.attachments?.length && options.stateDir) {
        try {
          localInputPaths = await downloadEventAttachmentsToStore({
            event,
            sdk,
            signal,
            stateDir: options.stateDir,
          });
        } catch (err) {
          if (signal.aborted) return;
          console.warn(
            JSON.stringify({
              ts: new Date().toISOString(),
              event: 'bridge.absorbed_attachment_download_failed',
              agentId: turn.agentId,
              messageId: turn.messageId,
              error: formatErrorWithCause(err),
            }),
          );
        }
      }
      if (signal.aborted) return;

      const entry: CoalescedInboxEntry = {
        turnId: turn.messageId,
        triggerMessage: event.triggerMessage,
        localInputPaths,
        arrivedAt,
      };

      const startDirectlyIfIdle = (): boolean => {
        const retryDecision = coordinator.admit({
          bindingKey: turn.bindingKey,
          turnId: turn.messageId,
          agentId: turn.agentId,
          event,
        });
        if (retryDecision.kind === 'run_now') {
          clearCrossDaemonTurnActivity(options.stateDir, turn.messageId);
          journal.save(turn);
          trackTurn(
            turn.messageId,
            sdk,
            () => ({ turn, event }),
            sendProgressOverWs,
            getGatewayToken,
            { preloadedInputPaths: localInputPaths, alreadyAdmitted: true },
          );
          return true;
        }
        return false;
      };

      if (!coordinator.isActive(turn.bindingKey) && startDirectlyIfIdle()) {
        return;
      }

      const currentHostTurnId = coordinator.getActiveTurnId(turn.bindingKey) ?? initialDecision.activeTurnId;
      // Never live-steer into a host turn that already published `--kind final` via sendLedger,
      // because its returned executeTurn() content would be suppressed by ledgerFinal deduplication.
      const canTrySteer =
        !sendLedger.hasFinal(currentHostTurnId) &&
        coordinator.isSteeringOpen(turn.bindingKey, currentHostTurnId) &&
        Boolean(provider.supportsLiveSteer?.(turn.agentId, event)) &&
        typeof provider.trySteerTurn === 'function';

      if (canTrySteer) {
        let recordedSteer: { ok: boolean; steeredCount: number } = { ok: false, steeredCount: 0 };
        const prevSteer = inFlightSteerByBinding.get(turn.bindingKey) ?? Promise.resolve();
        const steerWork = prevSteer
          .catch(() => {})
          .then(async () => {
            let steerResult: { accepted: boolean; reason?: string } = { accepted: false };
            try {
              steerResult = await provider.trySteerTurn!(turn.bindingKey, {
                turnId: turn.messageId,
                triggerMessage: event.triggerMessage,
                localInputPaths,
                event,
                arrivedAt: entry.arrivedAt,
              });
            } catch (err) {
              steerResult = { accepted: false, reason: formatErrorWithCause(err) };
            }
            if (steerResult.accepted) {
              const recorded = coordinator.recordSteered(
                turn.bindingKey,
                currentHostTurnId,
                entry,
                event,
              );
              if (recorded.ok) {
                // Persist durable inbox journal BEFORE silently settling on server so a
                // crash/restart or host failure while steered can never lose this message.
                if (recorded.inboxJournalEntry) {
                  journal.save(recorded.inboxJournalEntry);
                }
                recordedSteer = { ok: true, steeredCount: recorded.steeredCount };
              }
            }
          });
        const trackedSteer = steerWork.finally(() => {
          if (inFlightSteerByBinding.get(turn.bindingKey) === trackedSteer) {
            inFlightSteerByBinding.delete(turn.bindingKey);
          }
        });
        inFlightSteerByBinding.set(turn.bindingKey, trackedSteer);
        await trackedSteer;

        if (recordedSteer.ok) {
          const recovered = coordinator.wasSteerRecovered(turn.bindingKey, turn.messageId);
          await absorbRedundantTurn(
            sdk,
            turn.messageId,
            currentHostTurnId,
            recovered ? 'coalesce' : 'steer',
          );
          if (!recovered) {
            const sender = event.triggerMessage.senderName?.trim() || '用户';
            const notice =
              recordedSteer.steeredCount > 1
                ? `已实时注入 ${recordedSteer.steeredCount} 条补充消息`
                : `已实时注入来自 ${sender} 的补充消息`;
            void activeTurnExplicitProgress
              .get(currentHostTurnId)
              ?.(notice, 'coordinator:steer')
              .catch(() => {});
          }
          return;
        }
      }

      // Single-Inbox Coalesce fallback (oneshot CLI, closed steering window, or rejected steer).
      let enqueued = coordinator.enqueueInbox(turn.bindingKey, entry, event);
      if (!enqueued) {
        if (startDirectlyIfIdle()) return;
        enqueued = coordinator.enqueueInbox(turn.bindingKey, entry, event);
        if (!enqueued) {
          if (startDirectlyIfIdle()) return;
          return;
        }
      }
      // Persist durable inbox journal BEFORE silently settling on server (crash-safe invariant).
      journal.save(enqueued.inboxJournalEntry);
      await absorbRedundantTurn(sdk, turn.messageId, enqueued.hostTurnId, 'coalesce');
      if (!enqueued.transitioning) {
        void activeTurnExplicitProgress
          .get(enqueued.hostTurnId)
          ?.(`已收到 ${enqueued.count} 条补充，本轮结束后自动合并续接`, 'coordinator:inbox')
          .catch(() => {});
      }
    };
    const chained = prevChain
      .catch(() => {})
      .then(runAdmission)
      .catch((error) => {
        if (!signal.aborted) {
          console.error('Bridge could not absorb inbound message', turn.messageId, error);
        }
      })
      .finally(() => {
        if (busyAdmissionChainByBinding.get(turn.bindingKey) === chained) {
          busyAdmissionChainByBinding.delete(turn.bindingKey);
        }
        activeAbsorptions -= 1;
        touchDrainActivity();
        notifyDrainWaiters();
      });
    busyAdmissionChainByBinding.set(turn.bindingKey, chained);
  }

  async function deliverTurn(
    turn: Extract<PendingTurn, { stage: 'deliver' }>,
    sdk: BubaiClient,
  ): Promise<string> {
    let retryMs = 500;
    let settledMessageId = turn.messageId;
    for (;;) {
      signal.throwIfAborted();
      try {
        const res = await sdk.completeBotTurn(turn.messageId, turn.completion, {
          signal: requestSignal(DEFAULT_COMPLETE_TURN_TIMEOUT_MS),
        });
        settledMessageId = res?.messageId ?? res?.message?.id ?? turn.messageId;
        break;
      } catch (error) {
        const status = (error as { status?: number }).status;
        // The server may already have removed the card or made it non-settleable.
        if (status === 404 || status === 409) break;
        if (!isRetryable(status)) throw error;
        await wait(computeRetryBackoffMs(retryMs));
        retryMs = Math.min(retryMs * 2, 15_000);
      }
    }
    signal.throwIfAborted();
    journal.remove(turn.messageId);
    return settledMessageId;
  }

  function trackTurn(
    messageId: string,
    sdk: BubaiClient,
    load: () => { turn: PendingTurn; event?: BotTurnRequestedEvent } | undefined,
    sendProgressOverWs?: (botId: string, turnMessageId: string, snapshot: AgentProgressSnapshot) => boolean,
    getGatewayToken?: () => string | undefined,
    turnOpts?: {
      coalescedItems?: CoalescedInboxEntry[];
      preloadedInputPaths?: string[];
      inboxJournalIdToClear?: string;
      alreadyAdmitted?: boolean;
    },
  ) {
    if (signal.aborted || draining || activeTurns.has(messageId)) return;
    activeTurns.add(messageId);
    let trackedBindingKey: string | undefined;
    let trackedLocal = false;
    let coordinatorFinalized = false;
    void (async () => {
      const loaded = load();
      if (!loaded) return;
      let { turn } = loaded;
      trackedBindingKey = turn.bindingKey;
      activeTurnMeta.set(messageId, { sdk, agentId: turn.agentId });
      let deliveredInLimiter = false;
      const coalescedItems = turnOpts?.coalescedItems;
      const coalescedTriggerMessageIds = coalescedItems?.length
        ? coalescedItems.map((item) => item.triggerMessage.id).filter(Boolean)
        : undefined;
      if (turn.stage !== 'deliver') {
        let parentSnapshot: AgentProgressSnapshot | undefined;
        const subProgress = new Map<string, SubProgressEntry>();
        const explicitProgress: ExplicitProgressEntry[] = [];
        let explicitProgressSeq = 0;
        let lastBeatAt = Date.now();
        const event = loaded.event;
        const local = Boolean(event && (turn.stage === 'direct' || turn.stage === 'pi'));
        const coordinated = Boolean(local && event && shouldCoordinateTurn(event));
        trackedLocal = coordinated;
        if (coordinated && !turnOpts?.alreadyAdmitted) {
          coordinator.admit({
            bindingKey: turn.bindingKey,
            turnId: messageId,
            agentId: turn.agentId,
            event: event!,
          });
        }
        const idleController = new AbortController();
        const idleTimeoutMs = resolveTurnIdleTimeoutMs(options.turnIdleTimeoutMs);
        const idleGuard = createIdleStallGuard(idleTimeoutMs, (elapsedMs) => {
          const mins = Math.max(1, Math.round(elapsedMs / 60_000));
          idleController.abort(
            new DOMException(`Turn timed out: no agent activity for ${mins}m`, 'TimeoutError'),
          );
        });
        let lastExternalActivityAt = Date.now();
        const markTurnActivity = (ts = Date.now()) => {
          const clamped = Math.min(ts, Date.now());
          idleGuard.touch(clamped);
          touchDrainActivity(clamped);
        };
        const syncCrossDaemonActivity = (): boolean => {
          const externalTs = readCrossDaemonTurnActivity(options.stateDir, messageId);
          if (externalTs !== undefined && externalTs > lastExternalActivityAt) {
            lastExternalActivityAt = externalTs;
            markTurnActivity(externalTs);
            return true;
          }
          return false;
        };
        activeTurnTouchActivity.set(messageId, () => {
          markTurnActivity();
        });
        activeTurnSyncCrossDaemonActivity.set(messageId, syncCrossDaemonActivity);
        const turnLifecycleController = new AbortController();
        const turnParentSignal = AbortSignal.any([signal, turnLifecycleController.signal]);
        const initialDeadline =
          turn.stage === 'dispatch' || turn.stage === 'poll' || local ? undefined : turn.deadline;
        let activeTurnSignal = AbortSignal.any([
          turnAbortSignal(turnParentSignal, initialDeadline, turn.timeoutMs),
          idleController.signal,
        ]);
        const progressReporter = createTurnProgressReporter({
          throttleMs: DEFAULT_PROGRESS_THROTTLE_MS,
          signal: turnParentSignal,
          sendViaWs: (snapshot) =>
            sendProgressOverWs ? sendProgressOverWs(turn.agentId, messageId, snapshot) : false,
          sendViaHttp: async (snapshot, progressSignal) => {
            await sdk.sendBotProgress(
              messageId,
              snapshot,
              AbortSignal.any([progressSignal, AbortSignal.timeout(5_000)]),
            );
          },
          onSent: () => {
            lastBeatAt = Date.now();
          },
        });
        const reportProgress = (snapshot: AgentProgressSnapshot, progressSignal: AbortSignal) =>
          progressReporter.report(snapshot, progressSignal);
        const composeProgressSnapshot = (): AgentProgressSnapshot | undefined =>
          composeDelegatedProgressSnapshot(parentSnapshot, subProgress, Date.now(), explicitProgress);
        activeTurnExplicitProgress.set(messageId, async (text, slotId) => {
          const cleaned = text.replace(/\s+/g, ' ').trim();
          if (!cleaned) return false;
          markTurnActivity();
          if (slotId) {
            const existingIdx = explicitProgress.findIndex((item) => item.id === slotId);
            if (existingIdx >= 0) {
              explicitProgress[existingIdx] = { id: slotId, text: cleaned, status: 'running' };
            } else {
              explicitProgress.push({ id: slotId, text: cleaned, status: 'running' });
              if (explicitProgress.length > 12) {
                explicitProgress.splice(0, explicitProgress.length - 12);
              }
            }
          } else {
            const lastEntry = explicitProgress[explicitProgress.length - 1];
            if (!lastEntry || lastEntry.text !== cleaned || lastEntry.status !== 'running') {
              for (const item of explicitProgress) {
                if (item.status === 'running') item.status = 'done';
              }
              explicitProgressSeq += 1;
              explicitProgress.push({
                id: `explicit:${explicitProgressSeq}`,
                text: cleaned,
                status: 'running',
              });
              if (explicitProgress.length > 12) {
                explicitProgress.splice(0, explicitProgress.length - 12);
              }
            }
          }
          const composed = composeProgressSnapshot();
          if (!composed) return false;
          await reportProgress(composed, activeTurnSignal);
          return true;
        });
        activeTurnSubProgress.set(
          messageId,
          async (subId, sourceLabel, snapshot, outcome, milestoneLabel, resultSummary) => {
            markTurnActivity();
            const now = Date.now();
            const prev = subProgress.get(subId);
            const cleanedMilestone = milestoneLabel?.replace(/\s+/g, ' ').trim() || undefined;
            const cleanedSummary = resultSummary?.replace(/\s+/g, ' ').trim() || undefined;
            const startedAt = prev?.startedAt ?? now;
            const finishedAt = outcome ? (prev?.finishedAt ?? now) : prev?.finishedAt;
            const nextSummary = cleanedSummary ?? prev?.resultSummary;
            subProgress.set(subId, {
              sourceLabel,
              milestoneLabel: cleanedMilestone ?? prev?.milestoneLabel,
              steps: snapshot?.steps ?? prev?.steps ?? [],
              narrative: snapshot?.narrative ?? prev?.narrative,
              activeLabel: snapshot?.activeLabel ?? (outcome ? undefined : prev?.activeLabel),
              startedAt,
              ...(finishedAt !== undefined ? { finishedAt } : {}),
              ...(nextSummary ? { resultSummary: nextSummary } : {}),
              ...(outcome ? { outcome } : {}),
            });
            const composed = composeProgressSnapshot();
            if (composed) await reportProgress(composed, activeTurnSignal);
          },
        );
        const execute = async (
          files?: TurnFiles,
          execSignal: AbortSignal = activeTurnSignal,
          effectiveEvent: BotTurnRequestedEvent | undefined = loaded.event,
        ) => {
          const startedAt = Date.now();
          idleGuard.start(startedAt);
          lastExternalActivityAt = Math.max(lastExternalActivityAt, startedAt);
          touchDrainActivity(startedAt);
          if (coordinated) {
            coordinator.markExecutionStarted(turn.bindingKey, messageId);
          }
          try {
            return await provider.executeTurn({
              files,
              sdk,
              gatewayToken: getGatewayToken?.(),
              signal: execSignal,
              initial: turn,
              event: effectiveEvent,
              ...(coalescedItems?.length ? { coalescedItems } : {}),
              idleTimeoutMs,
              activity() {
                markTurnActivity();
              },
              async progress(snapshot) {
                markTurnActivity();
                parentSnapshot = snapshot;
                const composed = composeProgressSnapshot();
                if (composed) await reportProgress(composed, execSignal);
              },
            });
          } finally {
            if (coordinated) {
              coordinator.closeSteeringWindow(turn.bindingKey, messageId);
            }
          }
        };
        const heartbeatIntervalMs = resolveTurnHeartbeatIntervalMs(options.turnHeartbeatIntervalMs);
        const stopHeartbeat = startTurnHeartbeat(heartbeatIntervalMs, signal, async () => {
          if (activeTurnSignal.aborted) return;
          syncCrossDaemonActivity();
          if (!idleGuard.checkHeartbeatAllowed()) return;
          if (Date.now() - lastBeatAt < heartbeatIntervalMs * 0.8) return;
          await sdk.sendBotTurnHeartbeat(
            messageId,
            AbortSignal.any([activeTurnSignal, AbortSignal.timeout(5000)]),
          );
          lastBeatAt = Date.now();
        });
        let wasQueued = false;
        const settleError = (err: unknown): TurnCompletion => {
          const status =
            activeTurnSignal.aborted && activeTurnSignal.reason?.name === 'TimeoutError'
              ? ('timeout' as const)
              : ('failed' as const);
          const content = resolveTurnErrorContent(err, activeTurnSignal);
          if (!signal.aborted) {
            console.error(
              JSON.stringify({
                ts: new Date().toISOString(),
                event: 'bridge.turn_failed',
                agentId: turn.agentId,
                messageId,
                status,
                error: content,
              }),
            );
          }
          return { status, content };
        };
        const runLocal = async (): Promise<TurnCompletion> => {
          const effectiveDeadline =
            turn.timeoutMs !== undefined ? Date.now() + turn.timeoutMs : turn.deadline;
          const localTurnController = new AbortController();
          const localParentSignal = AbortSignal.any([signal, localTurnController.signal]);
          const execSignal = AbortSignal.any([
            turnAbortSignal(localParentSignal, effectiveDeadline, turn.timeoutMs),
            idleController.signal,
          ]);
          activeTurnSignal = execSignal;
          let effectiveEvent = event!;
          let result: TurnCompletion;
          let persistedOutputPaths: string[] = [];
          try {
            if (wasQueued && typeof sdk.getBotTurnHistory === 'function') {
              try {
                const refreshed = await sdk.getBotTurnHistory(
                  messageId,
                  AbortSignal.any([execSignal, AbortSignal.timeout(3000)]),
                );
                if (refreshed?.ok && Array.isArray(refreshed.history)) {
                  effectiveEvent = { ...effectiveEvent, history: refreshed.history };
                }
              } catch {
                /* Fall back to the original history snapshot if refresh fails. */
              }
            }
            result = await withTurnFiles(
              effectiveEvent,
              sdk,
              execSignal,
              async (files) => {
                const out = await execute(files, execSignal, effectiveEvent);
                const alreadyFinal = sendLedger.hasFinal(messageId);
                if (!alreadyFinal && out.status === 'completed' && files.artifacts.length) {
                  try {
                    const { uploaded, failed } = await uploadArtifactsBestEffort(files, sdk, messageId, execSignal);
                    if (uploaded.length) {
                      out.attachments = uploaded.map((item) =>
                        enrichAttachmentWithStaticPreview(
                          item.attachment,
                          effectiveEvent.staticServe,
                          effectiveEvent.botId,
                        ),
                      );
                      if (out.content) {
                        const paired = uploaded.map((item) => ({
                          name: item.attachment.name,
                          url: item.attachment.url,
                          mimeType: item.attachment.mimeType,
                          localPath: item.localPath,
                        }));
                        out.content = rewriteInlineMarkdownImageUrls(out.content, paired);
                      }
                      if (options.stateDir) {
                        persistedOutputPaths = await persistOutputArtifactsToStore({
                          stateDir: options.stateDir,
                          channelId: effectiveEvent.channel.id,
                          messageId: effectiveEvent.replyTarget.messageId,
                          files: uploaded.map((item) => ({
                            name: item.attachment.name,
                            localPath: item.localPath,
                          })),
                        }).catch(() => []);
                      }
                    }
                    if (failed.length) {
                      console.warn(
                        JSON.stringify({
                          ts: new Date().toISOString(),
                          event: 'bridge.artifact_upload_degraded',
                          agentId: turn.agentId,
                          messageId,
                          uploadedCount: uploaded.length,
                          failedCount: failed.length,
                          failures: failed.slice(0, 5),
                        }),
                      );
                      const sampleNames = failed
                        .slice(0, 3)
                        .map((item) => path.basename(item.path))
                        .join('、');
                      const suffix = failed.length > 3 ? ` 等 ${failed.length} 个文件` : '';
                      const note = `> 提示：有 ${failed.length} 个输出附件上传失败（${sampleNames}${suffix}），正文${uploaded.length ? '及已成功附件' : ''}已保留。`;
                      out.content = out.content?.trim() ? `${out.content}\n\n${note}` : note;
                    }
                  } catch (uploadErr) {
                    if (execSignal.aborted) throw uploadErr;
                    const errMsg = uploadErr instanceof Error ? uploadErr.message : String(uploadErr);
                    console.warn(
                      JSON.stringify({
                        ts: new Date().toISOString(),
                        event: 'bridge.artifact_upload_degraded',
                        agentId: turn.agentId,
                        messageId,
                        uploadedCount: 0,
                        failedCount: files.artifacts.length,
                        error: errMsg,
                      }),
                    );
                    const note = `> 提示：输出附件处理失败（${errMsg}），已保留本次回复正文。`;
                    out.content = out.content?.trim() ? `${out.content}\n\n${note}` : note;
                  }
                }
                if (!alreadyFinal && out.status === 'completed') {
                  const staged = sendLedger.consumeStagedAttachments(messageId);
                  if (staged.length > 0) {
                    const existingUrls = new Set((out.attachments ?? []).map((item) => item.url));
                    const merged = [...(out.attachments ?? [])];
                    for (const item of staged) {
                      if (!existingUrls.has(item.url)) {
                        existingUrls.add(item.url);
                        merged.push(item);
                      }
                    }
                    out.attachments = merged;
                  }
                }
                return out;
              },
              {
                stateDir: options.stateDir,
                ...(turnOpts?.preloadedInputPaths?.length
                  ? { preloadedInputPaths: turnOpts.preloadedInputPaths }
                  : {}),
              },
            ).catch(settleError);
          } finally {
            localTurnController.abort();
          }
          if (coordinated) {
            // Wait for any already-started `trySteerTurn` call on this bindingKey to finish
            // recording BEFORE we drain unconsumed steers and reconcile.
            const pendingSteer = inFlightSteerByBinding.get(turn.bindingKey);
            if (pendingSteer && !signal.aborted) {
              await pendingSteer.catch(() => {});
            }
          }
          const ledgerEntryBeforeReconcile = sendLedger.get(messageId);
          const hostSucceeded =
            result.status === 'completed' || Boolean(ledgerEntryBeforeReconcile?.final);
          const unconsumedSteerIds = coordinated
            ? (provider.drainUnconsumedSteers?.(turn.bindingKey) ?? [])
            : [];
          const reconciledSteers = coordinated
            ? coordinator.reconcileSteers(turn.bindingKey, messageId, unconsumedSteerIds, {
                recoverAll: !hostSucceeded,
              })
            : {
                hadSteeredItems: false,
                consumedSteerTriggerIds: [] as string[],
                recoveredCount: 0,
                inboxJournalId: undefined as string | undefined,
                inboxJournalEntry: undefined,
              };
          if (reconciledSteers.inboxJournalEntry) {
            journal.save(reconciledSteers.inboxJournalEntry);
          }
          const inboxJournalIdToClear =
            turnOpts?.inboxJournalIdToClear ??
            (reconciledSteers.hadSteeredItems ? reconciledSteers.inboxJournalId : undefined);
          const steeredTriggerMessageIds = reconciledSteers.consumedSteerTriggerIds.length
            ? reconciledSteers.consumedSteerTriggerIds
            : undefined;
          if (!signal.aborted) {
            stopHeartbeat();
            await progressReporter.flush({ preferHttp: true });
            progressReporter.stop();
            const ledgerEntry = sendLedger.get(messageId);
            const ledgerFinal = ledgerEntry?.final;
            if (ledgerFinal) {
              // Final answer was already delivered via `bub chat post --kind final`; suppress duplicate settlement.
              // Backfill turn usage onto the settled final message when available.
              if (result.usage && typeof sdk.patchBotTurnUsage === 'function') {
                await sdk
                  .patchBotTurnUsage(ledgerFinal.messageId || messageId, result.usage, {
                    signal: requestSignal(DEFAULT_COMPLETE_TURN_TIMEOUT_MS),
                  })
                  .catch(() => {});
              }
              journal.remove(messageId);
              if (
                inboxJournalIdToClear &&
                coordinator.getPendingCount(turn.bindingKey) === 0
              ) {
                journal.remove(inboxJournalIdToClear);
              }
              deliveredInLimiter = true;
              await Promise.resolve(
                provider.onTurnSettled?.({
                  event: effectiveEvent,
                  turn,
                  completion: result,
                  replyMessageId: ledgerFinal.messageId,
                  suppressedByLedger: true,
                  ledgerEntry,
                  uploadedAttachments: ledgerFinal.attachments ?? [],
                  persistedOutputPaths: ledgerFinal.persistedOutputPaths ?? persistedOutputPaths,
                  ...(steeredTriggerMessageIds ? { steeredTriggerMessageIds } : {}),
                  ...(coalescedTriggerMessageIds ? { coalescedTriggerMessageIds } : {}),
                }),
              ).catch(() => {});
            } else {
              turn = { ...turn, ownerPid: process.pid, stage: 'deliver', completion: result };
              journal.save(turn);
              if (
                inboxJournalIdToClear &&
                coordinator.getPendingCount(turn.bindingKey) === 0
              ) {
                journal.remove(inboxJournalIdToClear);
              }
              const settledMessageId = await deliverTurn(turn, sdk);
              deliveredInLimiter = true;
              await Promise.resolve(
                provider.onTurnSettled?.({
                  event: effectiveEvent,
                  turn,
                  completion: result,
                  replyMessageId: settledMessageId,
                  suppressedByLedger: false,
                  ledgerEntry,
                  uploadedAttachments: result.attachments ?? [],
                  persistedOutputPaths,
                  ...(steeredTriggerMessageIds ? { steeredTriggerMessageIds } : {}),
                  ...(coalescedTriggerMessageIds ? { coalescedTriggerMessageIds } : {}),
                }),
              ).catch(() => {});
            }
          }
          return result;
        };
        const key = turn.bindingKey;
        const limiter = provider.limiterFor?.(turn, event) ?? options.limiter;
        // Preserve arrival order even when an earlier turn has a slow attachment download.
        let completion;
        try {
          const pending = local
            ? limiter!.run(key, signal, runLocal, {
                onQueued(position) {
                  wasQueued = true;
                  void reportProgress(buildQueuedProgressSnapshot(position), signal);
                },
              })
            : execute();
          completion = await pending.catch(settleError);
          if (!deliveredInLimiter && !signal.aborted) {
            await progressReporter.flush({ preferHttp: true });
          }
        } finally {
          stopHeartbeat();
          progressReporter.stop();
          turnLifecycleController.abort();
        }
        signal.throwIfAborted();
        if (!deliveredInLimiter) {
          turn = { ...turn, ownerPid: process.pid, stage: 'deliver', completion };
          journal.save(turn);
        }
      }
      if (!deliveredInLimiter && turn.stage === 'deliver') {
        await deliverTurn(turn, sdk);
      }
      if (trackedLocal && trackedBindingKey) {
        // Wait for any in-flight attachment download / inbox admission on this bindingKey
        // (up to 3 chained passes) so bursts arriving together merge cleanly into 1 follow-up.
        for (let pass = 0; pass < 3 && !signal.aborted; pass += 1) {
          const pendingAdmissions = busyAdmissionChainByBinding.get(trackedBindingKey);
          if (!pendingAdmissions) break;
          await pendingAdmissions.catch(() => {});
          if (busyAdmissionChainByBinding.get(trackedBindingKey) === pendingAdmissions) break;
        }
        coordinatorFinalized = true;
        const followUp = coordinator.takeFollowUpOrRelease(trackedBindingKey, messageId);
        if (followUp) {
          void launchCoalescedFollowUp(followUp, sdk, sendProgressOverWs, getGatewayToken);
        }
      }
    })()
      .catch((error) => {
        if (!signal.aborted) console.error('Bridge could not settle message', messageId, error);
      })
      .finally(() => {
        if (trackedLocal && trackedBindingKey && !coordinatorFinalized) {
          const unconsumed = provider.drainUnconsumedSteers?.(trackedBindingKey) ?? [];
          const reconciled = coordinator.reconcileSteers(trackedBindingKey, messageId, unconsumed);
          if (reconciled.inboxJournalEntry) {
            journal.save(reconciled.inboxJournalEntry);
          }
          const followUp = coordinator.takeFollowUpOrRelease(trackedBindingKey, messageId);
          if (followUp) {
            void launchCoalescedFollowUp(followUp, sdk, sendProgressOverWs, getGatewayToken);
          }
        }
        activeTurns.delete(messageId);
        activeTurnMeta.delete(messageId);
        activeTurnSubProgress.delete(messageId);
        activeTurnExplicitProgress.delete(messageId);
        activeTurnTouchActivity.delete(messageId);
        activeTurnSyncCrossDaemonActivity.delete(messageId);
        clearCrossDaemonTurnActivity(options.stateDir, messageId);
        touchDrainActivity();
        notifyDrainWaiters();
      });
  }

  // Group entries by gatewayToken so a shared bot-server_ / static token uses 1 WS connection,
  // while individual per-bot `bot_` keys each get their own scoped WS connection.
  const groups = new Map<string, { token?: string; agents: BotGatewayAgentDescriptor[] }>();
  for (const entry of provisionedEntries) {
    const key = entry.gatewayToken || '__no_token__';
    const existing = groups.get(key);
    if (existing) {
      existing.agents.push(entry.descriptor);
    } else {
      groups.set(key, { token: entry.gatewayToken, agents: [entry.descriptor] });
    }
  }

  const wsProbeBaseUrl = `${normalizeServerUrl(options.serverUrl)}/ws/bot`;
  const REPROVISION_COOLDOWN_MS = 30_000;

  const refreshers = new Map<
    string,
    (agent: LocalAgentDescriptor, opts?: { sendHello?: boolean }) => Promise<void>
  >();
  const sdksByBotId = new Map<string, BubaiClient>();
  const gatewayByBotId = new Map<string, BotGatewayHandle>();
  for (const group of groups.values()) {
    const groupSdk = new BubaiClient({ baseUrl: options.serverUrl, token: group.token });
    for (const descriptor of group.agents) sdksByBotId.set(descriptor.id, groupSdk);
    let lastDisconnectSig = '';
    let lastReprovisionAt = 0;
    let reprovisioning = false;
    let wsReady = false;
    let gw!: BotGatewayHandle;
    const sendProgressOverWs = (
      botId: string,
      turnMessageId: string,
      progress: AgentProgressSnapshot,
    ): boolean => {
      if (!wsReady || draining || signal.aborted) return false;
      return gw.send({
        type: 'bot.turn.progress',
        payload: { botId, messageId: turnMessageId, progress },
      });
    };

    const groupAgentIds = new Set(group.agents.map((agent) => agent.id));
    gw = groupSdk.connectBotGateway({
      agents: group.agents,
      ...(options.gatewayHeartbeatMs ? { heartbeatMs: options.gatewayHeartbeatMs } : {}),
      getActiveTurnIds: () => {
        const ids: string[] = [];
        for (const [turnId, meta] of activeTurnMeta.entries()) {
          if (groupAgentIds.has(meta.agentId)) ids.push(turnId);
        }
        return ids;
      },
      onStateChange: (state) => {
        if (state !== 'open') wsReady = false;
        if (state === 'closed' || state === 'reconnecting')
          options.onDisconnect?.(group.agents.map((agent) => agent.id));
      },
      onDisconnect: (info) => {
        wsReady = false;
        for (const agent of group.agents) {
          staticHandlers.get(agent.id)?.abortAll('client_closed');
        }
        const sig = `${info.reason}:${info.opened}:${info.code ?? ''}:${info.message ?? ''}`;
        const shouldLog =
          info.attempt <= 3 || info.attempt % 10 === 0 || sig !== lastDisconnectSig;
        lastDisconnectSig = sig;
        if (shouldLog) {
          console.error(
            JSON.stringify({
              ts: new Date().toISOString(),
              event: 'bridge.disconnected',
              agentIds: group.agents.map((agent) => agent.id),
              ...info,
            }),
          );
        }

        // On handshake failure, probe `/ws/bot` over HTTP to surface the real status code
        // and auto-reprovision the bot key if the server rejected it with 401.
        if (
          signal.aborted ||
          info.opened ||
          reprovisioning ||
          !humanToken ||
          explicitBotToken ||
          group.agents.length !== 1 ||
          Date.now() - lastReprovisionAt < REPROVISION_COOLDOWN_MS
        ) {
          return;
        }
        reprovisioning = true;
        lastReprovisionAt = Date.now();
        void (async () => {
          try {
            const probeRes = await fetch(wsProbeBaseUrl, {
              headers: group.token ? { Authorization: `Bearer ${group.token}` } : {},
              signal: requestSignal(5_000),
            });
            void probeRes.body?.cancel();
            if (probeRes.status !== 401) {
              console.error(
                JSON.stringify({
                  ts: new Date().toISOString(),
                  event: 'bridge.handshake_probe',
                  agentIds: group.agents.map((agent) => agent.id),
                  httpStatus: probeRes.status,
                }),
              );
              return;
            }
            const descriptor = group.agents[0]!;
            const extId = descriptor.externalId ?? descriptor.id;
            const { gatewayToken: nextToken } = await register(
              {
                ...descriptor,
                id: extId,
                omitExplicitAgentId: omitExplicitAgentIdByExternalId.get(extId),
              },
              true,
            );
            if (nextToken && !signal.aborted) {
              group.token = nextToken;
              groupSdk.setToken(nextToken);
              console.log(
                JSON.stringify({
                  ts: new Date().toISOString(),
                  event: 'bridge.reprovisioned',
                  agentIds: group.agents.map((agent) => agent.id),
                }),
              );
              gw.reconnectNow();
            }
          } catch (error) {
            if (signal.aborted) return;
            const status = (error as { status?: number }).status;
            console.error(
              JSON.stringify({
                ts: new Date().toISOString(),
                event: status === 401 ? 'bridge.auth_expired' : 'bridge.reprovision_failed',
                agentIds: group.agents.map((agent) => agent.id),
                ...(status !== undefined ? { httpStatus: status } : {}),
                error: formatErrorWithCause(error),
              }),
            );
          } finally {
            reprovisioning = false;
          }
        })();
      },
      onWelcome: (info) => {
        wsReady = true;
        lastDisconnectSig = '';
        console.log(
          JSON.stringify({
            ts: new Date().toISOString(),
            event: 'bridge.ready',
            connectionId: info.connectionId,
            agentIds: info.agentIds,
          }),
        );
        const welcomed = new Set(info.agentIds);
        const persisted = journal
          .list()
          .sort((a, b) => {
            const aInbox = a.stage === 'coalesced_inbox' ? 1 : 0;
            const bInbox = b.stage === 'coalesced_inbox' ? 1 : 0;
            if (aInbox !== bInbox) return aInbox - bInbox;
            return (a.deadline ?? Infinity) - (b.deadline ?? Infinity);
          });
        for (const turn of persisted) {
          if (!welcomed.has(turn.agentId) || isOwnedByAnotherLiveProcess(turn)) continue;
          if (turn.stage === 'coalesced_inbox') {
            const recovery = coordinator.reserveForRecovery(turn);
            if (recovery.reserved) {
              void launchCoalescedFollowUp(
                {
                  bindingKey: turn.bindingKey,
                  agentId: turn.agentId,
                  parentTurnId: turn.ownerTurnId ?? turn.messageId,
                  baseEvent: turn.baseEvent,
                  items: turn.items,
                  inboxJournalId: turn.messageId,
                  inboxJournalEntry: turn,
                },
                groupSdk,
                sendProgressOverWs,
                () => group.token,
              );
            } else if (recovery.mergedInboxJournalEntry) {
              journal.save(recovery.mergedInboxJournalEntry);
            }
            continue;
          }
          trackTurn(turn.messageId, groupSdk, () => ({ turn }), sendProgressOverWs, () => group.token);
        }
        options.onReady?.(info);
      },
      onTurnRequested: (event) => {
        if (!group.agents.some((agent) => agent.id === event.botId)) return;
        const messageId = event.replyTarget.messageId;
        const saved = journal.get(messageId);
        if (saved) {
          if (isOwnedByAnotherLiveProcess(saved) || saved.agentId !== event.botId) return;
          trackTurn(messageId, groupSdk, () => ({ turn: saved }), sendProgressOverWs, () => group.token);
          return;
        }
        const turn: PendingTurn = { ...provider.prepareTurn(event), ownerPid: process.pid };
        if ((turn.stage === 'direct' || turn.stage === 'pi') && shouldCoordinateTurn(event)) {
          const decision = coordinator.admit({
            bindingKey: turn.bindingKey,
            turnId: turn.messageId,
            agentId: turn.agentId,
            event,
          });
          if (decision.kind === 'busy') {
            handleBusyInboundTurn(
              turn,
              event,
              decision,
              groupSdk,
              sendProgressOverWs,
              () => group.token,
            );
            return;
          }
          clearCrossDaemonTurnActivity(options.stateDir, messageId);
          journal.save(turn);
          trackTurn(
            messageId,
            groupSdk,
            () => ({ turn, event }),
            sendProgressOverWs,
            () => group.token,
            { alreadyAdmitted: true },
          );
          return;
        }
        clearCrossDaemonTurnActivity(options.stateDir, messageId);
        journal.save(turn);
        trackTurn(
          messageId,
          groupSdk,
          () => ({ turn, event }),
          sendProgressOverWs,
          () => group.token,
        );
      },
      onAskAnswered: provider.onAskAnswered,
      onRuntimeUpdate: (event) => {
        const matched = group.agents.find(
          (a) => a.id === event.agentId || (event.externalId && a.externalId === event.externalId),
        );
        if (!matched) return;
        if (!provider.onRuntimeUpdate) {
          gw.sendRuntimeUpdateAck({
            requestId: event.requestId,
            agentId: matched.id,
            ok: false,
            error: 'Runtime configuration is not supported by this adapter',
          });
          return;
        }
        void (async () => {
          try {
            const runtime = await provider.onRuntimeUpdate!(
              matched.externalId ?? matched.id,
              event.runtime,
            );
            gw.sendRuntimeUpdateAck({
              requestId: event.requestId,
              agentId: matched.id,
              ok: true,
              runtime,
            });
          } catch (err) {
            gw.sendRuntimeUpdateAck({
              requestId: event.requestId,
              agentId: matched.id,
              ok: false,
              error: formatErrorWithCause(err),
            });
          }
        })();
      },
      onThreadExport: (event) => {
        const matched = group.agents.find(
          (a) => a.id === event.agentId || (event.externalId && a.externalId === event.externalId),
        );
        if (!matched) return;
        if (!provider.onThreadExport) {
          gw.sendThreadExportAck({
            requestId: event.requestId,
            agentId: matched.id,
            ok: false,
            code: 'UNSUPPORTED_RUNTIME',
            error: 'Thread export is not supported by this adapter',
          });
          return;
        }
        void (async () => {
          try {
            const exported = await provider.onThreadExport!(matched.externalId ?? matched.id, {
              requestId: event.requestId,
              agentId: matched.id,
              externalId: event.externalId ?? matched.externalId,
              cliId: event.cliId,
              sessionId: event.sessionId,
              channelId: event.channelId,
              threadId: event.threadId,
              messageId: event.messageId,
            });
            if (!exported.ok) {
              gw.sendThreadExportAck({
                requestId: event.requestId,
                agentId: matched.id,
                ok: false,
                code: exported.code,
                error: exported.error,
              });
              return;
            }
            const rawBuf = Buffer.from(exported.rawJson, 'utf8');
            if (rawBuf.byteLength > THREAD_EXPORT_MAX_RAW_BYTES) {
              gw.sendThreadExportAck({
                requestId: event.requestId,
                agentId: matched.id,
                ok: false,
                code: 'PAYLOAD_TOO_LARGE',
                error: `Thread JSON exceeds ${THREAD_EXPORT_MAX_RAW_BYTES} bytes limit`,
              });
              return;
            }
            const compressed = zlib.gzipSync(rawBuf);
            if (compressed.byteLength > THREAD_EXPORT_MAX_COMPRESSED_BYTES) {
              gw.sendThreadExportAck({
                requestId: event.requestId,
                agentId: matched.id,
                ok: false,
                code: 'PAYLOAD_TOO_LARGE',
                error: `Compressed thread export exceeds ${THREAD_EXPORT_MAX_COMPRESSED_BYTES} bytes limit`,
              });
              return;
            }
            const base64 = compressed.toString('base64');
            const totalChunks = Math.max(1, Math.ceil(base64.length / THREAD_EXPORT_CHUNK_BASE64_BYTES));
            for (let seq = 0; seq < totalChunks; seq += 1) {
              const start = seq * THREAD_EXPORT_CHUNK_BASE64_BYTES;
              const chunkData = base64.slice(start, start + THREAD_EXPORT_CHUNK_BASE64_BYTES);
              const sent = gw.sendThreadExportChunk({
                requestId: event.requestId,
                agentId: matched.id,
                seq,
                total: totalChunks,
                encoding: 'gzip-base64',
                data: chunkData,
              });
              if (!sent) return;
            }
            gw.sendThreadExportAck({
              requestId: event.requestId,
              agentId: matched.id,
              ok: true,
              cliId: exported.cliId,
              sessionId: exported.sessionId,
              format: exported.format,
              filename: exported.filename,
              contentType: exported.contentType || 'application/json; charset=utf-8',
              byteLength: rawBuf.byteLength,
              totalChunks,
            });
          } catch (err) {
            gw.sendThreadExportAck({
              requestId: event.requestId,
              agentId: matched.id,
              ok: false,
              code: 'THREAD_EXPORT_FAILED',
              error: formatErrorWithCause(err),
            });
          }
        })();
      },
      onStaticConfigSync: (event) => {
        const matched = group.agents.find(
          (a) => a.id === event.agentId || (event.externalId && a.externalId === event.externalId),
        );
        if (!matched) return;
        const handler = staticHandlers.get(matched.id) ?? (matched.externalId ? staticHandlers.get(matched.externalId) : undefined);
        if (!handler) {
          gw.sendStaticConfigAck({
            requestId: event.requestId,
            agentId: matched.id,
            installationId: event.installationId,
            revision: event.revision,
            ok: false,
            appliedMounts: [],
            error: 'Static serve is not supported by this bot',
          });
          return;
        }
        const ack = handler.applySyncedConfig({
          ...event,
          agentId: matched.id,
        });
        gw.sendStaticConfigAck(ack);
      },
      onStaticRequest: (event) => {
        const matched = group.agents.find(
          (a) => a.id === event.agentId || (event.externalId && a.externalId === event.externalId),
        );
        if (!matched) return;
        const handler = staticHandlers.get(matched.id) ?? (matched.externalId ? staticHandlers.get(matched.externalId) : undefined);
        if (!handler) {
          gw.sendStaticHead({
            requestId: event.requestId,
            agentId: matched.id,
            status: 501,
            code: 'STATIC_SERVE_UNSUPPORTED',
            error: 'Static serve is not supported by this bot',
          });
          gw.sendStaticEnd({
            requestId: event.requestId,
            agentId: matched.id,
            ok: false,
            totalBytes: 0,
            code: 'STATIC_SERVE_UNSUPPORTED',
            error: 'Static serve is not supported by this bot',
          });
          return;
        }
        void handler.handleRequest(
          { ...event, agentId: matched.id },
          {
            sendHead: (payload) => gw.sendStaticHead(payload),
            sendChunk: (payload) => gw.sendStaticChunk(payload),
            sendEnd: (payload) => gw.sendStaticEnd(payload),
          },
        );
      },
      onStaticAbort: (event) => {
        const matched = group.agents.find((a) => a.id === event.agentId);
        if (!matched) return;
        const handler = staticHandlers.get(matched.id) ?? (matched.externalId ? staticHandlers.get(matched.externalId) : undefined);
        handler?.abortRequest(event.requestId, event.reason);
      },
      onDelegateRequest: (event) => {
        const matched = group.agents.find(
          (a) => a.id === event.targetAgentId || (event.targetExternalId && a.externalId === event.targetExternalId),
        );
        if (!matched) return;
        if (!options.onDelegateRequest) {
          gw.sendDelegateComplete({
            delegationId: event.delegationId,
            agentId: matched.id,
            status: 'failed',
            error: 'Cross-device delegation handler is not enabled on this bridge',
          });
          return;
        }
        options.onDelegateRequest(
          { ...event, targetAgentId: matched.id, targetExternalId: matched.externalId ?? event.targetExternalId },
          {
            sendProgress: (payload) => gw.sendDelegateProgress(payload),
            sendComplete: (payload) => gw.sendDelegateComplete(payload),
          },
        );
      },
      onDelegateProgress: (event) => {
        options.onDelegateProgress?.(event);
      },
      onDelegateComplete: (event) => {
        options.onDelegateComplete?.(event);
      },
      onDelegateCancel: (event) => {
        options.onDelegateCancel?.(event);
      },
    });
    for (const [index, descriptor] of group.agents.entries()) {
      const externalId = descriptor.externalId!;
      refreshers.set(externalId, async (agent, opts) => {
        const current = group.agents[index]!;
        const needsProvisionSync =
          agent.name !== current.name ||
          agent.description !== current.description ||
          agent.cliId !== current.cliId ||
          (agent.workingDir ?? undefined) !== (current.workingDir ?? undefined);
        if (needsProvisionSync) {
          const next = await register(agent, false);
          group.agents[index] = next.descriptor;
        } else {
          const { systemPrompt: _systemPrompt, omitExplicitAgentId: _omit, localStaticServeRoots: _roots, ...entry } = agent;
          group.agents[index] = {
            ...entry,
            id: current.id,
            externalId,
          };
        }
        staticHandlers.get(current.id)?.abortAll('client_closed');
        createStaticHandlerFor(group.agents[index]!, agent.localStaticServeRoots);
        // Reannounce capabilities/description/runtime on this socket. A reconnect also uses this array.
        if (opts?.sendHello !== false) {
          gw.send({ type: 'bot.hello', payload: { adapterType: 'gateway', agents: group.agents } });
        }
      });
    }
    for (const descriptor of group.agents) gatewayByBotId.set(descriptor.id, gw);
    gateways.push(gw);
  }

  return {
    agentIds: provisionedEntries.map((e) => e.descriptor.id),
    activeTurnCount() {
      return activeTurns.size;
    },
    isDraining() {
      return draining;
    },
    sdkFor(botId: string) {
      return sdksByBotId.get(botId);
    },
    sendDelegateCancel(botId: string, payload: BotDelegateCancelPayload): boolean {
      const gw = gatewayByBotId.get(botId);
      return gw ? gw.sendDelegateCancel(payload) : false;
    },
    async reportSubProgress(
      messageId: string,
      subId: string,
      sourceLabel: string,
      snapshot: AgentProgressSnapshot | undefined,
      outcome?: 'done' | 'failed' | 'cancelled',
      milestoneLabel?: string,
      resultSummary?: string,
    ): Promise<boolean> {
      const reporter = activeTurnSubProgress.get(messageId);
      if (!reporter) return false;
      await reporter(subId, sourceLabel, snapshot, outcome, milestoneLabel, resultSummary);
      return true;
    },
    async reportExplicitProgress(messageId: string, text: string): Promise<boolean> {
      const reporter = activeTurnExplicitProgress.get(messageId);
      if (!reporter) return false;
      return await reporter(text);
    },
    touchTurnActivity(messageId: string): boolean {
      const touch = activeTurnTouchActivity.get(messageId);
      if (!touch) return false;
      touch();
      return true;
    },
    async refreshAgent(agent: LocalAgentDescriptor, opts?: { sendHello?: boolean }) {
      const refresh = refreshers.get(agent.id);
      if (!refresh) throw new Error('Unknown gateway agent: ' + agent.id);
      await refresh(agent, opts);
    },
    reconnectAll() {
      if (draining || controller.signal.aborted) return;
      for (const gw of gateways) gw.reconnectNow();
    },
    async drain(timeoutMs?: number): Promise<{ drained: boolean; remaining: number }> {
      draining = true;
      // Close inbound WS connections so the server stops routing new turns here,
      // while keeping controller un-aborted so in-flight turns finish and POST their replies.
      for (const gw of gateways) gw.close();
      if (activeTurns.size === 0 && activeAbsorptions === 0) return { drained: true, remaining: 0 };

      // Explicit caller-supplied wall-clock cap (e.g. `bub restart --timeout-ms <ms>`):
      // honor strictly, including 0ms for immediate cutover.
      if (timeoutMs !== undefined) {
        if (Number.isFinite(timeoutMs) && timeoutMs <= 0) {
          return { drained: false, remaining: activeTurns.size + activeAbsorptions };
        }
        await new Promise<void>((resolve) => {
          let timer: ReturnType<typeof setTimeout> | undefined;
          let settled = false;
          const done = () => {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            drainWaiters.delete(done);
            signal.removeEventListener('abort', done);
            resolve();
          };
          drainWaiters.add(done);
          signal.addEventListener('abort', done, { once: true });
          if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
            timer = setTimeout(done, timeoutMs);
          }
          if ((activeTurns.size === 0 && activeAbsorptions === 0) || signal.aborted) done();
        });
        return {
          drained: activeTurns.size === 0 && activeAbsorptions === 0,
          remaining: activeTurns.size + activeAbsorptions,
        };
      }

      // Activity-aware default drain: keep in-flight turns alive while any remaining turn
      // makes real progress (local output/transcript/progress OR post-handover cross-daemon
      // delegate/post), bounded by an idle-stall timeout and an absolute safety ceiling.
      lastDrainActivityAt = Date.now();
      const drainIdleMs = resolveDrainIdleTimeoutMs(resolveTurnIdleTimeoutMs(options.turnIdleTimeoutMs));
      const drainMaxMs = resolveDrainMaxTimeoutMs();
      await new Promise<void>((resolve) => {
        let idleTimer: ReturnType<typeof setTimeout> | undefined;
        let maxTimer: ReturnType<typeof setTimeout> | undefined;
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          if (idleTimer) clearTimeout(idleTimer);
          if (maxTimer) clearTimeout(maxTimer);
          drainWaiters.delete(done);
          signal.removeEventListener('abort', done);
          resolve();
        };
        const checkIdle = () => {
          if (settled) return;
          if ((activeTurns.size === 0 && activeAbsorptions === 0) || signal.aborted) {
            done();
            return;
          }
          for (const sync of activeTurnSyncCrossDaemonActivity.values()) {
            sync();
          }
          const remainingIdle = drainIdleMs - (Date.now() - lastDrainActivityAt);
          if (remainingIdle <= 0) {
            done();
            return;
          }
          const nextDelay = Math.min(remainingIdle, Math.max(50, Math.floor(drainIdleMs / 4)));
          idleTimer = setTimeout(checkIdle, nextDelay);
        };
        drainWaiters.add(done);
        signal.addEventListener('abort', done, { once: true });
        if (Number.isFinite(drainMaxMs) && drainMaxMs > 0) {
          maxTimer = setTimeout(done, drainMaxMs);
        }
        if (Number.isFinite(drainIdleMs) && drainIdleMs > 0) {
          const initialDelay = Math.min(drainIdleMs, Math.max(50, Math.floor(drainIdleMs / 4)));
          idleTimer = setTimeout(checkIdle, initialDelay);
        }
        if ((activeTurns.size === 0 && activeAbsorptions === 0) || signal.aborted) done();
      });
      return {
        drained: activeTurns.size === 0 && activeAbsorptions === 0,
        remaining: activeTurns.size + activeAbsorptions,
      };
    },
    async stopAndReportInterrupted(reason = '本地 bub 已停止/重启，本次回复已中断'): Promise<void> {
      const interrupted = [...activeTurnMeta.entries()];
      controller.abort();
      for (const handler of staticHandlers.values()) handler.abortAll('client_closed');
      provider.stop();
      for (const gw of gateways) gw.close();
      if (!interrupted.length) return;
      await Promise.allSettled(
        interrupted.map(async ([messageId, meta]) => {
          try {
            clearCrossDaemonTurnActivity(options.stateDir, messageId);
            if (sendLedger.hasFinal(messageId)) {
              journal.remove(messageId);
              return;
            }
            await meta.sdk.completeBotTurn(
              messageId,
              { content: reason, status: 'interrupted' },
              { signal: AbortSignal.timeout(3_000) },
            );
            journal.remove(messageId);
          } catch {
            /* Best-effort immediate settlement; journal retains unacknowledged turns if server is unreachable. */
          }
        }),
      );
    },
    stop: () => {
      controller.abort();
      for (const handler of staticHandlers.values()) handler.abortAll('client_closed');
      provider.stop();
      for (const gw of gateways) gw.close();
    },
  };
}
