import type {
  Channel,
  ChannelMember,
  ChannelRead,
  Message,
  MessageReaction,
  SidebarGroup,
} from './generated/prisma/client.js';

export type AgentProgressStepKind =
  | 'read'
  | 'shell'
  | 'task'
  | 'search'
  | 'edit'
  | 'web'
  | 'tool'
  | 'thought'
  | 'phase';

export type AgentProgressStepStatus = 'running' | 'done' | 'failed' | 'cancelled';

export interface AgentProgressStep {
  id: string;
  kind: AgentProgressStepKind;
  label: string;
  status: AgentProgressStepStatus;
  detail?: string;
}

export type AgentProgressNarrativeKind = 'thought' | 'phase' | 'action';

export interface AgentProgressSubStep {
  id: string;
  kind: AgentProgressStepKind;
  label: string;
  detail?: string;
  status: AgentProgressStepStatus;
}

export interface AgentProgressNarrativeItem {
  id: string;
  kind: AgentProgressNarrativeKind;
  text: string;
  fullText?: string;
  actor?: string;
  status: AgentProgressStepStatus;
  startedAt?: number;
  finishedAt?: number;
  currentAction?: string;
  children?: AgentProgressSubStep[];
  resultSummary?: string;
}

export interface AgentProgressSnapshot {
  activeLabel?: string;
  toolCount: number;
  steps: AgentProgressStep[];
  narrative?: AgentProgressNarrativeItem[];
  updatedAt?: number;
}

export type MessageCardStatus =
  | 'running'
  | 'waiting_approval'
  | 'completed'
  | 'failed'
  | 'interrupted'
  | 'timeout'
  | 'dispatch_failed';

export type TurnUsageSource =
  | 'official_gateway'
  | 'pi_sdk'
  | 'cli_stream'
  | 'remote_bot';

export interface TurnUsageSnapshot {
  v: 1;
  provider?: string;
  model?: string;
  totalTokens: number;
  uncachedInputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
  cacheHitRate?: number;
  durationMs?: number;
  outputTokensPerSec?: number;
  contextWindowTokens?: number;
  contextUsageRate?: number;
  costUsd?: number;
  llmCalls?: number;
  source: TurnUsageSource;
}

export interface MessageCardData {
  title: string;
  status: MessageCardStatus;
  phase?: 'connecting' | 'thinking';
  parallel?: boolean;
  triggerMessageId?: string;
  attachmentSourceId?: string;
  startedAt?: number;
  finishedAt?: number;
  summary?: string;
  timedOutBy?: 'server' | 'agent';
  progress?: AgentProgressSnapshot;
  usage?: TurnUsageSnapshot;
}

export type MessageAttachmentKind = 'file' | 'bundle' | 'live_mount';

export type MessageAttachmentPreviewKind = 'static-file' | 'static-site' | 'inline-doc';

export interface MessageAttachmentStaticMeta {
  installationId?: string;
  bundleId?: string;
  botId?: string;
  mount?: string;
  relPath?: string;
  entryFile?: string;
  mode?: 'gateway_tunnel' | 'upstream_http' | 'hosted_snapshot' | 'upload';
  expiresAt?: string;
}

export interface MessageAttachment {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  url: string;
  kind?: MessageAttachmentKind;
  downloadUrl?: string;
  width?: number;
  height?: number;
  durationMs?: number;
  previewUrl?: string;
  previewKind?: MessageAttachmentPreviewKind;
  staticMeta?: MessageAttachmentStaticMeta;
}

// The bridge may deliver an accepted turn after its gateway connection has gone away.
export interface AsyncAgentTurnContext {
  threadId: string | null;
  triggerMessageId?: string;
  agentRequestId: string | null;
  attachmentSourceId?: string | null;
  botId: string;
  botName: string;
  startedAt: number;
  phase: 'connecting' | 'thinking' | 'working';
  progress?: AgentProgressSnapshot;
  initialAdapterMeta: Record<string, unknown> | null;
  nextHop: number;
  parallel?: boolean;
  silent?: boolean;
}

export type TriggerMode = 'mention' | 'always' | 'smart';
export type ChannelAutoTitleStatus = 'untitled' | 'auto' | 'manual';

export interface AcceptUserPolicy {
  mode: 'all' | 'owner_only' | 'allowlist';
  allowedUserIds?: string[];
  blockedUserIds?: string[];
}

export type ChannelRecord = Channel;
export type ChannelReadRecord = ChannelRead;
export type SidebarGroupRecord = SidebarGroup;
export type MessageReactionRecord = MessageReaction;

export type ChannelMemberRecord = Omit<ChannelMember, 'triggerMode' | 'acceptUsers'> & {
  triggerMode: TriggerMode | null;
  acceptUsers: AcceptUserPolicy | null;
};

export type MessageRecord = Omit<Message, 'card' | 'attachments' | 'adapterMeta' | 'activityAt'> & {
  card: MessageCardData | null;
  attachments: MessageAttachment[] | null;
  adapterMeta: Record<string, unknown> | null;
  activityAt?: Date | null;
};
