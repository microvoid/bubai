import type { BridgeReplyMode, BridgeReplyTarget } from './bridge-chat-policy.policy.js';

export type ImBridgePlatform = 'feishu' | 'telegram' | 'slack' | 'discord' | 'custom';

export interface RemoteBridgeChat {
  externalChatId: string;
  name: string;
  chatType: 'dm' | 'group' | 'topic_group';
  avatar?: string;
}

export interface ImBridgeInstallationContext {
  id: string;
  organizationId: string | null;
  pluginId: string;
  botId: string | null;
  configJson: string;
  createdBy: string | null;
}

export interface InboundAttachmentPayload {
  name: string;
  mimeType: string;
  buffer: Buffer;
}

export interface OutboundAttachmentPayload {
  name: string;
  mimeType: string;
  size?: number;
  durationMs?: number;
  buffer: Buffer;
}

export interface ImBridgePermissionWarning {
  scope: string;
  code?: number;
  status?: number;
  message: string;
  at: string;
}

export interface ImBridgeReactionConfig {
  enabled: boolean;
  workingEmoji: string;
  doneEmoji: string;
  failedEmoji: string;
}

export interface InboundContextMessage {
  externalMessageId: string;
  senderExternalId?: string;
  senderName?: string;
  content: string;
  createdAtMs?: number;
  isQuotedParent?: boolean;
  attachments?: InboundAttachmentPayload[];
}

export interface NormalizedInboundMessage {
  externalChatId: string;
  externalChatName?: string;
  externalMessageId: string;
  externalThreadId?: string;
  externalRootId?: string;
  externalParentId?: string;
  senderExternalId?: string;
  senderName?: string;
  content: string;
  chatType: 'dm' | 'group' | 'topic_group';
  mentionedBot: boolean;
  attachments?: InboundAttachmentPayload[];
  contextMessages?: InboundContextMessage[];
}

export type ImBridgeInboundResult =
  | { kind: 'challenge'; eventType: string; response: Record<string, unknown> }
  | { kind: 'ignore'; reason: string }
  | { kind: 'message'; message: NormalizedInboundMessage };

export interface ImBridgeAdapter {
  readonly pluginId: string;
  readonly platform: ImBridgePlatform;

  parseInbound(
    installation: ImBridgeInstallationContext,
    rawBody: Record<string, unknown>,
    headers?: Record<string, string | string[] | undefined>,
    rawBodyBytes?: Buffer | string,
  ): Promise<ImBridgeInboundResult>;

  sendReply(
    installation: ImBridgeInstallationContext,
    params: {
      chatId: string;
      replyToMessageId: string;
      content: string;
      attachments?: OutboundAttachmentPayload[];
      replyInThread?: boolean;
      uuid?: string;
      replyMode?: BridgeReplyMode;
      replyTarget?: BridgeReplyTarget;
      triggerMessageId?: string;
      preservePlaceholder?: boolean;
    },
  ): Promise<{ httpStatus: number; externalMessageId?: string }>;

  supportsProactiveChat?(externalChatId: string): boolean;

  sendProactive?(
    installation: ImBridgeInstallationContext,
    params: {
      chatId: string;
      content: string;
      attachments?: OutboundAttachmentPayload[];
      uuid?: string;
      replyMode?: BridgeReplyMode;
    },
  ): Promise<{ httpStatus: number; externalMessageId?: string }>;

  listRemoteChats?(
    installation: Pick<ImBridgeInstallationContext, 'id' | 'configJson'>,
  ): Promise<RemoteBridgeChat[]>;

  addReaction?(
    installation: ImBridgeInstallationContext,
    params: { messageId: string; emojiType: string },
  ): Promise<{ reactionId: string | null; permissionDenied?: boolean }>;

  removeReaction?(
    installation: ImBridgeInstallationContext,
    params: { messageId: string; reactionId: string },
  ): Promise<boolean>;

  supportsWorkingPlaceholder?(externalChatId: string, externalMessageId: string): boolean;

  setWorkingPlaceholder?(
    installation: ImBridgeInstallationContext,
    params: { chatId: string; externalMessageId: string; triggerMessageId: string; botId: string },
  ): Promise<boolean>;

  clearWorkingPlaceholder?(
    installation: ImBridgeInstallationContext,
    params: { chatId: string; externalMessageId: string; triggerMessageId: string; botId: string; status: string },
  ): Promise<boolean>;

  resolveReactionConfig?(
    installation: Pick<ImBridgeInstallationContext, 'id' | 'configJson'>,
  ): ImBridgeReactionConfig;

  getPermissionWarnings?(
    installation: Pick<ImBridgeInstallationContext, 'id' | 'configJson'>,
  ): ImBridgePermissionWarning[];

  testConnection(
    installation: Pick<ImBridgeInstallationContext, 'id' | 'configJson'>,
  ): Promise<{ ok: boolean; checkName: string; detail: string }>;
}
