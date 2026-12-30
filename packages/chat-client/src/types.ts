export interface OfficialLlmInfo {
  enabled: boolean;
  provider: 'bubai';
  defaultModel: 'bubai-default' | string;
  displayName: string;
  baseUrl: string;
  vision: boolean;
}

export interface InstanceInfo {
  name: string;
  version: string;
  authRequired: boolean;
  emailAndPasswordEnabled?: boolean;
  publicUrl?: string;
  officialLlm?: OfficialLlmInfo;
  botmux: {
    connected: boolean;
    authenticated: boolean;
    detail: string;
  };
  capabilities: {
    terminalProxy: boolean;
    ws: boolean;
  };
}

export interface MessageReminder {
  messageId: string;
  channelId: string;
  threadId: string | null;
  preview: string;
  dueAt: number;
}

export interface ChannelCanvas {
  content: string;
  revision: number;
  editable: boolean;
}

export interface Channel {
  pinned?: boolean;
  lastMessageAt?: number | null;
  id: string;
  name: string;
  topic: string;
  kind?: 'channel' | 'dm';
  dmKey?: string;
  visibility?: 'public' | 'private';
  ttlSeconds?: number;
  expiresAt?: number;
  replyMode?: string;
  maxAgentMentionHops?: number | null;
  archived?: boolean;
  autoTitleStatus?: 'untitled' | 'auto' | 'manual';
  threadUnreadCount?: number;
  mentionCount?: number;
  muted?: boolean;
  starred?: boolean;
  groupId?: string | null;
  markedUnread?: boolean;
  memberIds?: string[];
  organizationId?: string | null;
  createdByUserId?: string;
  lastReadAt?: number | null;
  firstUnreadMessageId?: string;
  unreadCount: number;
  createdAt: number;
}

export interface ChannelDirectoryEntry {
  id: string;
  name: string;
  visibility: 'public' | 'private';
  archived: boolean;
  joined: boolean;
  memberCount: number;
}

export interface ProfileStatus {
  text: string;
  emoji: string;
  expiresAt: number;
}

export interface ProfilePreferences {
  locale: string | null;
}

export interface Participant {
  customStatus?: ProfileStatus;
  id: string;
  name: string;
  role: 'human' | 'agent';
  avatarUrl?: string;
  description?: string;
  archived?: boolean;
  workingDir?: string;
  status: 'online' | 'offline';
  cliId?: string;
  adapterType?: string;
  capabilities?: string[];
  createdAt?: number;
}

export interface ReactionGroup {
  emoji: string;
  userIds: string[];
}

