import type {
  AgentRuntimeConfig,
  AgentRuntimeSchema,
  BotGatewayStaticServeDescriptor,
  BotTurnStaticServeContext,
} from '@bubx/bot-adapters/runtimes/cli/schema';
import type {
  BotmuxHealthStatus,
  BotmuxPendingAsk,
  BotmuxSession,
  BuzzTurnContext,
  DashboardAskAnswerRequest,
} from '@bubx/bot-adapters/runtimes/botmux/client';
import type { MessageAttachment } from '@bubai/db';
import type { ChannelSharedContext } from '../services/channel-shared-context.service.js';

export type AgentAdapterType = 'botmux' | 'gateway' | 'webhook';

export type AgentCapability =
  | 'progress_steps'
  | 'interactive_ask'
  | 'terminal_attach'
  | 'session_control'
  | 'streaming'
  | (string & {});

export interface AgentRegistrationInput {
  agentId: string;
  organizationId?: string | null;
  ownerUserId?: string | null;
  adapterType?: AgentAdapterType;
  externalId?: string | null;
  defaultName?: string | null;
  displayName?: string | null;
  description?: string | null;
  systemPrompt?: string | null;
  avatarUrl?: string | null;
  cliId?: string | null;
  workingDir?: string | null;
  capabilities?: AgentCapability[] | null;
  runtimeConfig?: AgentRuntimeConfig | null;
  webhookUrl?: string | null;
  webhookSecret?: string | null;
  touchLastSeen?: boolean;
}

export interface AgentRuntimePresence {
  online: boolean;
  reconnecting?: boolean;
  adapterType: AgentAdapterType;
  capabilities?: string[];
  cliId?: string | null;
  workingDir?: string | null;
  defaultName?: string | null;
  runtime?: AgentRuntimeConfig;
  runtimeSchema?: AgentRuntimeSchema;
  staticServe?: BotGatewayStaticServeDescriptor;
}

export interface ResolvedAgent {
  id: string;
  organizationId: string | null;
  ownerUserId: string | null;
  name: string;
  defaultName: string;
  adapterType: AgentAdapterType;
  externalId: string | null;
  cliId: string;
  workingDir: string | null;
  description: string | null;
  systemPrompt: string | null;
  avatarUrl: string | null;
  capabilities: string[];
  runtime?: AgentRuntimeConfig;
  runtimeSchema?: AgentRuntimeSchema;
  webhookUrl: string | null;
  webhookSecret: string | null;
  archived: boolean;
  online: boolean;
  reconnecting?: boolean;
  lastSeenAt: number | null;
  createdAt?: number | null;
  updatedAt: number | null;
}

export type StandardTurnAttachment = MessageAttachment & {
  sourceMessageId?: string;
  sourceIndex?: number;
};

export interface StandardTurnEvent {
  eventId: string;
  type: 'turn.requested';
  botId: string;
  externalId?: string | null;
  turnId: string;
  channel: {
    id: string;
    name: string;
    kind: string;
    topic: string;
    replyMode: string;
  };
  threadId?: string;
  triggerMessage: {
    id: string;
    senderId: string;
    senderName: string;
    senderRole?: 'human' | 'agent';
    content: string;
    createdAt?: number;
    attachments: StandardTurnAttachment[];
    replyTo?: {
      id: string;
      sender: string;
      senderId?: string;
      role: 'human' | 'agent';
      content: string;
      createdAt?: number;
      attachments?: StandardTurnAttachment[];
    };
  };
  replyTarget: {
    channelId: string;
    threadId?: string;
    messageId: string;
  };
  systemPrompt?: string;
  history: BuzzTurnContext['messages'];
  historyMeta?: {
    omittedAncestorCount?: number;
    postForkMainCount?: number;
  };
  channelContext?: ChannelSharedContext;
  outboundApi: {
    endpoint: string;
    progressEndpoint: string;
    cliScriptPath?: string;
    botId: string;
    channelId: string;
    threadId?: string;
    placeholderMessageId: string;
    asyncPush?: boolean;
  };
  staticServe?: BotTurnStaticServeContext;
}

export interface TurnDispatchRequest {
  agent: ResolvedAgent;
  turnId: string;
  channel: StandardTurnEvent['channel'];
  threadId?: string;
  replyThreadId: string | null;
  triggerMessage: StandardTurnEvent['triggerMessage'];
  promptWithAttachments: string;
  history: BuzzTurnContext['messages'];
  historyMeta?: StandardTurnEvent['historyMeta'];
  channelContext?: StandardTurnEvent['channelContext'];
  outboundApi: StandardTurnEvent['outboundApi'];
  staticServe?: BotTurnStaticServeContext;
  turnStartedAt: number;
}

export interface TurnDispatchResult {
  ok: boolean;
  adapterType: AgentAdapterType;
  sessionId?: string;
  triggerId?: string;
  parallel?: boolean;
  adapterMeta?: Record<string, unknown>;
  error?: string;
}

export interface AgentAdapter {
  readonly type: AgentAdapterType;
  isAgentOnline(agentId: string): boolean;
  getAgentPresence(agentId: string): AgentRuntimePresence | null;
  dispatchTurn(req: TurnDispatchRequest): Promise<TurnDispatchResult>;
  answerAsk?(req: DashboardAskAnswerRequest): Promise<{ ok: boolean; status: number; body: unknown }>;
  getSessions?(): Promise<BotmuxSession[]>;
  getPendingAsks?(): Promise<BotmuxPendingAsk[]>;
  checkHealth?(): Promise<BotmuxHealthStatus>;
}
