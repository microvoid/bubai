import { Injectable, Optional, UnauthorizedException } from '@nestjs/common';
import { safeTokenEquals } from '../../common/security/crypto.util.js';
import { FeishuContextService, type FeishuApiClient } from './feishu-context.service.js';
import { FeishuProtocol, type FeishuMention } from './feishu-protocol.policy.js';
import type {
  ImBridgeAdapter,
  ImBridgeInboundResult,
  ImBridgeInstallationContext,
  InboundAttachmentPayload,
  InboundContextMessage,
} from './im-bridge-adapter.interface.js';
import { SecretVaultService } from './secret-vault.service.js';

interface FeishuTokenCacheEntry {
  token: string;
  expiresAt: number;
}

@Injectable()
export class FeishuBridgeAdapter implements ImBridgeAdapter, FeishuApiClient {
  readonly pluginId = 'bub.feishu-bridge';
  readonly platform = 'feishu' as const;

  private readonly tokenCache = new Map<string, FeishuTokenCacheEntry>();
  private readonly botOpenIdCache = new Map<string, string>();
  private fetchImpl: typeof fetch = fetch;

  constructor(
    private readonly vault: SecretVaultService,
    @Optional() private readonly contextService?: FeishuContextService,
  ) {}

  setFetchForTest(fn: typeof fetch): void {
    this.fetchImpl = fn;
  }

  getFetch(): typeof fetch {
    return this.fetchImpl;
  }

