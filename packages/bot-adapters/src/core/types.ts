import type { TurnUsageSnapshot } from '@bubai/chat-client';
import type { AgentProgressSnapshot } from './progress/index.js';

export type TransportKind = 'gateway' | 'webhook';
export type RuntimeKind = 'cli' | 'botmux' | 'custom';
export type TurnTerminalStatus = 'completed' | 'failed' | 'interrupted' | 'timeout';

export const THREAD_EXPORT_CAPABILITY = 'thread_export';
export const STATIC_SERVE_CAPABILITY = 'static_serve';
export const REMOTE_DELEGATE_CAPABILITY = 'remote_delegate';

export interface BotAttachment {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  url: string;
  kind?: 'file' | 'bundle' | 'live_mount';
  downloadUrl?: string;
  previewUrl?: string;
  previewKind?: 'static-file' | 'static-site' | 'inline-doc';
  staticMeta?: {
    installationId?: string;
    bundleId?: string;
    botId?: string;
    mount?: string;
    relPath?: string;
    entryFile?: string;
    mode?: 'gateway_tunnel' | 'upstream_http' | 'hosted_snapshot' | 'upload';
    expiresAt?: string;
  };
}

export interface TurnHistoryMessage {
  id?: string;
  senderId?: string;
  senderName?: string;
  sender?: string;
  role?: string;
  content: string;
  createdAt?: number;
  attachments?: BotAttachment[];
  [key: string]: unknown;
}

export interface WebhookOutboundApi {
  endpoint: string;
  progressEndpoint: string;
  cliScriptPath?: string;
  botId: string;
  channelId: string;
  threadId?: string;
  placeholderMessageId: string;
  asyncPush?: boolean;
}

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
    content: string;
    attachments: BotAttachment[];
  };
  replyTarget: {
    channelId: string;
    threadId?: string;
    messageId: string;
  };
  systemPrompt?: string;
  history: TurnHistoryMessage[];
  outboundApi: WebhookOutboundApi;
  staticServe?: {
    enabled: boolean;
    installationId: string;
    mode: 'gateway_tunnel' | 'upstream_http' | 'hosted_snapshot';
    openBaseUrl: string;
    autoPreviewAttachments?: boolean;
    mounts: Array<{ prefix: string; writable: boolean }>;
  };
}

export interface TurnResult {
  content: string;
  status?: TurnTerminalStatus;
  attachments?: BotAttachment[];
  adapterMeta?: Record<string, unknown>;
  usage?: TurnUsageSnapshot;
}

export interface TurnProgressReporter {
  (snapshot: AgentProgressSnapshot): Promise<void>;
}
