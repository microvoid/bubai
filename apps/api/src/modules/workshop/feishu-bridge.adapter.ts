import type { ChatPrismaClient } from '@bubai/db';
import { Inject, Injectable, Optional, UnauthorizedException } from '@nestjs/common';
import { PRISMA_CLIENT } from '../../common/constants/injection-tokens.js';
import { safeTokenEquals } from '../../common/security/crypto.util.js';
import {
  BridgeChatPolicy,
  type BridgeReplyMode,
  type BridgeReplyTarget,
} from './bridge-chat-policy.policy.js';
import { FeishuContextService, type FeishuApiClient } from './feishu-context.service.js';
import { FeishuDocCommentPolicy } from './feishu-doc-comment.policy.js';
import { FeishuDocCommentService, type FeishuDocCommentClient } from './feishu-doc-comment.service.js';
import { FeishuMediaService, type FeishuCredentials } from './feishu-media.service.js';
import { FeishuProtocol, type FeishuMention } from './feishu-protocol.policy.js';
import { FeishuReactionsService } from './feishu-reactions.service.js';
import type {
  ImBridgeAdapter, ImBridgeInboundResult, ImBridgeInstallationContext,
  ImBridgePermissionWarning, InboundAttachmentPayload, InboundContextMessage,
  OutboundAttachmentPayload, RemoteBridgeChat,
} from './im-bridge-adapter.interface.js';
import { SecretVaultService } from './secret-vault.service.js';

interface FeishuTokenCacheEntry { token: string; expiresAt: number; }

@Injectable()
export class FeishuBridgeAdapter implements ImBridgeAdapter, FeishuApiClient, FeishuDocCommentClient {
  readonly pluginId = 'bub.feishu-bridge';
  readonly platform = 'feishu' as const;

  private readonly tokenCache = new Map<string, FeishuTokenCacheEntry>();
  private readonly botOpenIdCache = new Map<string, string>();
  private fetchImpl: typeof fetch = fetch;

  constructor(
    private readonly vault: SecretVaultService,
    @Optional() private readonly contextService?: FeishuContextService,
    @Optional() private readonly mediaService: FeishuMediaService = new FeishuMediaService(),
    @Optional() private readonly reactionsService: FeishuReactionsService = new FeishuReactionsService(),
    @Optional() private readonly docCommentService: FeishuDocCommentService = new FeishuDocCommentService(contextService),
    @Optional() @Inject(PRISMA_CLIENT) private readonly prisma?: ChatPrismaClient,
  ) {}

  private async resolveCredentials(
    installation: Pick<ImBridgeInstallationContext, 'id' | 'configJson'>,
  ): Promise<FeishuCredentials | null> {
    const cfg = FeishuProtocol.parseConfig(installation.configJson);
    const appId = cfg.appId?.trim();
    const appSecret = await this.vault.getSecret(installation.id, 'appSecret');
    if (!appId || !appSecret) return null;
    return { appId, appSecret, domain: cfg.domain };
  }

  setFetchForTest(fn: typeof fetch): void { this.fetchImpl = fn; }
  getFetch(): typeof fetch { return this.fetchImpl; }