  async fetchTenantAccessToken(
    appId: string,
    appSecret: string,
    domain?: string,
    options?: { bypassCache?: boolean },
  ): Promise<string> {
    const cacheKey = `${domain || 'feishu'}:${appId}`;
    if (!options?.bypassCache) {
      const cached = this.tokenCache.get(cacheKey);
      if (cached && cached.expiresAt > Date.now() + 60_000) {
        return cached.token;
      }
    }

    const res = await this.fetchImpl(
      `${FeishuProtocol.apiBase(domain)}/open-apis/auth/v3/tenant_access_token/internal`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
      },
    );
    const data = (await res.json().catch(() => ({}))) as {
      code?: number;
      msg?: string;
      tenant_access_token?: string;
      expire?: number;
    };
    if (!res.ok || (data.code !== undefined && data.code !== 0) || !data.tenant_access_token) {
      this.tokenCache.delete(cacheKey);
      throw new Error(
        `Feishu auth failed (HTTP ${res.status}, code=${data.code ?? 'unknown'}): ${data.msg || 'missing token'}`,
      );
    }
    const ttlMs = Math.max(60, (data.expire ?? 7200) - 120) * 1000;
    this.tokenCache.set(cacheKey, {
      token: data.tenant_access_token,
      expiresAt: Date.now() + ttlMs,
    });
    return data.tenant_access_token;
  }

  private async getBotOpenId(
    appId: string,
    appSecret: string,
    domain?: string,
  ): Promise<string | null> {
    const cacheKey = `${domain || 'feishu'}:${appId}`;
    const cached = this.botOpenIdCache.get(cacheKey);
    if (cached) return cached;
    try {
      const token = await this.fetchTenantAccessToken(appId, appSecret, domain);
      const res = await this.fetchImpl(`${FeishuProtocol.apiBase(domain)}/open-apis/bot/v3/info`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const body = (await res.json().catch(() => ({}))) as {
        code?: number;
        bot?: { open_id?: string };
      };
      if (res.ok && body.code === 0 && typeof body.bot?.open_id === 'string') {
        this.botOpenIdCache.set(cacheKey, body.bot.open_id);
        return body.bot.open_id;
      }
    } catch {
      // Optional scope or offline test: fall back cleanly
    }
    return null;
  }

  async testConnection(
    installation: Pick<ImBridgeInstallationContext, 'id' | 'configJson'>,
  ): Promise<{ ok: boolean; checkName: string; detail: string }> {
    const cfg = FeishuProtocol.parseConfig(installation.configJson);
    const appId = cfg.appId?.trim();
    const appSecret = await this.vault.getSecret(installation.id, 'appSecret');
    if (!appId || !appSecret) {
      return {
        ok: false,
        checkName: 'Feishu Open API Credentials',
        detail: 'Missing Feishu App ID or App Secret',
      };
    }
    try {
      const started = Date.now();
      await this.fetchTenantAccessToken(appId, appSecret, cfg.domain, { bypassCache: true });
      return {
        ok: true,
        checkName: 'Feishu Open API Credentials',
        detail: `Feishu Open API verified (${cfg.domain || 'feishu'}, ${Date.now() - started}ms)`,
      };
    } catch (err) {
      return {
        ok: false,
        checkName: 'Feishu Open API Credentials',
        detail: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async parseInbound(
    installation: ImBridgeInstallationContext,
    rawBody: Record<string, unknown>,
    headers?: Record<string, string | string[] | undefined>,
    rawBodyBytes?: Buffer | string,
  ): Promise<ImBridgeInboundResult> {
    FeishuProtocol.verifyWebhookTimestamp(headers);
    const cfg = FeishuProtocol.parseConfig(installation.configJson);
    const encryptKey = await this.vault.getSecret(installation.id, 'encryptKey');
    if (!encryptKey) {
      throw new UnauthorizedException(
        'Feishu HTTP webhook requires encryptKey to be configured',
      );
    }

    const rawPayload = rawBodyBytes !== undefined ? rawBodyBytes : JSON.stringify(rawBody);
    FeishuProtocol.verifyWebhookSignature(headers, rawPayload, encryptKey);
    if (typeof rawBody.encrypt !== 'string') {
      throw new UnauthorizedException(
        'Encrypted Feishu payload required when encryptKey is configured',
      );
    }
    const payload = FeishuProtocol.decryptPayload(rawBody.encrypt, encryptKey);

    const expectedToken = await this.vault.getSecret(installation.id, 'verificationToken');
    if (expectedToken) {
      const header = payload.header as { token?: string } | undefined;
      const incomingToken =
        (typeof payload.token === 'string' && payload.token) ||
        (typeof header?.token === 'string' && header.token) ||
        '';
      if (!safeTokenEquals(incomingToken, expectedToken)) {
        throw new UnauthorizedException('Invalid Feishu verification token');
      }
    }

    const header = payload.header as { event_type?: string; app_id?: string } | undefined;
    if (cfg.appId?.trim() && header?.app_id && header.app_id !== cfg.appId.trim()) {
      throw new UnauthorizedException('Feishu app_id mismatch');
    }

    if (payload.type === 'url_verification' && typeof payload.challenge === 'string') {
      return {
        kind: 'challenge',
        eventType: 'feishu.url_verification',
        response: { challenge: payload.challenge },
      };
    }

    const eventType = header?.event_type || (typeof payload.type === 'string' ? payload.type : '');
    if (eventType !== 'im.message.receive_v1') {
      return { kind: 'ignore', reason: eventType || 'unknown' };
    }

    return this.parseMessageReceiveEvent(installation, payload);
  }

  async parseMessageReceiveEvent(
    installation: ImBridgeInstallationContext,
    rawEvent: Record<string, unknown>,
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
      sender?: {
        sender_type?: string;
        sender_id?: { open_id?: string; user_id?: string };
      };
      message?: {
        message_id?: string;
        chat_id?: string;
        chat_type?: string;
        message_type?: string;
        content?: string;
        parent_id?: string;
        root_id?: string;
        thread_id?: string;
        create_time?: string | number;
        mentions?: FeishuMention[];
      };
    };

    const incomingAppId =
      header?.app_id ||
      (typeof rawEvent.app_id === 'string' ? rawEvent.app_id : undefined) ||
      (typeof event.app_id === 'string' ? event.app_id : undefined);
    if (cfg.appId?.trim() && incomingAppId && incomingAppId !== cfg.appId.trim()) {
      return { kind: 'ignore', reason: 'app_id_mismatch' };
    }

    if (event?.sender?.sender_type === 'app') {
      return { kind: 'ignore', reason: 'bot_message' };
    }

    const msg = event?.message;
    if (!msg?.chat_id || !msg?.message_id) {
      return { kind: 'ignore', reason: 'missing_message_fields' };
    }

    const senderExternalId =
      event?.sender?.sender_id?.open_id || event?.sender?.sender_id?.user_id || undefined;
    const chatType: 'dm' | 'group' = msg.chat_type === 'p2p' ? 'dm' : 'group';

    const appId = cfg.appId?.trim();
    const needsSecret = Boolean(appId && (msg.mentions?.length || this.contextService));
    const appSecret = needsSecret ? await this.vault.getSecret(installation.id, 'appSecret') : null;
    const botOpenId =
      appId && appSecret && msg.mentions && msg.mentions.length > 0
        ? await this.getBotOpenId(appId, appSecret, cfg.domain)
        : null;

    let mentionedBot = false;
    if (msg.mentions && msg.mentions.length > 0) {
      mentionedBot = botOpenId
        ? msg.mentions.some((m) =>
            typeof m.id === 'string' ? m.id === botOpenId : m.id?.open_id === botOpenId,
          )
        : true;
    }

    const extracted = FeishuProtocol.extractMessagePayload(msg.message_type, msg.content, {
      mentions: msg.mentions,
      botOpenId,
    });

    let content = extracted.text;
    let externalChatName: string | undefined;
    let senderName: string | undefined;
    let attachments: InboundAttachmentPayload[] = [];
    let contextMessages: InboundContextMessage[] = [];

    if (this.contextService && appId && appSecret) {
      const enriched = await this.contextService.enrichInboundContext(
        this,
        { appId, appSecret, domain: cfg.domain },
        {
          chatId: msg.chat_id,
          chatType,
          messageId: msg.message_id,
          threadId: msg.thread_id?.trim() || undefined,
          parentId: msg.parent_id?.trim() || undefined,
          createTimeRaw: msg.create_time,
          senderExternalId,
          botOpenId,
          mentions: msg.mentions,
          triggerText: extracted.text,
          triggerMediaRefs: extracted.mediaRefs,
          contextHistoryLimit: FeishuProtocol.resolveContextHistoryLimit(cfg),
        },
      );
      externalChatName = enriched.externalChatName;
      senderName = enriched.senderName;
      content = enriched.content;
      attachments = enriched.attachments;
      contextMessages = enriched.contextMessages;
    }

    if (!content.trim() && attachments.length === 0) {
      return { kind: 'ignore', reason: 'empty_text' };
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

  async sendReply(
    installation: ImBridgeInstallationContext,
    params: { chatId: string; replyToMessageId: string; content: string },
  ): Promise<{ httpStatus: number }> {
    const cfg = FeishuProtocol.parseConfig(installation.configJson);
    const appId = cfg.appId?.trim();
    const appSecret = await this.vault.getSecret(installation.id, 'appSecret');
    if (!appId || !appSecret) {
      throw new Error('Missing Feishu App ID or App Secret');
    }
    const token = await this.fetchTenantAccessToken(appId, appSecret, cfg.domain);
    const base = FeishuProtocol.apiBase(cfg.domain);
    const headers = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    };
    const cardContent = JSON.stringify({
      schema: '2.0',
      config: { wide_screen_mode: true },
      body: { elements: [{ tag: 'markdown', content: params.content }] },
    });
    const textContent = JSON.stringify({ text: params.content });
    const replyUrl = `${base}/open-apis/im/v1/messages/${encodeURIComponent(params.replyToMessageId)}/reply`;
    const chatUrl = `${base}/open-apis/im/v1/messages?receive_id_type=chat_id`;

    const attempts: Array<{ url: string; body: Record<string, unknown> }> = [
      { url: replyUrl, body: { msg_type: 'interactive', content: cardContent } },
      { url: replyUrl, body: { msg_type: 'text', content: textContent } },
      { url: chatUrl, body: { receive_id: params.chatId, msg_type: 'text', content: textContent } },
    ];

    let lastErr = 'Feishu reply failed';
    for (const attempt of attempts) {
      const res = await this.fetchImpl(attempt.url, {
        method: 'POST',
        headers,
        body: JSON.stringify(attempt.body),
      });
      const parsed = await FeishuProtocol.parseFeishuApiResponse(res);
      if (parsed.ok) return { httpStatus: parsed.status };
      lastErr = `Feishu send failed (HTTP ${parsed.status}, code=${parsed.code ?? 'unknown'}): ${parsed.msg || 'rejected'}`;
    }
    throw new Error(lastErr);
  }
}
