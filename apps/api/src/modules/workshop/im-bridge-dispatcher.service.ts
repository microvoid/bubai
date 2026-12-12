import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { ChatPrismaClient } from '@bubai/db';
import { Inject, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { PRISMA_CLIENT, UPLOAD_STORAGE } from '../../common/constants/injection-tokens.js';
import {
  MessageCreatedEvent,
  MessageUpdatedEvent,
  TurnReactionChangedEvent,
  type TurnReactionChangedPayload,
} from '../../common/events/domain-events.js';
import { EventNames } from '../../common/events/event-names.js';
import type { UploadStorage } from '../../storage/upload-storage.interface.js';
import { FeishuBridgeAdapter } from './feishu-bridge.adapter.js';
import { MAX_FEISHU_MEDIA_COUNT, MAX_FEISHU_OUTBOUND_FILE_BYTES } from './feishu-media.service.js';
import { FeishuProtocol } from './feishu-protocol.policy.js';
import {
  FeishuReactionsService,
  type ResolvedBridgeReactionTarget,
} from './feishu-reactions.service.js';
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

interface ResolvedBridgeTarget extends ResolvedBridgeReactionTarget {
  externalChatId: string | null;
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
    } else if (adapter.getPermissionWarnings) {
      checks.push({
        name: 'Feishu Permission Diagnostics',
        status: 'pass',
        detail: 'No runtime permission denials observed (reactions/history scopes are checked passively during message events)',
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

  @OnEvent(EventNames.TurnReactionChanged)
  async onTurnReactionChanged(event: TurnReactionChangedEvent): Promise<void> {
    const channelId = typeof event.channel === 'string' ? event.channel : event.channel.id;
    await this.handleTurnReactionChanged(channelId, event.payload);
  }

  handleTurnReactionChanged(
    channelId: string,
    payload: TurnReactionChangedPayload,
  ): Promise<boolean> {
    return this.reactions.enqueueTransition(payload, () =>
      this.resolveBridgeTargetForTriggerMessage(channelId, payload.messageId, payload.botId),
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

  private async loadOutboundAttachments(rawAttachments: unknown): Promise<OutboundAttachmentPayload[]> {
    if (!this.storage || !Array.isArray(rawAttachments) || rawAttachments.length === 0) return [];
    const results: OutboundAttachmentPayload[] = [];
    for (const item of rawAttachments.slice(0, MAX_FEISHU_MEDIA_COUNT)) {
      if (!item || typeof item !== 'object') continue;
      const att = item as StoredMessageAttachment;
      const url = typeof att.url === 'string' ? att.url.trim() : '';
      const match = /\/api\/uploads\/([^?#]+)$/.exec(url);
      if (!match?.[1]) continue;
      let decodedPath: string;
      try {
        decodedPath = decodeURIComponent(match[1]);
      } catch {
        continue;
      }
      if (
        decodedPath.includes('\0') ||
        decodedPath.includes('\\') ||
        decodedPath.split('/').some((seg) => seg === '..' || seg === '.')
      ) {
        continue;
      }
      const storedName = path.basename(decodedPath);
      if (!storedName || storedName === '.' || storedName === '..') continue;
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

  private async recordOutboundLog(params: {
    installation: ImBridgeInstallationContext;
    platform: ImBridgePlatform;
    messageId: string;
    httpStatus: number;
    latencyMs: number;
    ok: boolean;
    requestPreview?: string;
    error?: string;
  }): Promise<void> {
    await this.prisma.workshopDeliveryLog.create({
      data: {
        organizationId: params.installation.organizationId,
        installationId: params.installation.id,
        direction: 'outbound',
        eventType: `bridge.${params.platform}.reply`,
        deliveryId: params.messageId,
        turnId: params.messageId,
        httpStatus: params.httpStatus,
        latencyMs: params.latencyMs,
        attempt: 1,
        ok: params.ok,
        ...(params.requestPreview ? { requestPreview: params.requestPreview.slice(0, 500) } : {}),
        ...(params.error ? { error: params.error.slice(0, 500) } : {}),
      },
    });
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

    const senderId = typeof payload.senderId === 'string' && payload.senderId.trim() ? payload.senderId.trim() : undefined;
    const target = await this.resolveBridgeTargetForTriggerMessage(channelId, triggerMessageId, senderId);
    if (!target || !target.externalChatId) return false;
    const { adapter, installation, externalMessageId: replyToId, externalChatId: replyChatId } = target;
    const reactionBotId = senderId ?? installation.botId ?? '';
    const settleReaction = (status: 'completed' | 'failed' | 'interrupted' | 'timeout' | 'dispatch_failed') =>
      reactionBotId
        ? this.handleTurnReactionChanged(channelId, {
            messageId: triggerMessageId,
            botId: reactionBotId,
            phase: 'settled',
            status,
            useAsyncPush: false,
          })
        : Promise.resolve(false);

    const rawAttachments = Array.isArray(agentMsg?.attachments)
      ? agentMsg.attachments
      : Array.isArray(payload.attachments)
        ? payload.attachments
        : [];
    if (!content && rawAttachments.length === 0) {
      await settleReaction(terminalStatus === 'completed' ? 'failed' : terminalStatus);
      return false;
    }

    const alreadySent = await this.prisma.workshopDeliveryLog.findFirst({
      where: { installationId: installation.id, direction: 'outbound', deliveryId: messageId, ok: true },
      select: { id: true },
    });
    if (alreadySent) return false;

    const attachments = await this.loadOutboundAttachments(rawAttachments);
    if (!content && attachments.length === 0) {
      const error = `Attachment-only reply could not load any of ${rawAttachments.length} attachment(s)`;
      this.logger.warn(`Failed to load ${adapter.platform} outbound attachments for message=${messageId}: ${error}`);
      await this.recordOutboundLog({
        installation, platform: adapter.platform, messageId, httpStatus: 0, latencyMs: 0, ok: false, error,
      });
      await settleReaction('failed');
      return false;
    }

    const started = Date.now();
    try {
      const { httpStatus } = await adapter.sendReply(installation, {
        chatId: replyChatId,
        replyToMessageId: replyToId,
        content,
        ...(attachments.length > 0 ? { attachments } : {}),
      });
      await this.recordOutboundLog({
        installation,
        platform: adapter.platform,
        messageId,
        httpStatus,
        latencyMs: Date.now() - started,
        ok: true,
        requestPreview: content || `[${attachments.length} attachment(s)]`,
      });
      if (terminalStatus === 'completed') await settleReaction('completed');
      return true;
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      this.logger.warn(`Failed to send ${adapter.platform} reply for channel=${channelId}: ${errMsg}`);
      await this.recordOutboundLog({
        installation, platform: adapter.platform, messageId, httpStatus: 0, latencyMs: Date.now() - started, ok: false, error: errMsg,
      });
      await settleReaction('failed');
      return false;
    }
  }

  private async resolveBridgeTargetForTriggerMessage(
    channelId: string,
    triggerMessageId: string,
    botId?: string,
  ): Promise<ResolvedBridgeTarget | null> {
    const triggerMsg = await this.prisma.message.findUnique({
      where: { id: triggerMessageId },
      select: { adapterMeta: true },
    });
    const externalMessageId = FeishuProtocol.extractExternalMessageId(triggerMsg?.adapterMeta);
    if (!externalMessageId) return null;

    const triggerBridgeMeta = (
      triggerMsg?.adapterMeta as { bridge?: { installationId?: unknown; externalChatId?: unknown } } | null | undefined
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
      if (found.botId && botId !== undefined && botId !== found.botId) return null;
      let externalChatId = triggerExternalChatId;
      if (!externalChatId && this.prisma.externalChannelBinding?.findFirst) {
        const binding = await this.prisma.externalChannelBinding.findFirst({
          where: { installationId: found.id, bubChannelId: channelId },
        });
        externalChatId = binding?.externalChatId ?? null;
      }
      return { adapter, installation: found, externalMessageId, externalChatId };
    }

    const binding = await this.prisma.externalChannelBinding?.findFirst?.({ where: { bubChannelId: channelId } });
    if (!binding) return null;
    const adapter = this.byPlatform.get(binding.platform);
    if (!adapter) return null;
    if (binding.botId && botId !== undefined && botId !== binding.botId) return null;
    const found = await this.prisma.workshopInstallation.findUnique({ where: { id: binding.installationId } });
    if (!found || !found.enabled || found.pluginId !== adapter.pluginId) return null;
    if (found.botId && botId !== undefined && botId !== found.botId) return null;
    const externalChatId = triggerExternalChatId ?? binding.externalChatId;
    return { adapter, installation: found, externalMessageId, externalChatId };
  }
}