  async fetchTenantAccessToken(appId: string, appSecret: string, domain?: string, options?: { bypassCache?: boolean }): Promise<string> {
    const cacheKey = `${domain || 'feishu'}:${appId}`;
    if (!options?.bypassCache) {
      const cached = this.tokenCache.get(cacheKey);
      if (cached && cached.expiresAt > Date.now() + 60_000) return cached.token;
    }

    const res = await this.fetchImpl(`${FeishuProtocol.apiBase(domain)}/open-apis/auth/v3/tenant_access_token/internal`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
    });
    const data = (await res.json().catch(() => ({}))) as { code?: number; msg?: string; tenant_access_token?: string; expire?: number };
    if (!res.ok || (data.code !== undefined && data.code !== 0) || !data.tenant_access_token) {
      this.tokenCache.delete(cacheKey);
      throw new Error(`Feishu auth failed (HTTP ${res.status}, code=${data.code ?? 'unknown'}): ${data.msg || 'missing token'}`);
    }
    const ttlMs = Math.max(60, (data.expire ?? 7200) - 120) * 1000;
    this.tokenCache.set(cacheKey, { token: data.tenant_access_token, expiresAt: Date.now() + ttlMs });
    return data.tenant_access_token;
  }

  getCachedBotOpenId(appId: string, domain?: string): string | null { return this.botOpenIdCache.get(`${domain || 'feishu'}:${appId}`) ?? null; }
  resolveBotOpenId(appId: string, appSecret: string, domain?: string): Promise<string | null> { return this.getBotOpenId(appId, appSecret, domain); }

  private async getBotOpenId(appId: string, appSecret: string, domain?: string): Promise<string | null> {
    const cacheKey = `${domain || 'feishu'}:${appId}`;
    const cached = this.botOpenIdCache.get(cacheKey);
    if (cached) return cached;
    try {
      const token = await this.fetchTenantAccessToken(appId, appSecret, domain);
      const res = await this.fetchImpl(`${FeishuProtocol.apiBase(domain)}/open-apis/bot/v3/info`, { headers: { Authorization: `Bearer ${token}` } });
      const body = (await res.json().catch(() => ({}))) as { code?: number; bot?: { open_id?: string } };
      if (res.ok && body.code === 0 && typeof body.bot?.open_id === 'string') {
        this.botOpenIdCache.set(cacheKey, body.bot.open_id);
        return body.bot.open_id;
      }
    } catch { /* Optional scope or offline test */ }
    return null;
  }

  getPermissionWarnings(installation: Pick<ImBridgeInstallationContext, 'id' | 'configJson'>): ImBridgePermissionWarning[] {
    const warnings = [
      ...this.reactionsService.getPermissionWarnings(installation.id),
      ...this.docCommentService.getPermissionWarnings(installation.id),
    ];
    const cfg = FeishuProtocol.parseConfig(installation.configJson);
    const appId = cfg.appId?.trim();
    if (appId && this.contextService) {
      const historyWarn = this.contextService.getHistoryPermissionWarning(appId, cfg.domain);
      if (historyWarn) warnings.push(historyWarn);
    }
    return warnings;
  }

  async testConnection(installation: Pick<ImBridgeInstallationContext, 'id' | 'configJson'>): Promise<{ ok: boolean; checkName: string; detail: string }> {
    const creds = await this.resolveCredentials(installation);
    if (!creds) return { ok: false, checkName: 'Feishu Open API Credentials', detail: 'Missing Feishu App ID or App Secret' };
    try {
      const started = Date.now();
      await this.fetchTenantAccessToken(creds.appId, creds.appSecret, creds.domain, { bypassCache: true });
      const warnings = this.getPermissionWarnings(installation);
      const warnSuffix = warnings.length > 0 ? ` · Permission warnings: ${warnings.map((w) => w.scope).join(', ')}` : '';
      return { ok: true, checkName: 'Feishu Open API Credentials', detail: `Feishu Open API verified (${creds.domain || 'feishu'}, ${Date.now() - started}ms)${warnSuffix}` };
    } catch (err) {
      return { ok: false, checkName: 'Feishu Open API Credentials', detail: err instanceof Error ? err.message : String(err) };
    }
  }

  async parseInbound(
    installation: ImBridgeInstallationContext, rawBody: Record<string, unknown>,
    headers?: Record<string, string | string[] | undefined>, rawBodyBytes?: Buffer | string,
  ): Promise<ImBridgeInboundResult> {
    FeishuProtocol.verifyWebhookTimestamp(headers);
    const cfg = FeishuProtocol.parseConfig(installation.configJson);
    const encryptKey = await this.vault.getSecret(installation.id, 'encryptKey');
    if (!encryptKey) throw new UnauthorizedException('Feishu HTTP webhook requires encryptKey to be configured');

    const rawPayload = rawBodyBytes !== undefined ? rawBodyBytes : JSON.stringify(rawBody);
    FeishuProtocol.verifyWebhookSignature(headers, rawPayload, encryptKey);
    if (typeof rawBody.encrypt !== 'string') {
      throw new UnauthorizedException('Encrypted Feishu payload required when encryptKey is configured');
    }
    const payload = FeishuProtocol.decryptPayload(rawBody.encrypt, encryptKey);

    const expectedToken = await this.vault.getSecret(installation.id, 'verificationToken');
    if (expectedToken) {
      const header = payload.header as { token?: string } | undefined;
      const incomingToken = (typeof payload.token === 'string' && payload.token) || (typeof header?.token === 'string' && header.token) || '';
      if (!safeTokenEquals(incomingToken, expectedToken)) throw new UnauthorizedException('Invalid Feishu verification token');
    }

    const header = payload.header as { event_type?: string; app_id?: string } | undefined;
    if (cfg.appId?.trim() && header?.app_id && header.app_id !== cfg.appId.trim()) {
      throw new UnauthorizedException('Feishu app_id mismatch');
    }

    if (payload.type === 'url_verification' && typeof payload.challenge === 'string') {
      return { kind: 'challenge', eventType: 'feishu.url_verification', response: { challenge: payload.challenge } };
    }

    const eventType = header?.event_type || (typeof payload.type === 'string' ? payload.type : '');
    if (eventType === 'drive.notice.comment_add_v1') return this.parseDocCommentEvent(installation, payload);
    if (eventType !== 'im.message.receive_v1') return { kind: 'ignore', reason: eventType || 'unknown' };
    return this.parseMessageReceiveEvent(installation, payload);
  }

  async parseDocCommentEvent(
    installation: ImBridgeInstallationContext,
    rawEvent: Record<string, unknown>,
  ): Promise<ImBridgeInboundResult> {
    const cfg = FeishuProtocol.parseConfig(installation.configJson);
    const precheck = FeishuDocCommentPolicy.parseEventEnvelope(rawEvent, cfg.appId);
    if (!precheck.ok) return { kind: 'ignore', reason: precheck.reason };
    const creds = await this.resolveCredentials(installation);
    if (!creds) return { kind: 'ignore', reason: 'missing_credentials' };
    return this.docCommentService.parseCommentEvent(this, creds, installation.id, rawEvent);
  }

  async parseMessageReceiveEvent(
    installation: ImBridgeInstallationContext,
    rawEvent: Record<string, unknown>,
    options?: { skipParentId?: string },
  ): Promise<ImBridgeInboundResult> {
    const cfg = FeishuProtocol.parseConfig(installation.configJson);
    const header =
      rawEvent.header && typeof rawEvent.header === 'object'
        ? (rawEvent.header as { app_id?: string })
        : undefined;
    const nestedEvent =
      rawEvent.event && typeof rawEvent.event === 'object'
        ? (rawEvent.event as Record<string, unknown>)
        : undefined;
    const event = (nestedEvent ?? rawEvent) as {
      app_id?: string;
      sender?: { sender_type?: string; sender_id?: { open_id?: string; user_id?: string } };
      message?: {
        message_id?: string; chat_id?: string; chat_type?: string; message_type?: string;
        content?: string; parent_id?: string; root_id?: string; thread_id?: string;
        create_time?: string | number; mentions?: FeishuMention[];
      };
    };

    const incomingAppId =
      header?.app_id ||
      (typeof rawEvent.app_id === 'string' ? rawEvent.app_id : undefined) ||
      (typeof event.app_id === 'string' ? event.app_id : undefined);
    if (cfg.appId?.trim() && incomingAppId && incomingAppId !== cfg.appId.trim()) {
      return { kind: 'ignore', reason: 'app_id_mismatch' };
    }

    if (event?.sender?.sender_type === 'app') return { kind: 'ignore', reason: 'bot_message' };
    const msg = event?.message;
    if (!msg?.chat_id || !msg?.message_id) return { kind: 'ignore', reason: 'missing_message_fields' };

    const senderExternalId = event?.sender?.sender_id?.open_id || event?.sender?.sender_id?.user_id || undefined;
    const chatType: 'dm' | 'group' = msg.chat_type === 'p2p' ? 'dm' : 'group';

    const appId = cfg.appId?.trim();
    const needsSecret = Boolean(appId && (msg.mentions?.length || this.contextService));
    const appSecret = needsSecret ? await this.vault.getSecret(installation.id, 'appSecret') : null;
    const botOpenId =
      appId && appSecret && msg.mentions && msg.mentions.length > 0
        ? await this.getBotOpenId(appId, appSecret, cfg.domain)
        : appId
          ? (this.botOpenIdCache.get(`${cfg.domain || 'feishu'}:${appId}`) ?? null)
          : null;

    let mentionedBot = false;
    if (msg.mentions && msg.mentions.length > 0) {
      mentionedBot = botOpenId
        ? msg.mentions.some((m) => (typeof m.id === 'string' ? m.id === botOpenId : m.id?.open_id === botOpenId))
        : true;
    }

    const extracted = FeishuProtocol.extractMessagePayload(msg.message_type, msg.content, { mentions: msg.mentions, botOpenId });

    let content = extracted.text;
    let externalChatName: string | undefined;
    let senderName: string | undefined;
    let attachments: InboundAttachmentPayload[] = [];
    let contextMessages: InboundContextMessage[] = [];
    const existingBinding = this.prisma?.externalChannelBinding?.findUnique
      ? await this.prisma.externalChannelBinding
          .findUnique({
            where: { installationId_platform_externalChatId: { installationId: installation.id, platform: this.platform, externalChatId: msg.chat_id } },
            select: { enabled: true, policyJson: true },
          })
          .catch(() => null)
      : null;
    const effectivePolicy = BridgeChatPolicy.resolveEffectivePolicy(cfg as Record<string, unknown>, existingBinding?.policyJson);

    if (this.contextService && appId && appSecret && existingBinding?.enabled !== false) {
      const enriched = await this.contextService.enrichInboundContext(
        this, { appId, appSecret, domain: cfg.domain },
        {
          chatId: msg.chat_id, chatType, messageId: msg.message_id,
          messageType: msg.message_type, rawContent: msg.content,
          threadId: msg.thread_id?.trim() || undefined,
          rootId: msg.root_id?.trim() || undefined,
          parentId: msg.parent_id?.trim() || undefined,
          ...(options?.skipParentId ? { skipParentId: options.skipParentId } : {}),
          createTimeRaw: msg.create_time, senderExternalId, botOpenId, mentions: msg.mentions,
          triggerText: extracted.text, triggerMediaRefs: extracted.mediaRefs,
          contextHistoryLimit: effectivePolicy.contextHistoryLimit,
        },
      );
      ({ externalChatName, senderName, content, attachments, contextMessages } = enriched);
    }

    if (existingBinding?.enabled !== false && !content.trim() && attachments.length === 0) {
      if (!mentionedBot) return { kind: 'ignore', reason: 'empty_text' };
      const botMention = msg.mentions?.find((m) =>
        botOpenId ? (typeof m.id === 'string' ? m.id === botOpenId : m.id?.open_id === botOpenId) : true,
      );
      content = botMention?.name?.trim() ? `@${botMention.name.trim()}` : '@bot';
    }

    return {
      kind: 'message',
      message: {
        externalChatId: msg.chat_id,
        externalChatName,
        externalMessageId: msg.message_id,
        externalThreadId: msg.thread_id?.trim() || undefined,
        externalRootId: msg.root_id?.trim() || undefined,
        externalParentId: msg.parent_id?.trim() || undefined,
        senderExternalId,
        senderName,
        content,
        chatType,
        mentionedBot,
        ...(attachments.length > 0 ? { attachments } : {}),
        ...(contextMessages.length > 0 ? { contextMessages } : {}),
      },
    };
  }

  resolveReactionConfig(installation: Pick<ImBridgeInstallationContext, 'id' | 'configJson'>) {
    return FeishuProtocol.resolveReactionConfig(FeishuProtocol.parseConfig(installation.configJson));
  }

  async addReaction(installation: ImBridgeInstallationContext, params: { messageId: string; emojiType: string }): Promise<{ reactionId: string | null; permissionDenied?: boolean }> {
    if (FeishuDocCommentPolicy.isDocCommentMessageId(params.messageId)) return { reactionId: null };
    const creds = await this.resolveCredentials(installation);
    return creds ? this.reactionsService.addReaction(this, creds, installation.id, params.messageId, params.emojiType) : { reactionId: null };
  }

  async removeReaction(installation: ImBridgeInstallationContext, params: { messageId: string; reactionId: string }): Promise<boolean> {
    if (FeishuDocCommentPolicy.isDocCommentMessageId(params.messageId)) return false;
    const creds = await this.resolveCredentials(installation);
    return creds ? this.reactionsService.removeReaction(this, creds, installation.id, params.messageId, params.reactionId) : false;
  }

  supportsWorkingPlaceholder(externalChatId: string, externalMessageId: string): boolean {
    return FeishuDocCommentPolicy.isDocCommentChatId(externalChatId) && FeishuDocCommentPolicy.isDocCommentMessageId(externalMessageId);
  }

  async setWorkingPlaceholder(installation: ImBridgeInstallationContext, params: { chatId: string; externalMessageId: string; triggerMessageId: string; botId: string }): Promise<boolean> {
    const creds = await this.resolveCredentials(installation);
    return creds ? this.docCommentService.setWorkingPlaceholder(this, creds, installation.id, params) : false;
  }

  async clearWorkingPlaceholder(installation: ImBridgeInstallationContext, params: { chatId: string; externalMessageId: string; triggerMessageId: string; botId: string; status: string }): Promise<boolean> {
    const creds = await this.resolveCredentials(installation);
    return creds ? this.docCommentService.clearWorkingPlaceholder(this, creds, installation.id, params) : false;
  }

  async listRemoteChats(
    installation: Pick<ImBridgeInstallationContext, 'id' | 'configJson'>,
  ): Promise<RemoteBridgeChat[]> {
    const creds = await this.resolveCredentials(installation);
    if (!creds) throw new Error('Missing Feishu App ID or App Secret');
    const token = await this.fetchTenantAccessToken(creds.appId, creds.appSecret, creds.domain);
    return FeishuProtocol.listRemoteChats(this.fetchImpl, token, creds.domain);
  }

  supportsProactiveChat(externalChatId: string): boolean {
    return !FeishuDocCommentPolicy.isDocCommentChatId(externalChatId);
  }

  async sendProactive(
    installation: ImBridgeInstallationContext,
    params: {
      chatId: string; content: string; attachments?: OutboundAttachmentPayload[];
      uuid?: string; replyMode?: BridgeReplyMode;
    },
  ): Promise<{ httpStatus: number; externalMessageId?: string }> {
    if (FeishuDocCommentPolicy.isDocCommentChatId(params.chatId)) {
      throw new Error('Proactive send is not supported for Feishu doc comment bindings');
    }
    return this.deliverMessageToChat(installation, params);
  }

  async sendReply(
    installation: ImBridgeInstallationContext,
    params: {
      chatId: string; replyToMessageId: string; content: string;
      attachments?: OutboundAttachmentPayload[]; replyInThread?: boolean; uuid?: string;
      replyMode?: BridgeReplyMode; replyTarget?: BridgeReplyTarget;
      triggerMessageId?: string; preservePlaceholder?: boolean;
    },
  ): Promise<{ httpStatus: number; externalMessageId?: string }> {
    if (FeishuDocCommentPolicy.isDocCommentChatId(params.chatId)) {
      const creds = await this.resolveCredentials(installation);
      if (!creds) throw new Error('Missing Feishu App ID or App Secret');
      return this.docCommentService.sendCommentReply(this, creds, installation.id, {
        chatId: params.chatId, replyToMessageId: params.replyToMessageId, content: params.content,
        attachments: params.attachments, triggerMessageId: params.triggerMessageId,
        preservePlaceholder: params.preservePlaceholder,
      });
    }
    return this.deliverMessageToChat(installation, params);
  }

  private async deliverMessageToChat(
    installation: ImBridgeInstallationContext,
    params: {
      chatId: string; replyToMessageId?: string; content: string;
      attachments?: OutboundAttachmentPayload[]; replyInThread?: boolean; uuid?: string;
      replyMode?: BridgeReplyMode; replyTarget?: BridgeReplyTarget;
    },
  ): Promise<{ httpStatus: number; externalMessageId?: string }> {
    const creds = await this.resolveCredentials(installation);
    if (!creds) throw new Error('Missing Feishu App ID or App Secret');
    const token = await this.fetchTenantAccessToken(creds.appId, creds.appSecret, creds.domain);
    const base = FeishuProtocol.apiBase(creds.domain);
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    const text = params.content.trim();
    let httpStatus = 200;
    let externalMessageId: string | undefined;

    if (text) {
      const attempts = params.replyToMessageId
        ? FeishuProtocol.buildReplyAttempts(base, params.chatId, params.replyToMessageId, text, {
            replyInThread: params.replyInThread, uuid: params.uuid,
            replyMode: params.replyMode, replyTarget: params.replyTarget,
          })
        : FeishuProtocol.buildProactiveAttempts(base, params.chatId, text, {
            uuid: params.uuid, replyMode: params.replyMode,
          });
      let delivered = false;
      let lastErr = 'Feishu send failed';
      for (const attempt of attempts) {
        const res = await this.fetchImpl(attempt.url, { method: 'POST', headers, body: JSON.stringify(attempt.body) });
        const parsed = await FeishuProtocol.parseFeishuApiResponse(res);
        if (parsed.ok) {
          httpStatus = parsed.status;
          externalMessageId = typeof parsed.data?.message_id === 'string' ? parsed.data.message_id.trim() || undefined : undefined;
          delivered = true;
          break;
        }
        lastErr = `Feishu send failed (HTTP ${parsed.status}, code=${parsed.code ?? 'unknown'}): ${parsed.msg || 'rejected'}`;
      }
      if (!delivered) throw new Error(lastErr);
    }

    if (params.attachments && params.attachments.length > 0) {
      const mediaResult = await this.mediaService.sendOutboundAttachments(this, creds, {
        chatId: params.chatId,
        ...(params.replyToMessageId ? { replyToMessageId: params.replyToMessageId } : {}),
        attachments: params.attachments,
        replyInThread: Boolean(params.replyToMessageId && params.replyInThread),
        uuid: params.uuid,
        ...(params.replyToMessageId && params.replyTarget ? { replyTarget: params.replyTarget } : {}),
      });
      if (!externalMessageId && mediaResult.externalMessageId) externalMessageId = mediaResult.externalMessageId;
      if (!text && mediaResult.sentCount === 0) {
        throw new Error(`Feishu outbound attachment delivery failed (0/${params.attachments.length} delivered)`);
      }
    }
    return { httpStatus, ...(externalMessageId ? { externalMessageId } : {}) };
  }
}
