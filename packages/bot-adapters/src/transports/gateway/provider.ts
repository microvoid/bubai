import type { TurnLimiter } from '../../core/process/index.js';
import type { TurnFiles } from './attachments.js';
import type {
  AgentRuntimeConfig,
  AgentRuntimePatch,
  BotDelegateCancelPayload,
  BotDelegateCompletePayload,
  BotDelegateProgressPayload,
  BotDelegateRequestEvent,
  BotGatewayAgentDescriptor,
  BotTurnRequestedEvent,
  BubaiClient,
  MessageAttachment,
} from '@bubai/chat-client';
import type { AgentProgressSnapshot } from '../../core/progress/index.js';
import type { CoalescedInboxEntry, PendingTurn, TurnCompletion } from './turn-journal.js';
import type { TurnSendLedgerEntry } from './turn-send-ledger.js';

export type CoalescedTurnItem = CoalescedInboxEntry;

export interface SteerTurnInput {
  turnId: string;
  triggerMessage: BotTurnRequestedEvent['triggerMessage'];
  localInputPaths: string[];
  event: BotTurnRequestedEvent;
  arrivedAt: number;
}

export interface SteerTurnResult {
  accepted: boolean;
  reason?: string;
}

const MAX_SET_TIMEOUT_MS = 2_147_483_647;

export function formatTimeoutDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0ms';
  if (ms < 1_000) return `${Math.max(1, Math.round(ms))}ms`;
  if (ms % 3_600_000 === 0) return `${ms / 3_600_000}h`;
  if (ms % 60_000 === 0) return `${ms / 60_000}m`;
  if (ms % 1_000 === 0) return `${ms / 1_000}s`;
  if (ms < 60_000) return `${(ms / 1_000).toFixed(1).replace(/\.0$/, '')}s`;
  return `${Math.round(ms / 1_000)}s`;
}

function buildTurnTimeoutError(maxDurationMs?: number): DOMException {
  if (maxDurationMs !== undefined && Number.isFinite(maxDurationMs) && maxDurationMs > 0) {
    return new DOMException(
      `Turn timed out: exceeded configured max duration limit (${formatTimeoutDuration(maxDurationMs)}) while still running`,
      'TimeoutError',
    );
  }
  return new DOMException('Turn timed out: exceeded turn deadline', 'TimeoutError');
}

export function turnAbortSignal(
  signal: AbortSignal,
  deadline?: number,
  maxDurationMs?: number,
): AbortSignal {
  if (deadline === undefined || !Number.isFinite(deadline) || signal.aborted) return signal;
  const remaining = deadline - Date.now();
  if (remaining <= 0) return AbortSignal.abort(buildTurnTimeoutError(maxDurationMs));

  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const onParentAbort = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    controller.abort(signal.reason);
  };
  const schedule = (waitMs: number) => {
    if (waitMs > MAX_SET_TIMEOUT_MS) {
      timer = setTimeout(() => {
        timer = undefined;
        const nextLeft = deadline - Date.now();
        if (nextLeft <= 0) {
          signal.removeEventListener('abort', onParentAbort);
          controller.abort(buildTurnTimeoutError(maxDurationMs));
        } else {
          schedule(nextLeft);
        }
      }, MAX_SET_TIMEOUT_MS);
    } else {
      timer = setTimeout(() => {
        timer = undefined;
        signal.removeEventListener('abort', onParentAbort);
        controller.abort(buildTurnTimeoutError(maxDurationMs));
      }, waitMs);
    }
    timer.unref?.();
  };
  signal.addEventListener('abort', onParentAbort, { once: true });
  schedule(remaining);
  return controller.signal;
}

export type LocalAgentDescriptor = BotGatewayAgentDescriptor & {
  systemPrompt?: string;
  /** When true, omit explicit `agentId` during `provisionAgent` so the server allocates/reuses an org-scoped ID by `(organizationId, adapterType, externalId)`. */
  omitExplicitAgentId?: boolean;
  localStaticServeRoots?: readonly { id: string; dir: string; writable?: boolean }[];
};
export interface DelegateRequestHelpers {
  sendProgress(payload: BotDelegateProgressPayload): boolean;
  sendComplete(payload: BotDelegateCompletePayload): boolean;
}

export type GatewayOptions = {
  stateDir: string;
  limiter?: TurnLimiter;
  serverUrl: string;
  token?: string;
  botToken?: string;
  channelRef?: string;
  community?: string;
  autoReply?: boolean;
  onDisconnect?: (agentIds: string[]) => void;
  onReady?: (info: { agentIds: string[]; connectionId: string }) => void;
  /** Handle an inbound server-relayed cross-device delegation request targeting an agent on this bridge. */
  onDelegateRequest?: (event: BotDelegateRequestEvent, helpers: DelegateRequestHelpers) => void;
  /** Receive live progress streamed from a remote delegated target bot. */
  onDelegateProgress?: (event: BotDelegateProgressPayload) => void;
  /** Receive terminal completion from a remote delegated target bot. */
  onDelegateComplete?: (event: BotDelegateCompletePayload) => void;
  /** Receive cancellation for an inbound remote delegation executing on this bridge. */
  onDelegateCancel?: (event: BotDelegateCancelPayload) => void;
  /** Interval (ms) for /ws/bot gateway ping frames (which also report activeTurnIds). Default 25_000. */
  gatewayHeartbeatMs?: number;
  /** Interval (ms) for turn liveness heartbeat while executing a turn. Default 60_000. Set 0 to disable. */
  turnHeartbeatIntervalMs?: number;
  /** Max time (ms) without real agent activity (progress/stdout/IPC) before stopping heartbeat and aborting a hung turn. Default 900_000 (15m). Set 0 to disable. */
  turnIdleTimeoutMs?: number;
};

