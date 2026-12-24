export type {
  WorkshopConfigSchema,
  WorkshopGlyphName,
  WorkshopGlyphTone,
  WorkshopOnboardingExample,
  WorkshopPluginIcon,
  WorkshopPluginKind,
  WorkshopPluginManifest,
  WorkshopPluginOnboarding,
  WorkshopPreflightCheck,
  WorkshopRuntimeConnectionStatus,
  WorkshopSchemaProperty,
  WorkshopSchemaVisibilityRule,
  WorkshopSupportTier,
  WorkshopTurnUsageBotStat,
  WorkshopTurnUsageOverview,
} from '@bubx/bot-adapters/workshop';

import type {
  WorkshopRuntimeConnectionStatus,
  WorkshopTurnUsageOverview,
} from '@bubx/bot-adapters/workshop';
import type { ChatMessage } from '../messages/types';

export interface MaskedSecretSummary {
  key: string;
  maskedValue: string;
  keyVersion: number;
  rotatedAt: string | null;
  updatedAt: string;
}

export interface StaticServeAppliedMount {
  prefix: string;
  rootId: string;
  readOnly: boolean;
}

export interface StaticServeRejectedMount {
  prefix: string;
  code: string;
  error: string;
}

export interface StaticServeSyncState {
  installationId: string;
  agentId: string;
  revision: number;
  ok: boolean;
  appliedMounts: StaticServeAppliedMount[];
  rejectedMounts: StaticServeRejectedMount[];
  syncedAt: string;
}

export interface StaticServeAuditLog {
  ts: string;
  installationId: string;
  method: string;
  mount: string;
  path: string;
  status: number;
  bytes: number;
  latencyMs: number;
  mode: string;
  code?: string;
  userId?: string;
}

export interface StaticServeRuntimeSummary {
  syncState: StaticServeSyncState | null;
  recentLogs: StaticServeAuditLog[];
  staticOrigin?: string | null;
  openBaseUrl?: string | null;
}

export interface AgentCapabilitySummary {
  installationId: string;
  pluginId: string;
  version: string;
  kind: string;
  name: string;
  enabled: boolean;
  status: string;
  lastError: string | null;
  lastTestedAt: string | null;
  mode: string;
  openBaseUrl: string;
  staticOrigin: string | null;
  botOnline: boolean;
  protocolSupported: boolean;
  allowedRoots: Array<{ id: string; writable: boolean; exists: boolean }>;
  appliedMounts: StaticServeAppliedMount[];
  rejectedMounts: StaticServeRejectedMount[];
  syncState: StaticServeSyncState | null;
  recentAuditLogs: StaticServeAuditLog[];
}

export interface AgentCapabilitiesResponse {
  agentId: string;
  botOnline: boolean;
  protocolSupported: boolean;
  allowedRoots: Array<{ id: string; writable: boolean; exists: boolean }>;
  capabilities: AgentCapabilitySummary[];
}

export interface WorkshopInstallation {
  id: string;
  pluginId: string;
  version: string;
  kind: string;
  name: string;
  enabled: boolean;
  config: Record<string, unknown>;
  botId: string | null;
  endpointUrl: string | null;
  transportMode: string | null;
  status: 'active' | 'degraded' | 'disabled' | string;
  consecutiveFailures: number;
  lastError: string | null;
  lastTestedAt: string | null;
  deliveryCount?: number;
  runtimeConnection?: WorkshopRuntimeConnectionStatus | null;
  staticServe?: StaticServeRuntimeSummary | null;
  createdAt: string;
  updatedAt: string;
  secrets: MaskedSecretSummary[];
}

export interface WorkshopDeliveryLog {
  id: string;
  installationId: string;
  direction: 'inbound' | 'outbound' | string;
  eventType: string;
  deliveryId: string | null;
  turnId: string | null;
  httpStatus: number | null;
  latencyMs: number | null;
  attempt: number;
  ok: boolean;
  error: string | null;
  requestPreview: string | null;
  createdAt: string;
}

export interface IssuedCredentials {
  signingSecret?: string;
  inboundWebhookPath?: string;
  applyCommand?: string;
}

export type InstallationConnectionState = 'active' | 'pending' | 'offline' | 'degraded';

