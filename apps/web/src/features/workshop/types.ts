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
} from '@bubx/bot-adapters/workshop';

import type { WorkshopRuntimeConnectionStatus } from '@bubx/bot-adapters/workshop';
import type { ChatMessage } from '../messages/types';

export interface MaskedSecretSummary {
  key: string;
  maskedValue: string;
  keyVersion: number;
  rotatedAt: string | null;
  updatedAt: string;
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
    status: 'pass' | 'fail';
    detail: string;
  }>;
  runtimeConnection?: WorkshopRuntimeConnectionStatus | null;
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
  lastMessagePreview: string | null;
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
