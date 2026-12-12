import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { ChatPrismaClient } from '@bubai/db';
import { Inject, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { PRISMA_CLIENT, UPLOAD_STORAGE } from '../../common/constants/injection-tokens.js';
import {
  MessageCreatedEvent,
  MessageUpdatedEvent,
} from '../../common/events/domain-events.js';
import { EventNames } from '../../common/events/event-names.js';
import type { UploadStorage } from '../../storage/upload-storage.interface.js';
import { FeishuBridgeAdapter } from './feishu-bridge.adapter.js';
import { MAX_FEISHU_MEDIA_COUNT, MAX_FEISHU_OUTBOUND_FILE_BYTES } from './feishu-media.service.js';
import { FeishuProtocol } from './feishu-protocol.policy.js';
import { FeishuReactionsService } from './feishu-reactions.service.js';
import type {
  ImBridgeAdapter,
  ImBridgeInboundResult,
  ImBridgeInstallationContext,
  ImBridgePlatform,
  OutboundAttachmentPayload,
} from './im-bridge-adapter.interface.js';
import { WorkshopBridgeService } from './workshop-bridge.service.js';

interface StoredMessageAttachment {
  name?: unknown;
  mimeType?: unknown;
  size?: unknown;
  url?: unknown;
}

@Injectable()
export class ImBridgeDispatcherService {
  private readonly logger = new Logger(ImBridgeDispatcherService.name);
  private readonly byPluginId = new Map<string, ImBridgeAdapter>();
  private readonly byPlatform = new Map<string, ImBridgeAdapter>();

  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    private readonly bridge: WorkshopBridgeService,
    feishuAdapter: FeishuBridgeAdapter,
    @Optional() private readonly reactions: FeishuReactionsService = new FeishuReactionsService(),
    @Optional() @Inject(UPLOAD_STORAGE) private readonly storage?: UploadStorage,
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
    const permWarnings = adapter.getPermissionWarnings?.(installation) ?? [];
    await this.prisma.workshopInstallation.update({
      where: { id: installation.id },
      data: {
        lastTestedAt: new Date(),
        lastError: result.ok ? null : result.detail,
        status: result.ok ? 'active' : 'degraded',
      },
    });
    const checks: Array<{ name: string; status: 'pass' | 'fail'; detail: string }> = [
      { name: result.checkName, status: result.ok ? 'pass' : 'fail', detail: result.detail },
    ];
    if (permWarnings.length > 0) {
      checks.push({
        name: 'Feishu Permission Diagnostics',
        status: 'fail',
        detail: permWarnings.map((w) => w.message).join('; '),
      });
    }
    return { ok: result.ok, checks };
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
    if (parsed.kind === 'ignore') return { ok: true, ignored: parsed.reason };

    const adapter = this.byPluginId.get(installation.pluginId);
    const provider = platformOverride ?? adapter?.platform;
    if (!provider) {
      throw new NotFoundException(`No IM bridge adapter registered for "${installation.pluginId}"`);
    }

    const m = parsed.message;
    const ingested = await this.bridge.ingestMessage(installation.organizationId, installation.createdBy, {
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

    if (!ingested.duplicate && ingested.messageId && adapter?.addReaction) {
      const willTriggerBot = Boolean(installation.botId && (m.chatType === 'dm' || m.mentionedBot));
      const reactionCfg = FeishuProtocol.resolveReactionConfig(FeishuProtocol.parseConfig(installation.configJson));
      if (willTriggerBot && reactionCfg.enabled && reactionCfg.workingEmoji) {
        const triggerMessageId = ingested.messageId;
        const work = adapter
          .addReaction(installation, {
            messageId: m.externalMessageId,
            emojiType: reactionCfg.workingEmoji,
          })
          .then(({ reactionId }) => {
            if (reactionId) {
              this.reactions.setWorkingReaction(triggerMessageId, {
                installationId: installation.id,
                externalMessageId: m.externalMessageId,
                reactionId,
              });
            }
          })
          .catch(() => undefined);
        this.reactions.trackPendingAdd(triggerMessageId, work);
      }
    }

    return ingested;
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

  private async loadOutboundAttachments(rawAttachments: unknown): Promise<OutboundAttachmentPayload[]> {
    if (!this.storage || !Array.isArray(rawAttachments) || rawAttachments.length === 0) return [];
    const results: OutboundAttachmentPayload[] = [];
    for (const item of rawAttachments.slice(0, MAX_FEISHU_MEDIA_COUNT)) {
      if (!item || typeof item !== 'object') continue;
      const att = item as StoredMessageAttachment;
      const url = typeof att.url === 'string' ? att.url.trim() : '';
      const match = /\/api\/uploads\/([^/?#]+)$/.exec(url);
      if (!match?.[1]) continue;
      let storedName: string;
      try { storedName = path.basename(decodeURIComponent(match[1])); } catch { continue; }
      const meta = await this.prisma.upload?.findUnique?.({
        where: { storedName },
        select: { objectKey: true, mimeType: true, originalName: true, size: true },
      });
      const readRes = await this.storage.get(storedName, undefined, meta?.objectKey).catch(() => null);
      if (!readRes?.stream) continue;
      const chunks: Buffer[] = [];
      let total = 0;
      let oversized = false;
      for await (const chunk of readRes.stream) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.length;
        if (total > MAX_FEISHU_OUTBOUND_FILE_BYTES) {
          oversized = true;
          readRes.stream.destroy();
          break;
        }
        chunks.push(buf);
      }
      if (oversized || total === 0) continue;
      results.push({
        name: (typeof att.name === 'string' && att.name.trim()) || meta?.originalName || storedName,
        mimeType: (typeof att.mimeType === 'string' && att.mimeType.trim()) || meta?.mimeType || 'application/octet-stream',
        size: total,
        buffer: Buffer.concat(chunks),
      });
    }
    return results;
  }

  private async settleWorkingReaction(
    adapter: ImBridgeAdapter,
    installation: ImBridgeInstallationContext,
    triggerMessageId: string,
    replyToId: string,
    terminalStatus: ReturnType<typeof FeishuProtocol.resolveTerminalAgentStatus>,
    replySucceeded: boolean,
  ): Promise<void> {
    await this.reactions.awaitPendingAdd(triggerMessageId);
    const tracked = this.reactions.consumeWorkingReaction(triggerMessageId);
    if (tracked && adapter.removeReaction) {
      await adapter.removeReaction(installation, {
        messageId: tracked.externalMessageId,
        reactionId: tracked.reactionId,
      }).catch(() => false);
    }
    const reactionCfg = FeishuProtocol.resolveReactionConfig(FeishuProtocol.parseConfig(installation.configJson));
    if (!reactionCfg.enabled || !adapter.addReaction) return;
    if (terminalStatus === 'completed' && replySucceeded && reactionCfg.doneEmoji) {
      await adapter.addReaction(installation, { messageId: replyToId, emojiType: reactionCfg.doneEmoji }).catch(() => undefined);
    } else if (terminalStatus && terminalStatus !== 'completed' && reactionCfg.failedEmoji) {
      await adapter.addReaction(installation, { messageId: replyToId, emojiType: reactionCfg.failedEmoji }).catch(() => undefined);
    }
  }

  async maybeDispatchOutbound(channelId: string, payload: Record<string, unknown>): Promise<boolean> {
    const terminalStatus = FeishuProtocol.resolveTerminalAgentStatus(payload);
    if (!terminalStatus) return false;
    const messageId = typeof payload.id === 'string' ? payload.id : '';
    const content = typeof payload.content === 'string' ? payload.content.trim() : '';
    if (!messageId) return false;

    const agentMsg = await this.prisma.message.findUnique({
      where: { id: messageId },
      select: { agentRequestId: true, card: true, attachments: true },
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

    const resolved = await this.resolveOutboundTarget(channelId, payload, triggerMsg?.adapterMeta);
    if (!resolved) return false;
    const { adapter, installation, replyChatId } = resolved;

    const rawAttachments = Array.isArray(agentMsg?.attachments)
      ? agentMsg.attachments
      : Array.isArray(payload.attachments)
        ? payload.attachments
        : [];
    const hasDeliverableContent = Boolean(content || rawAttachments.length > 0);
    if (!hasDeliverableContent) {
      await this.settleWorkingReaction(adapter, installation, triggerMessageId, replyToId, terminalStatus, false);
      return false;
    }

    const alreadySent = await this.prisma.workshopDeliveryLog.findFirst({
      where: { installationId: installation.id, direction: 'outbound', deliveryId: messageId, ok: true },
      select: { id: true },
    });
    if (alreadySent) return false;

    const attachments = await this.loadOutboundAttachments(rawAttachments);
    const started = Date.now();
    try {
      const { httpStatus } = await adapter.sendReply(installation, {
        chatId: replyChatId,
        replyToMessageId: replyToId,
        content,
        ...(attachments.length > 0 ? { attachments } : {}),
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
          requestPreview: (content || `[${attachments.length} attachment(s)]`).slice(0, 500),
        },
      });
      await this.settleWorkingReaction(adapter, installation, triggerMessageId, replyToId, terminalStatus, true);
      return true;
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      this.logger.warn(`Failed to send ${adapter.platform} reply for channel=${channelId}: ${errMsg}`);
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
      await this.settleWorkingReaction(adapter, installation, triggerMessageId, replyToId, terminalStatus, false);
      return false;
    }
  }

  private async resolveOutboundTarget(
    channelId: string,
    payload: Record<string, unknown>,
    adapterMeta: unknown,
  ): Promise<{
    adapter: ImBridgeAdapter;
    installation: ImBridgeInstallationContext & { enabled: boolean };
    replyChatId: string;
  } | null> {
    const triggerBridgeMeta = (
      adapterMeta as { bridge?: { installationId?: unknown; externalChatId?: unknown } } | null | undefined
    )?.bridge;
    const triggerInstallationId =
      typeof triggerBridgeMeta?.installationId === 'string' && triggerBridgeMeta.installationId.trim()
        ? triggerBridgeMeta.installationId.trim()
        : null;
    const triggerExternalChatId =
      typeof triggerBridgeMeta?.externalChatId === 'string' && triggerBridgeMeta.externalChatId.trim()
        ? triggerBridgeMeta.externalChatId.trim()
        : null;

    if (triggerInstallationId) {
      const found = await this.prisma.workshopInstallation.findUnique({ where: { id: triggerInstallationId } });
      if (!found || !found.enabled) return null;
      const adapter = this.byPluginId.get(found.pluginId);
      if (!adapter) return null;
      if (found.botId && typeof payload.senderId === 'string' && payload.senderId !== found.botId) return null;
      let replyChatId = triggerExternalChatId;
      if (!replyChatId) {
        const binding = await this.prisma.externalChannelBinding.findFirst({
          where: { installationId: found.id, bubChannelId: channelId },
        });
        replyChatId = binding?.externalChatId ?? null;
      }
      return replyChatId ? { adapter, installation: found, replyChatId } : null;
    }

    const binding = await this.prisma.externalChannelBinding.findFirst({ where: { bubChannelId: channelId } });
    if (!binding) return null;
    const adapter = this.byPlatform.get(binding.platform);
    if (!adapter) return null;
    if (binding.botId && typeof payload.senderId === 'string' && payload.senderId !== binding.botId) return null;
    const found = await this.prisma.workshopInstallation.findUnique({ where: { id: binding.installationId } });
    if (!found || !found.enabled || found.pluginId !== adapter.pluginId) return null;
    const replyChatId = triggerExternalChatId ?? binding.externalChatId;
    return replyChatId ? { adapter, installation: found, replyChatId } : null;
  }
}
