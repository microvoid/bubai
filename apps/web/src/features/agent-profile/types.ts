import type {
  AgentDelegateVisibility,
  AgentResponseStyle,
  AgentRuntimeConfig,
  AgentRuntimeFieldKey,
  AgentRuntimeFieldSchema,
  AgentRuntimePatch,
  AgentRuntimeSchema,
  RuntimeFieldOption,
} from '@bubai/chat-client';

export type {
  AgentDelegateVisibility,
  AgentResponseStyle,
  AgentRuntimeConfig,
  AgentRuntimeFieldKey,
  AgentRuntimeFieldSchema,
  AgentRuntimePatch,
  AgentRuntimeSchema,
  RuntimeFieldOption,
};

export type TriggerMode = 'mention' | 'always' | 'smart';

export type AcceptUserMode = 'all' | 'owner_only' | 'allowlist';

export interface AcceptUserPolicy {
  mode: AcceptUserMode;
  allowedUserIds?: string[];
  blockedUserIds?: string[];
}

export interface EffectiveReplyPolicy {
  triggerMode: TriggerMode;
  smartGuide: string | null;
  acceptUsers: AcceptUserPolicy;
  source: {
    triggerMode: 'channel' | 'legacy_auto_reply' | 'agent_default' | 'channel_kind_default';
    smartGuide: 'channel' | 'agent_default' | 'none';
    acceptUsers: 'channel' | 'agent_default' | 'default';
  };
}

export interface ChannelReplyPolicyItem {
  channelId: string;
  channelName: string;
  channelKind: string;
  override: {
    triggerMode: TriggerMode | null;
    smartGuide: string | null;
    acceptUsers: AcceptUserPolicy | null;
    autoReply: boolean;
  };
  effective: EffectiveReplyPolicy;
}

export interface SmartGateDecisionItem {
  agentId: string;
  action: 'reply' | 'skip' | 'react' | 'fallback_cli';
  confidence: number;
  emoji?: string;
  reason: string;
  latencyMs: number;
  timestamp: string;
  channelId: string;
  messageId: string;
}

export interface AgentReplyPoliciesResponse {
  agentId: string;
  ownerUserId: string | null;
  defaults: {
    defaultTriggerMode: TriggerMode;
    defaultSmartGuide: string | null;
    defaultAcceptUsers: AcceptUserPolicy | null;
  };
  channels: ChannelReplyPolicyItem[];
  recentGateDecisions: SmartGateDecisionItem[];
}

export interface AgentChannelItem {
  channelId: string;
  name: string;
  topic: string;
  kind: 'channel' | 'dm';
  autoReply: boolean;
  sessionId?: string;
}

export interface AgentSessionItem {
  sessionId: string;
  larkAppId?: string;
  botName?: string;
  cliId?: string;
  state?: string;
  status?: string;
  title?: string;
  workingDir?: string;
  createdAt?: string | number;
  spawnedAt?: number;
  lastMessageAt?: number;
  lastActivityAt?: number;
  channelId?: string;
  channelName?: string;
  channelKind?: string;
}

export interface AgentRecentMessage {
  id: string;
  channelId: string;
  channelName: string;
  channelKind: string;
  content: string;
  botmuxSessionId?: string;
  createdAt: number;
}

export interface AgentPendingAsk {
  askId: string;
  sessionId?: string;
  larkAppId: string;
  botName?: string;
  title?: string;
  prompt?: string;
}

export interface AgentDetail {
  id: string;
  name: string;
  botName: string;
  cliId: string;
  status: 'online' | 'offline';
  workingDir: string | null;
  description: string;
  systemPrompt: string;
  avatarUrl: string;
  archived: boolean;
  updatedAt: number | null;
  canManage?: boolean;
  canManageRuntime?: boolean;
  runtime?: AgentRuntimeConfig;
  runtimeSchema?: AgentRuntimeSchema;
  channels: AgentChannelItem[];
  sessions: AgentSessionItem[];
  pendingAsks: AgentPendingAsk[];
  recentMessages: AgentRecentMessage[];
}

export interface AgentUpdateInput {
  displayName?: string | null;
  description?: string | null;
  systemPrompt?: string | null;
  avatarUrl?: string | null;
  archived?: boolean;
}

export type AgentProfileTab = 'overview' | 'channels' | 'schedules' | 'activity';
export type AgentProfileView =
  | 'summary'
  | 'session-history'
  | 'channel-policy'
  | 'smart-decisions';