export interface WorkshopTestResult {
  ok: boolean;
  kind: string;
  delivery?: {
    ok: boolean;
    deliveryId: string;
    httpStatus: number | null;
    latencyMs: number;
    attempts: number;
    error: string | null;
    responsePreview: string;
  };
  cliChecks?: Array<{
    binary: string;
    required?: boolean;
    available: boolean;
    hint?: string;
  }>;
  checks?: Array<{
    name: string;
    status: 'pass' | 'fail' | 'warn';
    detail: string;
    code?: string;
    detailCode?: string;
    params?: Record<string, string | number>;
  }>;
  runtimeConnection?: WorkshopRuntimeConnectionStatus | null;
  syncState?: StaticServeSyncState | null;
  recentLogs?: StaticServeAuditLog[];
  turnUsageOverview?: WorkshopTurnUsageOverview | null;
  message?: string;
}

export type BridgeTriggerMode = 'mention' | 'all' | 'thread_no_mention';
export type BridgeReplyMode = 'interactive_card' | 'plain_text';
export type BridgeReplyTarget = 'reply_quote' | 'thread' | 'chat';
export type BridgeThreadIsolation = 'auto' | 'channel';
export type BridgeChatType = 'dm' | 'group' | 'topic_group';
export type BridgeBotStatus = 'online' | 'offline' | 'archived' | 'missing';

export interface WorkshopBridgeChatPolicy {
  triggerMode?: BridgeTriggerMode;
  replyMode?: BridgeReplyMode;
  replyTarget?: BridgeReplyTarget;
  threadIsolation?: BridgeThreadIsolation;
  reactionsEnabled?: boolean;
  contextHistoryLimit?: number;
  systemPromptAppend?: string;
}

export interface WorkshopBridgeChatPolicyPatch {
  triggerMode?: BridgeTriggerMode | 'inherit' | null;
  replyMode?: BridgeReplyMode | 'inherit' | null;
  replyTarget?: BridgeReplyTarget | 'inherit' | null;
  threadIsolation?: BridgeThreadIsolation | 'inherit' | null;
  reactionsEnabled?: boolean | null;
  contextHistoryLimit?: number | null;
  systemPromptAppend?: string | null;
}

export interface WorkshopBridgeResolvedPolicy {
  triggerMode: BridgeTriggerMode;
  replyMode: BridgeReplyMode;
  replyTarget: BridgeReplyTarget;
  threadIsolation: BridgeThreadIsolation;
  reactionsEnabled: boolean;
  contextHistoryLimit: number;
  systemPromptAppend: string;
}

export interface WorkshopBridgeBinding {
  id: string;
  installationId: string;
  organizationId: string | null;
  platform: string;
  externalChatId: string;
  externalChatName: string | null;
  chatType: BridgeChatType | string;
  externalThreadId: string | null;
  bubChannelId: string;
  botId: string | null;
  effectiveBotId: string | null;
  effectiveBotName?: string | null;
  effectiveBotStatus?: BridgeBotStatus | null;
  syncMode: 'isolated_bridge' | 'target_channel' | 'shadow_channel' | string;
  enabled: boolean;
  policy: WorkshopBridgeChatPolicy;
  resolvedPolicy: WorkshopBridgeResolvedPolicy;
  lastActivityAt: string | null;
  messageCount: number;
  activeTurnCount?: number;
  lastMessagePreview: string | null;
  participantNames?: string[];
  fallbackTopic?: string | null;
  isIsolated: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface WorkshopBridgeBindingPatch {
  enabled?: boolean;
  botId?: string | null;
  externalChatName?: string | null;
  syncMode?: 'isolated_bridge' | 'target_channel';
  targetChannelId?: string;
  policy?: WorkshopBridgeChatPolicyPatch;
}

export interface WorkshopBridgeSyncResult {
  ok: boolean;
  supported: boolean;
  syncedCount: number;
  bindings: WorkshopBridgeBinding[];
}

export interface WorkshopBridgeMessage extends ChatMessage {
  threadReplyCount?: number;
}

export interface WorkshopBridgeMessagesResponse {
  channelId: string;
  threadId?: string;
  messages: WorkshopBridgeMessage[];
  hasMore: boolean;
}
