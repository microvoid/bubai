import type { MessageAttachment } from '@bubai/db';
import type { AgentProgressSnapshot } from '@bubx/bot-adapters/progress';
import type { DelegateVisibility } from '@bubx/bot-adapters/runtimes/cli/schema';
import type {
  BotGatewayWsData,
  GatewaySocket,
} from '../../../realtime/interfaces/gateway-socket.interface.js';

export type BotDelegationStatus = 'running' | 'completed' | 'failed' | 'cancelled' | 'timeout';

export interface BotDelegationRecord {
  delegationId: string;
  status: BotDelegationStatus;
  parentBotId: string;
  targetAgentId: string;
  targetExternalId?: string | null;
  targetName: string;
  targetCliId?: string | null;
  channelId?: string | null;
  threadId?: string | null;
  title?: string;
  sessionKey?: string;
  sessionId?: string;
  content?: string;
  error?: string;
  attachments?: MessageAttachment[];
  progress?: AgentProgressSnapshot;
  durationMs?: number;
  startedAt: number;
  finishedAt?: number;
}

export interface DelegationCapableSocketState {
  ws: GatewaySocket<BotGatewayWsData>;
  connectionId: string;
  externalId?: string | null;
  capabilities: string[];
  online: boolean;
}

export interface DelegationArtifactMeta {
  attachment: MessageAttachment;
  storedName: string;
  objectKey?: string | null;
}

export interface DispatchDelegationParams {
  organizationId: string | null;
  parentBotId: string;
  parentBotName: string;
  parentTurnId?: string;
  targetAgentId: string;
  targetExternalId?: string | null;
  targetName: string;
  targetCliId?: string | null;
  channelId?: string | null;
  threadId?: string | null;
  privateChannelId?: string | null;
  prompt: string;
  title?: string;
  sessionKey?: string;
  depth: number;
  visibility: DelegateVisibility;
  model?: string;
  reasoningEffort?: string;
  timeoutMs?: number;
}

export interface TrackedDelegation {
  delegationId: string;
  status: BotDelegationStatus;
  organizationId: string | null;
  parentBotId: string;
  parentBotName: string;
  parentTurnId?: string;
  targetAgentId: string;
  targetExternalId?: string | null;
  targetName: string;
  targetCliId?: string | null;
  targetConnectionId: string;
  channelId: string | null;
  threadId: string | null;
  privateChannelId: string | null;
  title?: string;
  sessionKey?: string;
  sessionId?: string;
  depth: number;
  visibility: DelegateVisibility;
  content?: string;
  error?: string;
  attachments: MessageAttachment[];
  artifactsById: Map<string, DelegationArtifactMeta>;
  progress?: AgentProgressSnapshot;
  startedAt: number;
  finishedAt?: number;
  durationMs?: number;
  timer?: ReturnType<typeof setTimeout>;
  gcTimer?: ReturnType<typeof setTimeout>;
}

export type ResolveAgentSocket = (agentId: string) => DelegationCapableSocketState | undefined;
