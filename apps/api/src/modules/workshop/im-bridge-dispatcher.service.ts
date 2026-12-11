import { randomUUID } from 'node:crypto';
import type { ChatPrismaClient } from '@bubai/db';
import { Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { PRISMA_CLIENT } from '../../common/constants/injection-tokens.js';
import {
  MessageCreatedEvent,
  MessageUpdatedEvent,
} from '../../common/events/domain-events.js';
import { EventNames } from '../../common/events/event-names.js';
import { FeishuBridgeAdapter } from './feishu-bridge.adapter.js';
import { FeishuProtocol } from './feishu-protocol.policy.js';
import type {
  ImBridgeAdapter,
  ImBridgeInboundResult,
  ImBridgeInstallationContext,
  ImBridgePlatform,
} from './im-bridge-adapter.interface.js';
import { WorkshopBridgeService } from './workshop-bridge.service.js';

@Injectable()
export class ImBridgeDispatcherService {
  private readonly logger = new Logger(ImBridgeDispatcherService.name);
  private readonly byPluginId = new Map<string, ImBridgeAdapter>();
  private readonly byPlatform = new Map<string, ImBridgeAdapter>();

  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    private readonly bridge: WorkshopBridgeService,
    feishuAdapter: FeishuBridgeAdapter,
  ) {
    this.registerAdapter(feishuAdapter);
  }

  registerAdapter(adapter: ImBridgeAdapter): void {
    this.byPluginId.set(adapter.pluginId, adapter);
    this.byPlatform.set(adapter.platform, adapter);
  }

  hasAdapter(pluginId: string): boolean {
    return this.byPluginId.has(pluginId);
  }

  async testInstallation(installation: Pick<ImBridgeInstallationContext, 'id' | 'pluginId' | 'configJson'>) {
    const adapter = this.byPluginId.get(installation.pluginId);
    if (!adapter) {
      throw new NotFoundException(`No IM bridge adapter registered for "${installation.pluginId}"`);
    }
    const result = await adapter.testConnection(installation);
    await this.prisma.workshopInstallation.update({
      where: { id: installation.id },
      data: {
        lastTestedAt: new Date(),
        lastError: result.ok ? null : result.detail,
        status: result.ok ? 'active' : 'degraded',
      },
    });
    return {
      ok: result.ok,
      checks: [
        {
          name: result.checkName,
          status: result.ok ? 'pass' : 'fail',
          detail: result.detail,
        },
      ],
    };
  }

  async handleInboundWebhook(
    installation: ImBridgeInstallationContext,
    rawBody: Record<string, unknown>,
    headers?: Record<string, string | string[] | undefined>,
    rawBodyBytes?: Buffer | string,
  ): Promise<Record<string, unknown>> {
    const adapter = this.byPluginId.get(installation.pluginId);
    if (!adapter) {
      throw new NotFoundException(`No IM bridge adapter registered for "${installation.pluginId}"`);
    }

    const parsed = await adapter.parseInbound(installation, rawBody, headers, rawBodyBytes);
    return this.handleInboundEvent(installation, parsed, adapter.platform);
  }

  async handleInboundEvent(
    installation: ImBridgeInstallationContext,
    parsed: ImBridgeInboundResult,
    platformOverride?: ImBridgePlatform,
  ): Promise<Record<string, unknown>> {
    if (parsed.kind === 'challenge') {
      await this.prisma.workshopDeliveryLog.create({
        data: {
          organizationId: installation.organizationId,
          installationId: installation.id,
          direction: 'inbound',
          eventType: parsed.eventType,
          deliveryId: randomUUID(),
          httpStatus: 200,
          latencyMs: 0,
          ok: true,
        },
      });
      return parsed.response;
    }

    if (parsed.kind === 'ignore') {
      return { ok: true, ignored: parsed.reason };
    }

    const provider = platformOverride ?? this.byPluginId.get(installation.pluginId)?.platform;
    if (!provider) {
      throw new NotFoundException(`No IM bridge adapter registered for "${installation.pluginId}"`);
    }

    const m = parsed.message;
    return this.bridge.ingestMessage(installation.organizationId, installation.createdBy, {
      installationId: installation.id,
      provider,
      externalChatId: m.externalChatId,
      externalChatName: m.externalChatName,
      externalMessageId: m.externalMessageId,
      ...(m.externalThreadId ? { externalThreadId: m.externalThreadId } : {}),
      ...(m.externalRootId ? { externalRootId: m.externalRootId } : {}),
      ...(m.externalParentId ? { externalParentId: m.externalParentId } : {}),
      senderExternalId: m.senderExternalId,
      senderName: m.senderName,
      content: m.content,
      targetBotId: installation.botId ?? undefined,
      chatType: m.chatType,
      mentionedBot: m.mentionedBot,
      ...(m.attachments?.length ? { attachments: m.attachments } : {}),
      ...(m.contextMessages?.length ? { contextMessages: m.contextMessages } : {}),
    });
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

    const agentMsg = await this.prisma.message.findUnique({
      where: { id: messageId },
      select: { agentRequestId: true, card: true },
    });
    const cardTriggerId =
      agentMsg?.card &&
      typeof agentMsg.card === 'object' &&
      typeof (agentMsg.card as { triggerMessageId?: unknown }).triggerMessageId === 'string'
        ? (agentMsg.card as { triggerMessageId: string }).triggerMessageId.trim()
        : '';
    const triggerMessageId = agentMsg?.agentRequestId || cardTriggerId || null;
    if (!triggerMessageId) return false;

    const triggerMsg = await this.prisma.message.findUnique({
      where: { id: triggerMessageId },
      select: { adapterMeta: true },
    });
    const replyToId = FeishuProtocol.extractExternalMessageId(triggerMsg?.adapterMeta);
    if (!replyToId) return false;

    const triggerBridgeMeta = (
      triggerMsg?.adapterMeta as
        | { bridge?: { installationId?: unknown; externalChatId?: unknown } }
        | null
        | undefined
    )?.bridge;
    const triggerInstallationId =
      typeof triggerBridgeMeta?.installationId === 'string' && triggerBridgeMeta.installationId.trim()
        ? triggerBridgeMeta.installationId.trim()
        : null;
    const triggerExternalChatId =
      typeof triggerBridgeMeta?.externalChatId === 'string' && triggerBridgeMeta.externalChatId.trim()
        ? triggerBridgeMeta.externalChatId.trim()
        : null;

    let adapter: ImBridgeAdapter | undefined;
    let installation: ImBridgeInstallationContext & { enabled: boolean } | null = null;
    let replyChatId = triggerExternalChatId;

    if (triggerInstallationId) {
      const found = await this.prisma.workshopInstallation.findUnique({
        where: { id: triggerInstallationId },
      });
      if (!found || !found.enabled) return false;
      adapter = this.byPluginId.get(found.pluginId);
      if (!adapter) return false;
      if (found.botId && typeof payload.senderId === 'string' && payload.senderId !== found.botId) {
        return false;
      }
      installation = found;
      if (!replyChatId) {
        const binding = await this.prisma.externalChannelBinding.findFirst({
          where: { installationId: found.id, bubChannelId: channelId },
        });
        replyChatId = binding?.externalChatId ?? null;
      }
    } else {
      const binding = await this.prisma.externalChannelBinding.findFirst({
        where: { bubChannelId: channelId },
      });
      if (!binding) return false;
      adapter = this.byPlatform.get(binding.platform);
      if (!adapter) return false;
      if (binding.botId && typeof payload.senderId === 'string' && payload.senderId !== binding.botId) {
        return false;
      }
      const found = await this.prisma.workshopInstallation.findUnique({
        where: { id: binding.installationId },
      });
      if (!found || !found.enabled || found.pluginId !== adapter.pluginId) return false;
      installation = found;
      replyChatId = replyChatId ?? binding.externalChatId;
    }

    if (!installation || !adapter || !replyChatId) return false;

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

    const started = Date.now();
    try {
      const { httpStatus } = await adapter.sendReply(installation, {
        chatId: replyChatId,
        replyToMessageId: replyToId,
        content,
      });

      await this.prisma.workshopDeliveryLog.create({
        data: {
          organizationId: installation.organizationId,
          installationId: installation.id,
          direction: 'outbound',
          eventType: `bridge.${adapter.platform}.reply`,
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
      this.logger.warn(
        `Failed to send ${adapter.platform} reply for channel=${channelId}: ${errMsg}`,
      );
      await this.prisma.workshopDeliveryLog.create({
        data: {
          organizationId: installation.organizationId,
          installationId: installation.id,
          direction: 'outbound',
          eventType: `bridge.${adapter.platform}.reply`,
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
}