export interface TurnContext {
  signal?: AbortSignal;
  initial: PendingTurn;
  sdk?: BubaiClient;
  /** Scoped bot gateway token (e.g. `bot_...`) bound to this agent's active gateway connection. */
  readonly gatewayToken?: string;
  files?: TurnFiles;
  event?: BotTurnRequestedEvent;
  /** When executing a Single-Inbox Coalesced follow-up turn, contains all absorbed items in arrival order. */
  coalescedItems?: readonly CoalescedTurnItem[];
  /** When true, this turn runs as an isolated read-only sidecar copy alongside a busy host turn. */
  readOnlySidecar?: boolean;
  /** The host thread's primary `bindingKey` when `readOnlySidecar` is true. */
  sidecarParentBindingKey?: string;
  /** The active host turnId when `readOnlySidecar` is true. */
  sidecarHostTurnId?: string;
  progress(snapshot: AgentProgressSnapshot): Promise<void>;
  /** Report raw agent output/IPC activity (resets the idle-stall detector without emitting a progress card update). */
  activity?(): void;
  /** Effective idle-stall timeout (ms) for this turn, allowing adapters to scale liveness polling cleanly. */
  idleTimeoutMs?: number;
}

export interface TurnSettledInfo {
  event?: BotTurnRequestedEvent;
  turn: PendingTurn;
  completion: TurnCompletion;
  replyMessageId?: string;
  suppressedByLedger: boolean;
  ledgerEntry?: TurnSendLedgerEntry;
  uploadedAttachments: MessageAttachment[];
  persistedOutputPaths: string[];
  /** Trigger message IDs ingested via Mid-Turn Live Steer during this turn. */
  steeredTriggerMessageIds?: string[];
  /** Trigger message IDs merged into this Single-Inbox Coalesced follow-up turn. */
  coalescedTriggerMessageIds?: string[];
  /** True when this turn ran as a read-only sidecar copy (must not overwrite main session seen IDs). */
  readOnlySidecar?: boolean;
  sidecarParentBindingKey?: string;
  sidecarHostTurnId?: string;
}

export interface ThreadExportRequest {
  requestId: string;
  agentId: string;
  externalId?: string | null;
  cliId?: string | null;
  sessionId?: string | null;
  channelId?: string | null;
  threadId?: string | null;
  messageId: string;
}

export type ThreadExportResponse =
  | {
      ok: true;
      cliId: string;
      sessionId: string;
      format: string;
      filename: string;
      contentType: string;
      rawJson: string;
      byteLength: number;
    }
  | {
      ok: false;
      code: string;
      error: string;
    };

export interface LocalRuntimeProvider {
  discoverAgents(): Promise<LocalAgentDescriptor[]>;
  prepareTurn(event: BotTurnRequestedEvent): PendingTurn;
  limiterFor?(turn: PendingTurn, event?: BotTurnRequestedEvent): TurnLimiter | undefined;
  supportsLiveSteer?(agentId: string, event?: BotTurnRequestedEvent): boolean;
  /** Whether the agent's runtime enforces native `read-only` sandboxing for parallel sidecar Q&A. */
  supportsReadOnlySidecar?(agentId: string, event?: BotTurnRequestedEvent): boolean;
  /** Whether the agent itself is configured as `read-only` (so sidecar permission denials are policy denials, not sidecar downgrades). */
  isAgentReadOnly?(agentId: string, event?: BotTurnRequestedEvent): boolean;
  trySteerTurn?(bindingKey: string, input: SteerTurnInput): Promise<SteerTurnResult>;
  drainUnconsumedSteers?(bindingKey: string): string[];
  /** Gracefully cancel an in-flight turn on `bindingKey` while preserving session state when possible. */
  cancelTurn?(bindingKey: string, reason?: string): Promise<boolean> | boolean;
  executeTurn(ctx: TurnContext): Promise<TurnCompletion>;
  onTurnSettled?(info: TurnSettledInfo): void | Promise<void>;
  onAskAnswered?: Parameters<BubaiClient['connectBotGateway']>[0]['onAskAnswered'];
  onRuntimeUpdate?(externalId: string, patch: AgentRuntimePatch): Promise<AgentRuntimeConfig>;
  onThreadExport?(externalId: string, request: ThreadExportRequest): Promise<ThreadExportResponse>;
  stop(): void;
}
