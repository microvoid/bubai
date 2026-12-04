import { randomUUID } from 'node:crypto';
import type { ChatPrismaClient } from '@buzz-botmux/db';
import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { PRISMA_CLIENT } from '../../common/constants/injection-tokens.js';
import {
  MessageCreatedEvent,
  MessageUpdatedEvent,
} from '../../common/events/domain-events.js';
import { EventNames } from '../../common/events/event-names.js';
import { FeishuProtocol } from './feishu-protocol.policy.js';
import { SecretVaultService } from './secret-vault.service.js';
import { WorkshopBridgeService } from './workshop-bridge.service.js';

interface FeishuTokenCacheEntry {
  token: string;
  expiresAt: number;
}

@Injectable()
export class FeishuWebhookService {
  private readonly logger = new Logger(FeishuWebhookService.name);
  private readonly tokenCache = new Map<string, FeishuTokenCacheEntry>();
  private readonly botOpenIdCache = new Map<string, string>();
  private fetchImpl: typeof fetch = fetch;

  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    private readonly vault: SecretVaultService,
    private readonly bridge: WorkshopBridgeService,
  ) {}

  setFetchForTest(fn: typeof fetch) {
    this.fetchImpl = fn;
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

  async testInstallation(installation: { id: string; configJson: string }) {
    const cfg = FeishuProtocol.parseConfig(installation.configJson);
    const appId = cfg.appId?.trim();
    const appSecret = await this.vault.getSecret(installation.id, 'appSecret');
    let ok = false;
    let detail = 'Missing Feishu App ID or App Secret';
    if (appId && appSecret) {
      try {
        const started = Date.now();
        await this.fetchTenantAccessToken(appId, appSecret, cfg.domain, { bypassCache: true });
        ok = true;
        detail = `Feishu Open API verified (${cfg.domain || 'feishu'}, ${Date.now() - started}ms)`;
      } catch (err) {
        detail = err instanceof Error ? err.message : String(err);
      }
    }
    await this.prisma.workshopInstallation.update({
      where: { id: installation.id },
      data: {
        lastTestedAt: new Date(),
        lastError: ok ? null : detail,
        status: ok ? 'active' : 'degraded',
      },
    });
    return {
      ok,
      checks: [
        {
          name: 'Feishu Open API Credentials',
          status: ok ? 'pass' : 'fail',
          detail,
        },
      ],
    };
  }

  async handleInboundEvent(
    installation: {
      id: string;
      organizationId: string | null;
      botId: string | null;
      configJson: string;
      createdBy: string | null;
    },
    rawBody: Record<string, unknown>,
    headers?: Record<string, string | string[] | undefined>,
  ): Promise<Record<string, unknown>> {
    FeishuProtocol.verifyWebhookTimestamp(headers);
    const cfg = FeishuProtocol.parseConfig(installation.configJson);
    const encryptKey = await this.vault.getSecret(installation.id, 'encryptKey');
    let payload = rawBody;

    if (typeof rawBody.encrypt === 'string') {
      if (!encryptKey) {
        throw new BadRequestException(
          'Received encrypted Feishu event, but encryptKey is not configured on this installation',
        );
      }
      payload = FeishuProtocol.decryptPayload(rawBody.encrypt, encryptKey);
    } else if (encryptKey) {
      throw new UnauthorizedException('Encrypted Feishu payload required when encryptKey is configured');
    }

    const expectedToken = await this.vault.getSecret(installation.id, 'verificationToken');
    if (expectedToken) {
      const header = payload.header as { token?: string } | undefined;
      const incomingToken =
        (typeof payload.token === 'string' && payload.token) ||
        (typeof header?.token === 'string' && header.token) ||
        '';
      if (incomingToken !== expectedToken) {
        throw new UnauthorizedException('Invalid Feishu verification token');
      }
    }

    const header = payload.header as { event_type?: string; app_id?: string } | undefined;
    if (cfg.appId?.trim() && header?.app_id && header.app_id !== cfg.appId.trim()) {
      throw new UnauthorizedException('Feishu app_id mismatch');
    }

    if (payload.type === 'url_verification' && typeof payload.challenge === 'string') {
      await this.prisma.workshopDeliveryLog.create({
        data: {
          organizationId: installation.organizationId,
          installationId: installation.id,
          direction: 'inbound',
          eventType: 'feishu.url_verification',
          deliveryId: randomUUID(),
          httpStatus: 200,
          latencyMs: 0,
          ok: true,
        },
      });
      return { challenge: payload.challenge };
    }

    const eventType = header?.event_type || (typeof payload.type === 'string' ? payload.type : '');
    if (eventType !== 'im.message.receive_v1') {
      return { ok: true, ignored: eventType || 'unknown' };
    }

    const event = payload.event as
      | {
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
            mentions?: Array<{ key?: string; name?: string; id?: { open_id?: string } }>;
          };
        }
      | undefined;

    if (event?.sender?.sender_type === 'app') {
      return { ok: true, ignored: 'bot_message' };
    }

    const msg = event?.message;
    if (!msg?.chat_id || !msg?.message_id) {
      return { ok: true, ignored: 'missing_message_fields' };
    }

    const text = FeishuProtocol.extractText(msg.message_type, msg.content);
    if (!text) return { ok: true, ignored: 'empty_text' };

    const senderExternalId =
      event?.sender?.sender_id?.open_id || event?.sender?.sender_id?.user_id || undefined;
    const chatType: 'dm' | 'group' = msg.chat_type === 'p2p' ? 'dm' : 'group';
    let mentionedBot = false;
    if (msg.mentions && msg.mentions.length > 0) {
      const appId = cfg.appId?.trim();
      const appSecret = appId ? await this.vault.getSecret(installation.id, 'appSecret') : null;
      const botOpenId = appId && appSecret ? await this.getBotOpenId(appId, appSecret, cfg.domain) : null;
      mentionedBot = botOpenId
        ? msg.mentions.some((m) => m.id?.open_id === botOpenId)
        : true;
    }

    return this.bridge.ingestMessage(
      installation.organizationId,
      installation.createdBy,
      {
        installationId: installation.id,
        provider: 'feishu',
        externalChatId: msg.chat_id,
        externalMessageId: msg.message_id,
        senderExternalId,
        content: text,
        targetBotId: installation.botId ?? undefined,
        chatType,
        mentionedBot,
      },
    );
  }

  @OnEvent(EventNames.MessageCreated)
  async onMessageCreated(event: MessageCreatedEvent): Promise<void> {
    await this.maybeDispatchOutbound(event.channel.id, event.formattedPayload);
  }

  @OnEvent(EventNames.MessageUpdated)
  async onMessageUpdated(event: MessageUpdatedEvent): Promise<void> {
    const channelId = typeof event.channel === 'string' ? event.channel : event.channel.id;
    await this.maybeDispatchOutbound(channelId, event.formattedPayload);
  }

  async maybeDispatchOutbound(
    channelId: string,
    payload: Record<string, unknown>,
  ): Promise<boolean> {
    if (!FeishuProtocol.isTerminalAgentPayload(payload)) return false;
    const messageId = typeof payload.id === 'string' ? payload.id : '';
    const content = typeof payload.content === 'string' ? payload.content.trim() : '';
    if (!messageId || !content) return false;

    const binding = await this.prisma.externalChannelBinding.findFirst({
      where: { bubChannelId: channelId, platform: 'feishu' },
    });
    if (!binding) return false;

    if (binding.botId && typeof payload.senderId === 'string' && payload.senderId !== binding.botId) {
      return false;
    }

    const installation = await this.prisma.workshopInstallation.findUnique({
      where: { id: binding.installationId },
    });
    if (!installation || !installation.enabled || installation.pluginId !== 'bub.feishu-bridge') {
      return false;
    }

    const alreadySent = await this.prisma.workshopDeliveryLog.findFirst({
      where: {
        installationId: installation.id,
        direction: 'outbound',
        deliveryId: messageId,
        ok: true,
      },
      select: { id: true },
    });
    if (alreadySent) return false;

    const agentMsg = await this.prisma.message.findUnique({
      where: { id: messageId },
      select: { agentRequestId: true },
    });
    if (!agentMsg?.agentRequestId) return false;
    const triggerMsg = await this.prisma.message.findUnique({
      where: { id: agentMsg.agentRequestId },
      select: { adapterMeta: true },
    });
    const replyToId = FeishuProtocol.extractExternalMessageId(triggerMsg?.adapterMeta);
    if (!replyToId) return false;

    const cfg = FeishuProtocol.parseConfig(installation.configJson);
    const appId = cfg.appId?.trim();
    const appSecret = await this.vault.getSecret(installation.id, 'appSecret');
    if (!appId || !appSecret) return false;

    const started = Date.now();
    try {
      const token = await this.fetchTenantAccessToken(appId, appSecret, cfg.domain);
      const httpStatus = await this.sendFeishuReply({
        domain: cfg.domain,
        token,
        chatId: binding.externalChatId,
        replyToMessageId: replyToId,
        content,
      });

      await this.prisma.workshopDeliveryLog.create({
        data: {
          organizationId: installation.organizationId,
          installationId: installation.id,
          direction: 'outbound',
          eventType: 'bridge.feishu.reply',
          deliveryId: messageId,
          turnId: messageId,
          httpStatus,
          latencyMs: Date.now() - started,
          attempt: 1,
          ok: true,
          requestPreview: content.slice(0, 500),
        },
      });
      return true;
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      this.logger.warn(`Failed to send Feishu reply for channel=${channelId}: ${errMsg}`);
      await this.prisma.workshopDeliveryLog.create({
        data: {
          organizationId: installation.organizationId,
          installationId: installation.id,
          direction: 'outbound',
          eventType: 'bridge.feishu.reply',
          deliveryId: messageId,
          turnId: messageId,
          httpStatus: 0,
          latencyMs: Date.now() - started,
          attempt: 1,
          ok: false,
          error: errMsg.slice(0, 500),
        },
      });
      return false;
    }
  }

  private async sendFeishuReply(params: {
    domain?: string;
    token: string;
    chatId: string;
    replyToMessageId: string;
    content: string;
  }): Promise<number> {
    const base = FeishuProtocol.apiBase(params.domain);
    const headers = {
      Authorization: `Bearer ${params.token}`,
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
      if (parsed.ok) return parsed.status;
      lastErr = `Feishu send failed (HTTP ${parsed.status}, code=${parsed.code ?? 'unknown'}): ${parsed.msg || 'rejected'}`;
    }
    throw new Error(lastErr);
  }
}
