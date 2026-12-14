import type { ChannelRecord, ChatPrismaClient, MessageRecord } from '@bubai/db';
import { ForbiddenException, Inject, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { WorkspaceAccessPolicy } from '../../auth/workspace-access.policy.js';
import { PRISMA_CLIENT } from '../../common/constants/injection-tokens.js';
import { EventNames } from '../../common/events/event-names.js';
import { MessageCreatedEvent, type ChannelRow } from '../../common/events/domain-events.js';
import { AppConfigService } from '../../config/app-config.service.js';
import { BroadcastService } from '../../realtime/broadcast.service.js';
import { ChannelAccessPolicy } from '../channels/policies/channel-access.policy.js';
import { MessageMapper } from '../messages/mappers/message.mapper.js';
import { UploadsService } from '../uploads/services/uploads.service.js';
import { FeishuProtocol } from './feishu-protocol.policy.js';
import type { InboundAttachmentPayload, InboundContextMessage } from './im-bridge-adapter.interface.js';
import { WorkshopBridgeThreadService } from './workshop-bridge-thread.service.js';
import { isUniqueConstraintError } from './workshop-prisma.policy.js';
import type { BridgeInboundMessageDto } from './workshop.dto.js';

export interface BridgeInboundInput extends BridgeInboundMessageDto {
  attachments?: InboundAttachmentPayload[];
  contextMessages?: InboundContextMessage[];
}

type BridgeIngestResult = { ok: true; duplicate: boolean; channelId: string | null; messageId: string | null };

@Injectable()
export class WorkshopBridgeService {
  private readonly inflightInboundKeys = new Map<string, Promise<BridgeIngestResult>>();
  private readonly threadAnchorLocks = new Map<string, Promise<string>>();

  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    @Optional() private readonly events?: EventEmitter2,
    @Optional() private readonly messageMapper?: MessageMapper,
    @Optional() private readonly uploadsService?: UploadsService,
    @Optional()
    private readonly threadService: WorkshopBridgeThreadService = new WorkshopBridgeThreadService(),
    @Optional() private readonly config?: AppConfigService,
    @Optional() private readonly channelAccess?: ChannelAccessPolicy,
    @Optional() private readonly workspaceAccess?: WorkspaceAccessPolicy,
    @Optional() private readonly broadcast?: BroadcastService,
  ) {}

  private matchesInstallationOrg(
    installationOrgId: string | null,
    callerOrgId: string | null,
  ): boolean {
    if (this.config?.authRequired) {
      return Boolean(callerOrgId) && installationOrgId === callerOrgId;
    }
    if (!callerOrgId) return true;
    return installationOrgId === callerOrgId;
  }

  private async assertBridgeChannelAccessible(
    channel: ChannelRow | null,
    installationOrgId: string | null,
    actorUserId: string | null,
  ): Promise<ChannelRow> {
    if (!channel || channel.archived === true) {
      throw new ForbiddenException({ code: 'CHANNEL_FORBIDDEN', message: 'Not authorized to access target channel' });
    }
    const sameOrg = this.config?.authRequired
      ? Boolean(installationOrgId) && channel.organizationId === installationOrgId
      : (channel.organizationId ?? null) === (installationOrgId ?? null);
    if (!sameOrg) {
      throw new ForbiddenException({ code: 'CHANNEL_FORBIDDEN', message: 'Not authorized to access target channel' });
    }
    if (this.channelAccess && (actorUserId !== null || this.config?.authRequired)) {
      const canRead = await this.channelAccess.canReadChannel(channel, actorUserId);
      if (!canRead) {
        throw new ForbiddenException({ code: 'CHANNEL_FORBIDDEN', message: 'Not authorized to access target channel' });
      }
    }
    return channel;
  }

  private async findChannelSafe(channelId: string): Promise<ChannelRow | null> {
    if (!channelId || typeof this.prisma.channel?.findUnique !== 'function') return null;
    try { return (await this.prisma.channel.findUnique({ where: { id: channelId } })) as ChannelRow | null; } catch { return null; }
  }

  private async resolveVerifiedDuplicateReceipt(
    duplicateTurnId: string | null,
    existingBindingChannelId: string | null,
    targetChannelId: string,
    installationOrgId: string | null,
    effectiveActorId: string | null,
  ): Promise<BridgeIngestResult> {
    let verifiedChannelId: string | null = existingBindingChannelId;
    if (duplicateTurnId) {
      let histMsg: { channelId?: string; deletedAt?: Date | null; channel?: ChannelRow | null } | null = null;
      if (typeof this.prisma.message?.findUnique === 'function') {
        try {
          histMsg = (await this.prisma.message.findUnique({
            where: { id: duplicateTurnId },
            include: { channel: true },
          })) as { channelId?: string; deletedAt?: Date | null; channel?: ChannelRow | null } | null;
        } catch { histMsg = null; }
      }
      const histChannel =
        histMsg && !histMsg.deletedAt
          ? (histMsg.channel ?? (histMsg.channelId ? await this.findChannelSafe(histMsg.channelId) : null))
          : null;
      const verifiedHist = await this.assertBridgeChannelAccessible(histChannel, installationOrgId, effectiveActorId);
      verifiedChannelId = verifiedHist.id;
    } else if (!existingBindingChannelId && targetChannelId) {
      const targetChannel = await this.findChannelSafe(targetChannelId);
      const verifiedTarget = await this.assertBridgeChannelAccessible(targetChannel, installationOrgId, effectiveActorId);
      verifiedChannelId = verifiedTarget.id;
    }
    return { ok: true, duplicate: true, channelId: verifiedChannelId, messageId: duplicateTurnId };
  }

  async listBindings(organizationId: string | null, installationId: string) {
    const inst = await this.prisma.workshopInstallation.findUnique({
      where: { id: installationId },
    });
    if (!inst || !this.matchesInstallationOrg(inst.organizationId ?? null, organizationId)) {
      throw new NotFoundException(`Installation "${installationId}" not found`);
    }
    const bindings = await this.prisma.externalChannelBinding.findMany({
      where: { installationId },
      orderBy: { createdAt: 'desc' },
    });
    return { bindings };
  }

  async ingestMessage(
    organizationId: string | null,
    actorUserId: string | null,
    dto: BridgeInboundInput,
  ): Promise<BridgeIngestResult> {
    const installation = await this.prisma.workshopInstallation.findUnique({ where: { id: dto.installationId } });
    if (!installation || !this.matchesInstallationOrg(installation.organizationId ?? null, organizationId)) {
      throw new NotFoundException(`Installation "${dto.installationId}" not found`);
    }
    let configObj: Record<string, unknown> = {};
    try { configObj = JSON.parse(installation.configJson || '{}') as Record<string, unknown>; } catch { /* ignore */ }
    const targetChannelId = typeof configObj.targetChannelId === 'string' ? configObj.targetChannelId.trim() : '';
    const effectiveActorId = actorUserId ?? installation.createdBy ?? null;
    if (this.config?.authRequired && effectiveActorId && this.workspaceAccess) {
      const hasWorkspaceAccess = await this.workspaceAccess.hasWorkspaceAccess(
        effectiveActorId,
        installation.organizationId ?? null,
      );
      if (!hasWorkspaceAccess) {
        throw new ForbiddenException({ code: 'WORKSPACE_FORBIDDEN', message: 'Not authorized to access this workspace' });
      }
    }
    const existingBinding = await this.prisma.externalChannelBinding.findUnique({
      where: { installationId_platform_externalChatId: { installationId: installation.id, platform: dto.provider, externalChatId: dto.externalChatId } },
    });
    let channelRecord: ChannelRecord | null = null;
    let usedTargetChannel = false;
    if (existingBinding) {
      const found = await this.findChannelSafe(existingBinding.bubChannelId);
      channelRecord = (await this.assertBridgeChannelAccessible(found, installation.organizationId ?? null, effectiveActorId)) as unknown as ChannelRecord;
    } else if (targetChannelId && typeof this.prisma.channel?.findUnique === 'function') {
      const existingChannel = await this.findChannelSafe(targetChannelId);
      channelRecord = (await this.assertBridgeChannelAccessible(existingChannel, installation.organizationId ?? null, effectiveActorId)) as unknown as ChannelRecord;
      usedTargetChannel = true;
    }

    const inflightKey = `${installation.id}:${dto.externalMessageId}`;
    const existingInflight = this.inflightInboundKeys.get(inflightKey);
    if (existingInflight) {
      const leader = await existingInflight;
      return this.resolveVerifiedDuplicateReceipt(
        leader.messageId,
        null,
        targetChannelId,
        installation.organizationId ?? null,
        effectiveActorId,
      );
    }

    const work = this.ingestMessageInner(installation, configObj, targetChannelId, actorUserId, effectiveActorId, existingBinding, channelRecord, usedTargetChannel, dto);
    this.inflightInboundKeys.set(inflightKey, work);
    try { return await work; } finally {
      if (this.inflightInboundKeys.get(inflightKey) === work) this.inflightInboundKeys.delete(inflightKey);
    }
  }

  private async ingestMessageInner(
    installation: NonNullable<Awaited<ReturnType<ChatPrismaClient['workshopInstallation']['findUnique']>>>,
    configObj: Record<string, unknown>,
    targetChannelId: string,
    actorUserId: string | null,
    effectiveActorId: string | null,
    existingBinding: Awaited<ReturnType<ChatPrismaClient['externalChannelBinding']['findUnique']>>,
    channelRecord: ChannelRecord | null,
    usedTargetChannel: boolean,
    dto: BridgeInboundInput,
  ): Promise<BridgeIngestResult> {
    const duplicate = await this.prisma.workshopDeliveryLog.findFirst({
      where: { installationId: installation.id, direction: 'inbound', deliveryId: dto.externalMessageId },
      select: { id: true, turnId: true },
    });
    if (duplicate) {
      return this.resolveVerifiedDuplicateReceipt(duplicate.turnId ?? null, channelRecord?.id ?? null, targetChannelId, installation.organizationId ?? null, effectiveActorId);
    }

    let binding = existingBinding;
    if (!binding) {
      if (!channelRecord) {
        const channelName = dto.externalChatName?.trim() || `${dto.provider}-${dto.externalChatId.slice(0, 12)}`;
        const channel = await this.prisma.channel.create({
          data: {
            name: channelName, topic: `Bridged from ${dto.provider} (${dto.externalChatId})`,
            organizationId: installation.organizationId, createdByUserId: actorUserId,
            visibility: dto.chatType === 'dm' ? 'private' : 'public', kind: 'channel',
          },
        });
        if (dto.chatType === 'dm' && actorUserId) {
          await this.prisma.channelMember.create({ data: { channelId: channel.id, userId: actorUserId } });
          this.broadcast?.invalidateChannel?.(channel.id);
        }
        channelRecord = channel as unknown as ChannelRecord;
      }
      try {
        binding = await this.prisma.externalChannelBinding.create({
          data: {
            organizationId: installation.organizationId, installationId: installation.id,
            platform: dto.provider, externalChatId: dto.externalChatId, bubChannelId: channelRecord.id,
            botId: dto.targetBotId ?? installation.botId ?? null,
            syncMode: usedTargetChannel ? 'target_channel' : 'shadow_channel',
          },
        });
      } catch (err) {
        if (!isUniqueConstraintError(err)) throw err;
        binding = await this.prisma.externalChannelBinding.findUnique({
          where: { installationId_platform_externalChatId: { installationId: installation.id, platform: dto.provider, externalChatId: dto.externalChatId } },
        });
        if (!binding) throw err;
        channelRecord = (await this.assertBridgeChannelAccessible(await this.findChannelSafe(binding.bubChannelId), installation.organizationId ?? null, effectiveActorId)) as unknown as ChannelRecord;
      }
    }

    const targetBotId = dto.targetBotId ?? binding.botId ?? installation.botId ?? null;
    if (targetBotId) {
      const existingMember = await this.prisma.channelMember.findFirst({
        where: { channelId: binding.bubChannelId, agentId: targetBotId },
        select: { id: true },
      });
      if (!existingMember) {
        await this.prisma.channelMember.create({
          data: {
            channelId: binding.bubChannelId,
            agentId: targetBotId,
            autoReply: false,
            triggerMode: null,
          },
        });
        this.channelAccess?.invalidateBotChannelMember?.(binding.bubChannelId, targetBotId);
        this.broadcast?.invalidateChannelMembers?.(binding.bubChannelId);
      }
    }

    const effectiveSyncMode =
      binding.syncMode === 'target_channel' ||
      (Boolean(targetChannelId) && binding.bubChannelId === targetChannelId)
        ? 'target_channel'
        : binding.syncMode;

    const threadKey = this.threadService.resolveBridgeThreadKey({
      provider: dto.provider,
      externalChatId: dto.externalChatId,
      externalThreadId: dto.externalThreadId,
      externalRootId: dto.externalRootId,
      chatType: dto.chatType,
      syncMode: effectiveSyncMode,
      threadIsolation: FeishuProtocol.resolveThreadIsolation(configObj),
    });

    const rawOwner = configObj.ownerExternalId ?? configObj.ownerOpenId;
    const ownerExternalId = typeof rawOwner === 'string' ? rawOwner.trim() : '';
    const resolvedSenderUserId = dto.senderExternalId
      ? ownerExternalId && dto.senderExternalId === ownerExternalId
        ? actorUserId
        : null
      : actorUserId;

    const privateChannelId =
      channelRecord && (channelRecord.kind === 'dm' || channelRecord.visibility === 'private')
        ? channelRecord.id
        : null;

    const pendingEvents: MessageCreatedEvent[] = [];
    let message: Awaited<ReturnType<ChatPrismaClient['message']['create']>>;
    try {
      message = await this.prisma.$transaction(async (tx) => {
        const claimedLog = await tx.workshopDeliveryLog.create({
          data: {
            organizationId: installation.organizationId,
            installationId: installation.id,
            direction: 'inbound',
            eventType: `bridge.${dto.provider}.message`,
            deliveryId: dto.externalMessageId,
            turnId: null,
            httpStatus: 200,
            latencyMs: 0,
            attempt: 1,
            ok: true,
            requestPreview: (dto.content || '').slice(0, 500),
          },
          select: { id: true },
        });

        const targetThreadId = threadKey
          ? await this.threadService.ensureBridgeThreadAnchor({
              prisma: tx, locks: this.threadAnchorLocks, channelId: binding.bubChannelId, channelRecord,
              events: this.events, pendingEvents, messageMapper: this.messageMapper, installationId: installation.id,
              provider: dto.provider, externalChatId: dto.externalChatId, externalChatName: dto.externalChatName,
              externalThreadId: dto.externalThreadId, externalRootId: dto.externalRootId,
              externalParentId: dto.externalParentId, threadKey,
            })
          : null;

        const contextAttachmentMessageIds = await this.threadService.backfillBridgeContextMessages({
          prisma: tx, uploadsService: this.uploadsService, events: this.events, pendingEvents,
          messageMapper: this.messageMapper, channelId: binding.bubChannelId, channelRecord,
          organizationId: installation.organizationId, privateChannelId, actorUserId, ownerExternalId,
          installationId: installation.id, provider: dto.provider, externalChatId: dto.externalChatId,
          externalParentId: dto.externalParentId, threadId: targetThreadId, contextMessages: dto.contextMessages,
        });

        const storedAttachments = await this.threadService.persistBridgeAttachments({
          uploadsService: this.uploadsService, attachments: dto.attachments, channelId: binding.bubChannelId,
          organizationId: installation.organizationId, privateChannelId,
          uploadedByUserId: resolvedSenderUserId ?? actorUserId,
        });

        const prefix = dto.senderName ? `[${dto.senderName}] ` : '';
        const triggerBody = dto.content || (storedAttachments.length > 0 ? '[附件]' : '');
        const created = await tx.message.create({
          data: {
            channelId: binding.bubChannelId,
            ...(targetThreadId ? { threadId: targetThreadId } : {}),
            senderUserId: resolvedSenderUserId,
            content: `${prefix}${triggerBody}`,
            ...(storedAttachments.length > 0 ? { attachments: storedAttachments as never } : {}),
            adapterMeta: {
              bridge: {
                provider: dto.provider, installationId: installation.id,
                externalChatId: dto.externalChatId, externalMessageId: dto.externalMessageId,
                ...(dto.externalThreadId ? { externalThreadId: dto.externalThreadId } : {}),
                ...(dto.externalRootId ? { externalRootId: dto.externalRootId } : {}),
                ...(dto.externalParentId ? { externalParentId: dto.externalParentId } : {}),
                senderExternalId: dto.senderExternalId ?? null, senderName: dto.senderName ?? null,
                ...(contextAttachmentMessageIds.length > 0 ? { contextAttachmentMessageIds } : {}),
              },
            },
          },
        });

        await tx.workshopDeliveryLog.update({
          where: { id: claimedLog.id },
          data: { turnId: created.id, requestPreview: triggerBody.slice(0, 500) },
        });

        if (this.events && this.messageMapper && channelRecord) {
          const messageRow = created as unknown as MessageRecord;
          const formatted = this.messageMapper.formatMessageRow(messageRow);
          const shouldMention = Boolean(
            targetBotId &&
              (dto.mentionedBot === true ||
                dto.chatType === 'dm' ||
                (dto.mentionedBot === undefined && dto.chatType === undefined)),
          );
          pendingEvents.push(
            new MessageCreatedEvent(channelRecord, messageRow, formatted, {
              dispatchAgents: true, notifyMobile: true, broadcast: true,
              ...(shouldMention && targetBotId ? { mentions: [{ id: targetBotId, role: 'agent' }] } : {}),
            }),
          );
        }
        return created;
      });
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        const racedDup = await this.prisma.workshopDeliveryLog.findFirst({
          where: { installationId: installation.id, direction: 'inbound', deliveryId: dto.externalMessageId },
          select: { id: true, turnId: true },
        });
        return this.resolveVerifiedDuplicateReceipt(
          racedDup?.turnId ?? null, null, targetChannelId,
          installation.organizationId ?? null, effectiveActorId,
        );
      }
      throw err;
    }

    if (this.events) {
      for (const evt of pendingEvents) {
        await this.events.emitAsync(EventNames.MessageCreated, evt);
      }
    }

    return {
      ok: true,
      duplicate: false,
      channelId: binding.bubChannelId,
      messageId: message.id,
    };
  }
}
