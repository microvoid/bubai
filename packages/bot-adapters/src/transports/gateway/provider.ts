import type { TurnLimiter } from '../../core/process/index.js';
import type { TurnFiles } from './attachments.js';
import type {
  AgentRuntimeConfig,
  AgentRuntimePatch,
  BotGatewayAgentDescriptor,
  BotTurnRequestedEvent,
  BubaiClient,
} from '@buzz-botmux/chat-client';
import type { AgentProgressSnapshot } from '../../core/progress/index.js';
import type { PendingTurn, TurnCompletion } from './turn-journal.js';

export function turnAbortSignal(signal: AbortSignal, deadline?: number): AbortSignal {
  if (deadline === undefined || signal.aborted) return signal;
  const remaining = deadline - Date.now();
  if (remaining <= 0) return AbortSignal.abort(new DOMException('Turn timed out', 'TimeoutError'));
  return AbortSignal.any([signal, AbortSignal.timeout(remaining)]);
}

export type LocalAgentDescriptor = BotGatewayAgentDescriptor & { systemPrompt?: string };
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
  /** Interval (ms) for turn liveness heartbeat while executing a turn. Default 60_000. Set 0 to disable. */
  turnHeartbeatIntervalMs?: number;
  /** Max time (ms) without real agent activity (progress/stdout/IPC) before stopping heartbeat and aborting a hung turn. Default 900_000 (15m). Set 0 to disable. */
  turnIdleTimeoutMs?: number;
};

export interface TurnContext {
  signal?: AbortSignal;
  initial: PendingTurn;
  sdk?: BubaiClient;
  files?: TurnFiles;
  event?: BotTurnRequestedEvent;
  progress(snapshot: AgentProgressSnapshot): Promise<void>;
  /** Report raw agent output/IPC activity (resets the idle-stall detector without emitting a progress card update). */
  activity?(): void;
}

export interface LocalRuntimeProvider {
  discoverAgents(): Promise<LocalAgentDescriptor[]>;
  prepareTurn(event: BotTurnRequestedEvent): PendingTurn;
  limiterFor?(turn: PendingTurn, event?: BotTurnRequestedEvent): TurnLimiter | undefined;
  executeTurn(ctx: TurnContext): Promise<TurnCompletion>;
  onAskAnswered?: Parameters<BubaiClient['connectBotGateway']>[0]['onAskAnswered'];
  onRuntimeUpdate?(externalId: string, patch: AgentRuntimePatch): Promise<AgentRuntimeConfig>;
  stop(): void;
}