export interface MessageMention {
  id: string;
  role?: 'agent' | 'human';
  name?: string;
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
  mode?: StaticServeMode | 'upload';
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

export type BotTurnAttachment = MessageAttachment & {
  sourceMessageId?: string;
  sourceIndex?: number;
};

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

export interface TurnUsagePluginConfig {
  scope: 'workspace' | 'selected_bots';
  botIds: string[];
  triggerVisibility: 'always' | 'hover';
  audience: 'all' | 'admins';
  showCacheBreakdown: boolean;
  showCost: boolean;
  showLatency: boolean;
}

export interface WorkspaceTurnUsageState {
  enabled: boolean;
  installationId?: string;
  config: TurnUsagePluginConfig;
  viewerCanSee: boolean;
}

export interface WorkshopTurnUsageBotStat {
  botId: string;
  botName: string;
  cliId?: string | null;
  turns: number;
  totalTokens: number;
  uncachedInputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  avgCacheHitRate?: number;
  totalCostUsd?: number;
  lastSeenAt?: number;
}

export interface WorkshopTurnUsageOverview {
  windowDays: number;
  totalTurns: number;
  totalTokens: number;
  totalUncachedInputTokens: number;
  totalCacheReadTokens: number;
  totalCacheWriteTokens: number;
  totalOutputTokens: number;
  avgCacheHitRate?: number;
  totalCostUsd?: number;
  byBot: WorkshopTurnUsageBotStat[];
}

export interface MessageCard {
  title: string;
  status: MessageCardStatus;
  phase?: 'connecting' | 'thinking';
  parallel?: boolean;
  triggerMessageId?: string;
  attachmentSourceId?: string;
  startedAt?: number;
  finishedAt?: number;
  summary?: string;
  progress?: AgentProgressSnapshot;
  usage?: TurnUsageSnapshot;
}

export interface ChatMessage {
  id: string;
  channelId: string;
  threadId?: string;
  replyToId?: string;
  senderId: string;
  senderRole: 'human' | 'agent';
  content: string;
  card?: MessageCard;
  attachments?: MessageAttachment[];
  botmuxSessionId?: string;
  adapterMeta?: Record<string, unknown>;
  replyCount?: number;
  replyPreviews?: ChatMessage[];
  unreadReplyCount?: number;
  firstUnreadReplyId?: string;
  justCompleted?: boolean;
  reactions?: ReactionGroup[];
  pinned?: boolean;
  createdAt: number;
  updatedAt?: number;
}

export interface BotmuxSession {
  sessionId: string;
  larkAppId?: string;
  botName?: string;
  cliId?: string;
  state?: string;
  status?: string;
  title?: string;
  workingDir?: string;
  spawnedAt?: number;
  lastMessageAt?: number;
  lastActivityAt?: number;
  channelId?: string;
  channelName?: string;
  channelKind?: string;
}

export interface BotmuxPendingAskOption {
  key: string;
  label: string;
  description?: string;
}

export interface BotmuxPendingAskQuestion {
  question?: string;
  header?: string;
  multiSelect?: boolean;
  options?: BotmuxPendingAskOption[];
}

export interface BotmuxPendingAsk {
  askId: string;
  permissionOwnerId?: string;
  channelId?: string;
  threadId?: string;
  sessionId?: string;
  larkAppId: string;
  botName?: string;
  title?: string;
  prompt?: string;
  questions?: BotmuxPendingAskQuestion[];
  createdAt?: string | number;
}

export interface BotmuxStatus {
  endpoint: string;
  connected: boolean;
  authenticated: boolean;
  detail: string;
}

export interface ActivityItem {
  id: string;
  kind: 'mention' | 'thread' | 'dm';
  channelId: string;
  channelName: string;
  channelKind: 'channel' | 'dm';
  threadId?: string;
  messageId: string;
  senderName: string;
  excerpt: string;
  unreadCount: number;
  createdAt: number;
  message: ChatMessage;
}

export interface StartupPayload {
  userId: string;
  organizationId: string | null;
  channel: Omit<Channel, 'unreadCount'> | null;
}

export interface ActiveWorkingTurn {
  turnId: string;
  channelId: string;
  threadId?: string | null;
  botId: string;
  botName: string;
  startedAt: number;
  phase?: 'connecting' | 'thinking' | 'working';
  progress?: AgentProgressSnapshot;
}

export interface BootstrapPayload {
  sidebarGroups?: { id: string; name: string }[];
  auth?: {
    required: boolean;
    authenticated: boolean;
    userId: string;
    organizationId?: string | null;
    locale?: string | null;
  };
  channels: Channel[];
  participants: Participant[];
  sessions: BotmuxSession[];
  activeWorkingTurns?: ActiveWorkingTurn[];
  asks: BotmuxPendingAsk[];
  botmuxStatus: BotmuxStatus;
  plugins?: {
    turnUsage?: WorkspaceTurnUsageState;
  };
}

export interface RuntimeFieldOption {
  value: string;
  label: string;
  description?: string;
}

export type AgentResponseStyle = 'concise' | 'balanced' | 'detailed';
export type AgentDelegateVisibility = 'progress-only' | 'thread';

export type AgentRuntimeFieldKey =
  | 'model'
  | 'reasoningEffort'
  | 'serviceTier'
  | 'workspaceMode'
  | 'worktreeBase'
  | 'responseStyle'
  | 'delegateVisibility';

export interface AgentRuntimeFieldSchema {
  key: AgentRuntimeFieldKey;
  label: string;
  options: RuntimeFieldOption[];
  allowCustom?: boolean;
  nullable?: boolean;
}

export interface AgentRuntimeSchema {
  cliId: string;
  mutable: boolean;
  fields: AgentRuntimeFieldSchema[];
}

export interface AgentRuntimeConfig {
  model?: string;
  reasoningEffort?: string;
  serviceTier?: string;
  workspaceMode?: 'local' | 'worktree' | 'worktree-auto';
  worktreeBase?: string;
  responseStyle?: AgentResponseStyle;
  delegateVisibility?: AgentDelegateVisibility;
}

export interface AgentRuntimePatch {
  model?: string | null;
  reasoningEffort?: string | null;
  serviceTier?: string | null;
  workspaceMode?: 'local' | 'worktree' | 'worktree-auto' | null;
  worktreeBase?: string | null;
  responseStyle?: AgentResponseStyle | null;
  delegateVisibility?: AgentDelegateVisibility | null;
}

export interface BotRuntimeUpdateEvent {
  type: 'bot.runtime.update';
  requestId: string;
  agentId: string;
  externalId?: string | null;
  runtime: AgentRuntimePatch;
}

export interface BotRuntimeUpdateAckPayload {
  requestId: string;
  agentId: string;
  ok: boolean;
  error?: string;
  runtime?: AgentRuntimeConfig;
}

export interface BotThreadExportEvent {
  type: 'bot.thread.export';
  requestId: string;
  agentId: string;
  externalId?: string | null;
  cliId?: string | null;
  sessionId?: string | null;
  channelId?: string | null;
  threadId?: string | null;
  messageId: string;
}

export interface BotThreadExportChunkPayload {
  requestId: string;
  agentId: string;
  seq: number;
  total: number;
  encoding: 'gzip-base64';
  data: string;
}

export interface BotThreadExportAckPayload {
  requestId: string;
  agentId: string;
  ok: boolean;
  cliId?: string;
  sessionId?: string;
  format?: string;
  filename?: string;
  contentType?: string;
  byteLength?: number;
  totalChunks?: number;
  code?: string;
  error?: string;
}

export type BotDelegationStatus = 'running' | 'completed' | 'failed' | 'cancelled' | 'timeout';

export interface BotDelegatableAgent {
  agentId: string;
  externalId?: string | null;
  name: string;
  cliId?: string | null;
  adapterType: string;
  online: boolean;
  capabilities: string[];
  supportsRemoteDelegate: boolean;
  workingDir?: string | null;
  description?: string | null;
}

export interface BotDelegationCreateInput {
  botId?: string;
  targetAgentRef: string;
  channelId?: string;
  threadId?: string;
  parentTurnId?: string;
  prompt: string;
  title?: string;
  sessionKey?: string;
  depth?: number;
  visibility?: AgentDelegateVisibility;
  model?: string;
  reasoningEffort?: string;
  timeoutMs?: number;
}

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

export interface BotDelegateRequestEvent {
  type: 'bot.delegate.request';
  delegationId: string;
  parentBotId: string;
  parentBotName?: string;
  parentTurnId?: string;
  targetAgentId: string;
  targetExternalId?: string | null;
  channelId?: string;
  threadId?: string;
  prompt: string;
  title?: string;
  sessionKey?: string;
  depth: number;
  visibility: AgentDelegateVisibility;
  model?: string;
  reasoningEffort?: string;
  timeoutMs?: number;
}

export interface BotDelegateProgressPayload {
  delegationId: string;
  agentId: string;
  snapshot?: AgentProgressSnapshot;
  milestoneLabel?: string;
}

export interface BotDelegateCompletePayload {
  delegationId: string;
  agentId: string;
  status: Exclude<BotDelegationStatus, 'running'>;
  content?: string;
  sessionId?: string;
  attachments?: MessageAttachment[];
  error?: string;
  durationMs?: number;
}

export interface BotDelegateCancelPayload {
  delegationId: string;
  agentId: string;
  reason?: string;
}

export interface BotTurnCancelEvent {
  type: 'bot.turn.cancel';
  botId: string;
  messageId: string;
  reason?: string;
  requestedBy?: string;
}

export interface AgentDetail {
  id: string;
  name: string;
  botName: string;
  cliId: string;
  adapterType?: string;
  capabilities?: string[];
  webhookUrl?: string | null;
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
  channels: Array<{
    channelId: string;
    name: string;
    topic: string;
    kind: 'channel' | 'dm';
    autoReply: boolean;
    sessionId?: string;
  }>;
  sessions: BotmuxSession[];
  pendingAsks: BotmuxPendingAsk[];
  recentMessages: Array<{
    id: string;
    channelId: string;
    channelName: string;
    channelKind: string;
    content: string;
    botmuxSessionId?: string;
    createdAt: number;
  }>;
}

export interface AgentUpdateInput {
  displayName?: string | null;
  description?: string | null;
  systemPrompt?: string | null;
  avatarUrl?: string | null;
  archived?: boolean;
}

export interface ChannelMemberRow {
  id: string;
  channelId: string;
  userId: string | null;
  agentId: string | null;
  autoReply: boolean;
}

export interface ThreadPayload {
  root: ChatMessage;
  replies: ChatMessage[];
  quotedMessages?: ChatMessage[];
}

export type ServerWsEvent =
  | { type: 'message.created'; payload: ChatMessage }
  | { type: 'message.updated'; payload: ChatMessage }
  | { type: 'message.deleted'; payload: { id: string; channelId: string; threadId?: string } }
  | { type: 'agent.working'; payload: ActiveWorkingTurn }
  | { type: 'agent.idle'; payload: { turnId: string; channelId: string; threadId?: string | null; botId: string } }
  | { type: 'reaction.updated'; payload: { messageId: string; reactions: NonNullable<ChatMessage['reactions']> } }
  | { type: 'channel.created'; payload: Channel }
  | { type: 'channel.updated'; payload: Channel }
  | { type: 'pins.updated'; payload: { channelId: string; pins: ChatMessage[] } }
  | { type: 'presence.updated'; payload: { participants: Participant[] } }
  | { type: 'sessions.updated'; payload: { sessions: BotmuxSession[] } }
  | { type: 'asks.updated'; payload: { asks: BotmuxPendingAsk[] } }
  | { type: 'typing.updated'; payload: { channelId: string; userId: string; typing: boolean } }
  | { type: 'channel.deleted'; payload: { id: string } }
  | { type: 'message.send_failed'; payload: { messageId: string; message: string } }
  | { type: 'channel.members.updated'; payload: { channelId: string; members: ChannelMemberRow[]; ownerId?: string } }
  | { type: 'pong'; payload: { ts: number } }
  | { type: 'botmux.event'; payload: { eventName: string; data: unknown } }
  | { type: 'schedule.updated'; payload: { schedule: AgentSchedule } }
  | { type: 'schedule.deleted'; payload: { scheduleId: string; channelId: string; botId?: string } }
  | {
      type: 'schedule.progress';
      payload: {
        channelId: string;
        scheduleId: string;
        turnId: string;
        progress: AgentProgressSnapshot;
      };
    }
  | { type: 'workshop.turn_usage.updated'; payload: { turnUsage: WorkspaceTurnUsageState } };

export type AgentScheduleKind = 'interval' | 'cron' | 'once';

export interface AgentSchedule {
  id: string;
  channelId: string;
  threadId: string | null;
  botId: string;
  createdByUserId: string | null;
  title: string | null;
  prompt: string;
  scheduleKind: AgentScheduleKind;
  intervalSec: number;
  cronExpr: string | null;
  timezone: string;
  runAt?: string | null;
  expiresAt: string | null;
  silent: boolean;
  enabled: boolean;
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastRunStatus: string | null;
  lastTurnId: string | null;
  runningProgress?: AgentProgressSnapshot | null;
  consecutiveFailures: number;
  runCount: number;
  maxRuns: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface AgentScheduleRun {
  id: string;
  scheduleId: string;
  turnId: string | null;
  messageId: string | null;
  status: string;
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
}

export type WsConnectionState = 'connecting' | 'open' | 'reconnecting' | 'closed';

export interface AgentProvisionInput {
  agentId?: string;
  adapterType?: 'botmux' | 'gateway' | 'webhook';
  externalId?: string;
  name: string;
  description?: string;
  systemPrompt?: string;
  avatarUrl?: string;
  cliId?: string;
  workingDir?: string;
  capabilities?: string[];
  webhookUrl?: string;
  webhookSecret?: string;
  channelId?: string;
  channelName?: string;
  organizationId?: string;
  community?: string;
  autoReply?: boolean;
  issueKey?: boolean;
  keyScope?: 'bot' | 'bot-server';
}

export interface AgentProvisionResult {
  ok: boolean;
  created: boolean;
  agent: Participant;
  organizationId?: string;
  channelId?: string;
  apiKey?: string;
}

export type StaticServeMode = 'gateway_tunnel' | 'upstream_http' | 'hosted_snapshot';
export type StaticServeAccessScope = 'workspace' | 'channel' | 'signed_link';

export interface StaticServeAllowedRootInfo {
  id: string;
  writable: boolean;
  exists: boolean;
}

export interface BotGatewayStaticServeDescriptor {
  protocolVersion: 1;
  supportedModes: StaticServeMode[];
  allowedRoots: StaticServeAllowedRootInfo[];
}

export interface StaticServeMountSpec {
  prefix: string;
  rootId: string;
  subpath?: string;
  readOnly: boolean;
  index?: string;
  spaFallback?: boolean;
  enabled: boolean;
}

export interface StaticServeSyncedConfig {
  mode: StaticServeMode;
  mounts: StaticServeMountSpec[];
  accessPolicy?: {
    scope?: StaticServeAccessScope;
    signedLinkMaxTtlSec?: number;
  };
  limits?: {
    maxFileSizeBytes?: number;
    maxConcurrentStreams?: number;
  };
  security?: {
    directoryListing?: boolean;
    denyGlobs?: string[];
  };
  autoPreviewAttachments?: boolean;
}

export interface BotStaticConfigSyncEvent {
  type: 'bot.static.config.sync';
  requestId: string;
  agentId: string;
  externalId?: string | null;
  installationId: string;
  revision: number;
  enabled: boolean;
  config: StaticServeSyncedConfig;
}

export interface BotStaticRejectedMount {
  prefix: string;
  rootId?: string;
  code: 'MOUNT_OUTSIDE_ALLOWED_ROOTS' | 'INVALID_MOUNT' | 'ROOT_NOT_FOUND';
  error: string;
}

export interface BotStaticAppliedMount {
  prefix: string;
  rootId: string;
  readOnly: boolean;
  exists?: boolean;
}

export interface BotStaticConfigAckPayload {
  requestId: string;
  agentId: string;
  installationId: string;
  revision?: number;
  ok: boolean;
  appliedMounts: BotStaticAppliedMount[];
  rejectedMounts?: BotStaticRejectedMount[];
  error?: string;
}

export interface BotStaticRequestEvent {
  type: 'bot.static.request';
  requestId: string;
  installationId: string;
  agentId: string;
  externalId?: string | null;
  method: 'GET' | 'HEAD';
  mount: string;
  path: string;
  range?: string;
  ifNoneMatch?: string;
}

export interface BotStaticHeadPayload {
  requestId: string;
  agentId: string;
  status: number;
  contentType?: string;
  contentLength?: number;
  etag?: string;
  lastModified?: string;
  acceptRanges?: string;
  contentRange?: string;
  code?: string;
  error?: string;
}

export interface BotStaticChunkPayload {
  requestId: string;
  agentId: string;
  seq: number;
  data: string;
}

export interface BotStaticEndPayload {
  requestId: string;
  agentId: string;
  ok: boolean;
  totalBytes: number;
  code?: string;
  error?: string;
}

export interface BotStaticAbortEvent {
  type: 'bot.static.abort';
  requestId: string;
  agentId: string;
  reason: 'client_closed' | 'timeout' | 'limit_exceeded';
}

export interface BotTurnStaticServeContext {
  enabled: boolean;
  installationId: string;
  mode: StaticServeMode;
  openBaseUrl: string;
  autoPreviewAttachments?: boolean;
  mounts: Array<{ prefix: string; writable: boolean }>;
}

export interface BotGatewayAgentDescriptor {
  id: string;
  externalId?: string;
  name: string;
  description?: string;
  cliId?: string;
  workingDir?: string | null;
  capabilities?: string[];
  runtime?: AgentRuntimeConfig;
  runtimeSchema?: AgentRuntimeSchema;
  staticServe?: BotGatewayStaticServeDescriptor;
}

export interface BotTurnReplyTo {
  id: string;
  sender: string;
  senderId?: string;
  role: 'human' | 'agent';
  content: string;
  createdAt?: number;
  attachments?: BotTurnAttachment[];
}

export interface BotTurnHistoryItem {
  id?: string;
  sender: string;
  senderId?: string;
  role: 'human' | 'agent';
  content: string;
  createdAt?: number;
  completedAt?: number;
  triggerMessageId?: string;
  status?: 'running';
  scope?: 'ancestor' | 'thread_root' | 'thread_reply';
  threadReplyCount?: number;
  threadSummary?: string;
  threadLastActiveAt?: number;
  replyToId?: string | null;
  messageKind?: 'final' | 'auxiliary' | 'progress';
  attachments?: BotTurnAttachment[];
}

export interface BotMessageDetail {
  id: string;
  channelId: string;
  threadId?: string | null;
  replyToId?: string | null;
  senderId: string;
  sender: string;
  role: 'human' | 'agent';
  content: string;
  attachments: MessageAttachment[];
  card?: Pick<MessageCard, 'title' | 'status' | 'summary' | 'startedAt' | 'finishedAt'>;
  adapterMeta?: Record<string, unknown>;
  createdAt: number;
  updatedAt?: number;
}

export interface BotChannelMessage extends ChatMessage {
  senderName?: string;
}

export interface BotTurnChannelContextPin {
  id: string;
  sender: string;
  senderId?: string;
  role: 'human' | 'agent';
  content: string;
  createdAt?: number;
  threadId?: string | null;
}

export interface BotTurnChannelContext {
  canvas?: {
    content: string;
    revision: number;
    truncated?: boolean;
  };
  pins?: BotTurnChannelContextPin[];
  totalPinsCount?: number;
}

export interface BotChannelSearchResponse {
  ok: boolean;
  channelId: string;
  query: string;
  results: BotChannelMessage[];
}

export interface BotChannelThreadSummary {
  threadId: string;
  rootSender: string;
  rootSenderRole: 'human' | 'agent';
  rootPreview: string;
  replyCount: number;
  lastActiveAt: number;
  lastSender?: string;
  summary?: string;
  attachmentCount?: number;
}

export interface BotChannelThreadsResponse {
  ok: boolean;
  channelId: string;
  threads: BotChannelThreadSummary[];
}

export interface BotChannelPinsResponse {
  ok: boolean;
  channelId: string;
  pins: BotTurnChannelContextPin[];
}

export interface BotChannelCanvasResponse {
  ok: boolean;
  channelId: string;
  content: string;
  revision: number;
}

export interface BotImChatBinding {
  id: string;
  installationId: string;
  installationName: string;
  platform: string;
  externalChatId: string;
  name: string;
  chatType: string;
  syncMode: string;
  bubChannelId: string;
  lastActivityAt: string | null;
}

export interface BotImChatsResponse {
  ok: boolean;
  chats: BotImChatBinding[];
}

export interface BotImSendInput {
  botId?: string;
  bindingId?: string;
  externalChatId?: string;
  chatName?: string;
  chat?: string;
  platform?: string;
  installationId?: string;
  content?: string;
  attachments?: MessageAttachment[];
  idempotencyKey?: string;
}

export interface BotImSendResponse {
  ok: boolean;
  replayed?: boolean;
  bindingId: string;
  installationId: string;
  platform: string;
  externalChatId: string;
  chatName?: string;
  deliveryId: string;
  externalMessageId?: string;
  messageId?: string;
  sentAttachments?: number;
}

export interface BotTurnRequestedEvent {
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
    attachments: BotTurnAttachment[];
    replyTo?: BotTurnReplyTo;
  };
  replyTarget: {
    channelId: string;
    threadId?: string;
    messageId: string;
  };
  systemPrompt?: string;
  history: BotTurnHistoryItem[];
  historyMeta?: {
    omittedAncestorCount?: number;
    postForkMainCount?: number;
  };
  channelContext?: BotTurnChannelContext;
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

export interface BotCreateFollowupTurnInput {
  botId?: string;
  channelId: string;
  threadId?: string | null;
  parentTurnId?: string;
  triggerMessageIds: string[];
  absorbedTurnIds?: string[];
}

export interface BotCreateFollowupTurnResponse {
  ok: true;
  turnId: string | null;
  startedAt: number;
  history: BotTurnHistoryItem[];
  skipped?: boolean;
  reason?: string;
  activeTriggerMessageIds?: string[];
}

export interface BotGatewayDisconnectInfo {
  reason: 'close' | 'error' | 'timeout';
  attempt: number;
  opened: boolean;
  code?: number;
  message?: string;
}

export interface BotGatewayHandle {
  send(payload: Record<string, unknown>): boolean;
  sendPresence(agentId: string, status: 'online' | 'offline', capabilities?: string[]): boolean;
  sendTurnProgress(messageId: string, progress: AgentProgressSnapshot): boolean;
  sendTurnComplete(payload: {
    botId: string;
    messageId: string;
    content: string;
    status?: 'completed' | 'failed' | 'interrupted' | 'timeout';
    adapterMeta?: Record<string, unknown>;
  }): boolean;
  createAsk(payload: {
    askId?: string;
    agentId: string;
    botName?: string;
    sessionId?: string;
    title?: string;
    prompt?: string;
    questions?: BotmuxPendingAskQuestion[];
  }): boolean;
  sendRuntimeUpdateAck(payload: BotRuntimeUpdateAckPayload): boolean;
  sendThreadExportChunk(payload: BotThreadExportChunkPayload): boolean;
  sendThreadExportAck(payload: BotThreadExportAckPayload): boolean;
  sendStaticConfigAck(payload: BotStaticConfigAckPayload): boolean;
  sendStaticHead(payload: BotStaticHeadPayload): boolean;
  sendStaticChunk(payload: BotStaticChunkPayload): boolean;
  sendStaticEnd(payload: BotStaticEndPayload): boolean;
  sendDelegateProgress(payload: BotDelegateProgressPayload): boolean;
  sendDelegateComplete(payload: BotDelegateCompletePayload): boolean;
  sendDelegateCancel(payload: BotDelegateCancelPayload): boolean;
  reconnectNow(): void;
  close(): void;
}

export type WorkspacePlanTier = 'free' | 'pro' | 'ultra';
export type WorkspaceQuotaMode = 'off' | 'shadow' | 'enforce';
export type WorkspacePlanStatus = 'active' | 'expired' | 'canceled';
export type WorkspaceQuotaResource =
  | 'free_workspaces'
  | 'members'
  | 'schedules'
  | 'schedule_interval_sec'
  | 'storage_bytes'
  | 'upload_bytes'
  | 'llm_tokens_hourly'
  | 'llm_tokens_monthly'
  | 'llm_concurrent_streams';

export interface WorkspaceQuotaLimits {
  maxMembers: number;
  maxSchedules: number;
  minScheduleIntervalSec: number;
  maxStorageBytes: number;
  maxUploadBytes: number;
  maxFreeWorkspacesPerOwner: number;
  maxLlmTokensPerHour: number;
  maxLlmTokensPerMonth: number;
  maxLlmOutputTokens: number;
  maxLlmConcurrentStreams: number;
}

export interface WorkspaceLlmWindowUsage {
  usedTokens: number;
  reservedTokens: number;
  limitTokens: number;
  resetAt: string;
  requestCount: number;
}

export interface WorkspaceQuotaUsage {
  members: number;
  pendingInvitations: number;
  schedules: number;
  storageBytes: number;
  llmHourly?: WorkspaceLlmWindowUsage;
  llmMonthly?: WorkspaceLlmWindowUsage;
}

export interface WorkspaceQuotaSnapshot {
  organizationId: string | null;
  mode: WorkspaceQuotaMode;
  plan: WorkspacePlanTier;
  configuredPlan: WorkspacePlanTier;
  status: WorkspacePlanStatus;
  expiresAt: string | null;
  overrides: Partial<WorkspaceQuotaLimits> | null;
  limits: WorkspaceQuotaLimits;
  usage: WorkspaceQuotaUsage;
  officialLlmEnabled?: boolean;
}

export interface WorkspaceQuotaErrorPayload {
  statusCode: 402;
  code: 'WORKSPACE_QUOTA_EXCEEDED';
  resource: WorkspaceQuotaResource | string;
  plan: WorkspacePlanTier | string;
  used: number;
  limit: number;
  required?: number;
  message: string;
}
