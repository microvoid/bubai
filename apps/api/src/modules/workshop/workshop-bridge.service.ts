import { randomUUID } from 'node:crypto';
import type { ChannelRecord, ChatPrismaClient, MessageRecord } from '@bubai/db';
import { ForbiddenException, Inject, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { WorkspaceAccessPolicy } from '../../auth/workspace-access.policy.js';
import { PRISMA_CLIENT } from '../../common/constants/injection-tokens.js';
import { EventNames } from '../../common/events/event-names.js';
import { MessageCreatedEvent, type ChannelRow } from '../../common/events/domain-events.js';
import { AppConfigService } from '../../config/app-config.service.js';
import { BroadcastService } from '../../realtime/broadcast.service.js';
import { AgentDispatcherService } from '../agents/adapters/agent-dispatcher.service.js';
import { ChannelAccessPolicy } from '../channels/policies/channel-access.policy.js';
import { MessageMapper } from '../messages/mappers/message.mapper.js';
import { UploadsService } from '../uploads/services/uploads.service.js';
import {
  BridgeBotAvailabilityPolicy,
  type BridgeInboundBotUnavailable,
} from './bridge-bot-availability.policy.js';
import { BridgeChatPolicy } from './bridge-chat-policy.policy.js';
import type { InboundAttachmentPayload, InboundContextMessage } from './im-bridge-adapter.interface.js';
import { WorkshopBridgeThreadService } from './workshop-bridge-thread.service.js';
import { WorkshopInboundDedupPolicy } from './workshop-inbound-dedup.policy.js';
import { isUniqueConstraintError } from './workshop-prisma.policy.js';
import type { BridgeInboundMessageDto } from './workshop.dto.js';

export interface BridgeInboundInput extends BridgeInboundMessageDto {
  attachments?: InboundAttachmentPayload[];
  contextMessages?: InboundContextMessage[];
}

export type BridgeIngestResult = {
  ok: true;
  duplicate: boolean;
  ignored?: string;
  channelId: string | null;
  messageId: string | null;
  botUnavailable?: BridgeInboundBotUnavailable;
};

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
    @Optional() private readonly agentDispatcher?: AgentDispatcherService,
  ) {}

  private matchesInstallationOrg(installationOrgId: string | null, callerOrgId: string | null): boolean {
    if (this.config?.authRequired) return Boolean(callerOrgId) && installationOrgId === callerOrgId;
    if (!callerOrgId) return true;
    return installationOrgId === callerOrgId;
  }

  private async assertBridgeChannelAccessible(
    channel: ChannelRow | null, installationOrgId: string | null, actorUserId: string | null,
  ): Promise<ChannelRow> {
    if (!channel || channel.archived === true) {
      throw new ForbiddenException({ code: 'CHANNEL_FORBIDDEN', message: 'Not authorized to access target channel' });
    }
    const sameOrg = this.config?.authRequired
      ? Boolean(installationOrgId) && channel.organizationId === installationOrgId
      : (channel.organizationId ?? null) === (installationOrgId ?? null);
    if (!sameOrg) throw new ForbiddenException({ code: 'CHANNEL_FORBIDDEN', message: 'Not authorized to access target channel' });
    if (channel.kind !== 'bridge' && this.channelAccess && (actorUserId !== null || this.config?.authRequired)) {
      if (!(await this.channelAccess.canReadChannel(channel, actorUserId))) {
        throw new ForbiddenException({ code: 'CHANNEL_FORBIDDEN', message: 'Not authorized to access target channel' });
      }
    }
    return channel;
  }

  async createIsolatedBridgeChannel(params: {
    provider: string; installationId: string; externalChatId: string;
    externalChatName?: string | null; organizationId: string | null; createdByUserId: string | null;
  }): Promise<ChannelRecord> {
    const label = params.externalChatName?.trim() || params.externalChatId;
    const topic = `Bridged from ${params.provider} (${label})`.slice(0, 280);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const name = BridgeChatPolicy.buildIsolatedBridgeChannelName(
        params.provider, params.installationId, params.externalChatId,
        attempt === 0 ? undefined : randomUUID().slice(0, 6),
      );
      try {
        return (await this.prisma.channel.create({
          data: {
            name, topic, organizationId: params.organizationId,
            createdByUserId: params.createdByUserId, visibility: 'private', kind: 'bridge',
          },
        })) as unknown as ChannelRecord;
      } catch (err) {
        if (!isUniqueConstraintError(err) || attempt === 2) throw err;
      }
    }
    throw new Error('Failed to allocate isolated bridge channel');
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
    const inst = await this.prisma.workshopInstallation.findUnique({ where: { id: installationId } });
    if (!inst || !this.matchesInstallationOrg(inst.organizationId ?? null, organizationId)) {
      throw new NotFoundException(`Installation "${installationId}" not found`);
    }
    const bindings = await this.prisma.externalChannelBinding.findMany({ where: { installationId }, orderBy: { createdAt: 'desc' } });
    return { bindings };
  }

  async ingestMessage(organizationId: string | null, actorUserId: string | null, dto: BridgeInboundInput): Promise<BridgeIngestResult> {
    const installation = await this.prisma.workshopInstallation.findUnique({ where: { id: dto.installationId } });
    if (!installation || !this.matchesInstallationOrg(installation.organizationId ?? null, organizationId)) {
      throw new NotFoundException(`Installation "${dto.installationId}" not found`);
    }
    const configObj = BridgeChatPolicy.parseJsonObject(installation.configJson);
    const targetChannelId = typeof configObj.targetChannelId === 'string' ? configObj.targetChannelId.trim() : '';
    const effectiveActorId = actorUserId ?? installation.createdBy ?? null;
    if (this.config?.authRequired && effectiveActorId && this.workspaceAccess) {
      if (!(await this.workspaceAccess.hasWorkspaceAccess(effectiveActorId, installation.organizationId ?? null))) {
        throw new ForbiddenException({ code: 'WORKSPACE_FORBIDDEN', message: 'Not authorized to access this workspace' });
      }
    }
    const existingBinding = await this.prisma.externalChannelBinding.findUnique({
      where: { installationId_platform_externalChatId: { installationId: installation.id, platform: dto.provider, externalChatId: dto.externalChatId } },
    });
    let channelRecord: ChannelRecord | null = null;
    let usedTargetChannel = false;
    if (existingBinding) {
      channelRecord = (await this.assertBridgeChannelAccessible(await this.findChannelSafe(existingBinding.bubChannelId), installation.organizationId ?? null, effectiveActorId)) as unknown as ChannelRecord;
    } else if (targetChannelId && typeof this.prisma.channel?.findUnique === 'function') {
      channelRecord = (await this.assertBridgeChannelAccessible(await this.findChannelSafe(targetChannelId), installation.organizationId ?? null, effectiveActorId)) as unknown as ChannelRecord;
      usedTargetChannel = true;
    }

    const inflightKey = `${installation.id}:${dto.externalMessageId}`;
    const existingInflight = this.inflightInboundKeys.get(inflightKey);
    if (existingInflight) {
      const leader = await existingInflight;
      return this.resolveVerifiedDuplicateReceipt(leader.messageId, null, targetChannelId, installation.organizationId ?? null, effectiveActorId);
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
    if (existingBinding?.enabled === false) {
      return { ok: true, ignored: 'chat_disabled', duplicate: false, channelId: existingBinding.bubChannelId, messageId: null };
    }

    const duplicate = await WorkshopInboundDedupPolicy.findInboundDuplicate(
      this.prisma, installation.id, dto.externalMessageId,
    );
    if (duplicate) {
      return this.resolveVerifiedDuplicateReceipt(duplicate.turnId, channelRecord?.id ?? null, targetChannelId, installation.organizationId ?? null, effectiveActorId);
    }

    let binding = existingBinding;
    const observedChatType = BridgeChatPolicy.normalizeChatType(dto.chatType);
    if (!binding) {
      if (!channelRecord) {
        channelRecord = await this.createIsolatedBridgeChannel({
          provider: dto.provider, installationId: installation.id, externalChatId: dto.externalChatId,
          externalChatName: dto.externalChatName, organizationId: installation.organizationId,
          createdByUserId: installation.createdBy ?? actorUserId,
        });
      }
      try {
        binding = await this.prisma.externalChannelBinding.create({
          data: {
            organizationId: installation.organizationId, installationId: installation.id,
            platform: dto.provider, externalChatId: dto.externalChatId,
            externalChatName: dto.externalChatName?.trim() || null, chatType: observedChatType,
            bubChannelId: channelRecord.id, botId: dto.targetBotId && dto.targetBotId !== installation.botId ? dto.targetBotId : null,
            syncMode: usedTargetChannel ? 'target_channel' : 'isolated_bridge',
            enabled: BridgeChatPolicy.resolveDefaultEnabled(observedChatType, configObj), policyJson: '{}',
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

    if (binding.enabled === false) {
      return { ok: true, ignored: 'chat_disabled', duplicate: false, channelId: binding.bubChannelId, messageId: null };
    }

    const policy = BridgeChatPolicy.resolveEffectivePolicy(configObj, binding.policyJson);
    const targetBotId = binding.botId ?? dto.targetBotId ?? installation.botId ?? null;
    const shouldTrigger = BridgeChatPolicy.shouldTriggerBot({
      chatType: dto.chatType, mentionedBot: dto.mentionedBot, triggerMode: policy.triggerMode,
      externalThreadId: dto.externalThreadId, externalRootId: dto.externalRootId, externalParentId: dto.externalParentId,
    });
    const botUnavailable = shouldTrigger
      ? await BridgeBotAvailabilityPolicy.resolveInboundUnavailable({
          agentDispatcher: this.agentDispatcher,
          organizationId: installation.organizationId ?? null,
          targetBotId,
          resolvedPolicy: policy,
        })
      : null;
    const blockAgentDispatch = BridgeBotAvailabilityPolicy.shouldBlockAgentDispatch(botUnavailable);

    if (targetBotId && !blockAgentDispatch) {
      const existingMember = await this.prisma.channelMember.findFirst({
        where: { channelId: binding.bubChannelId, agentId: targetBotId }, select: { id: true },
      });
      if (!existingMember) {
        await this.prisma.channelMember.create({ data: { channelId: binding.bubChannelId, agentId: targetBotId, autoReply: false, triggerMode: null } });
        this.channelAccess?.invalidateBotChannelMember?.(binding.bubChannelId, targetBotId);
        this.broadcast?.invalidateChannelMembers?.(binding.bubChannelId);
      }
    }

    const effectiveSyncMode =
      binding.syncMode === 'target_channel' || (Boolean(targetChannelId) && binding.bubChannelId === targetChannelId)
        ? 'target_channel' : binding.syncMode;

    const threadKey = this.threadService.resolveBridgeThreadKey({
      provider: dto.provider, externalChatId: dto.externalChatId,
      externalThreadId: dto.externalThreadId, externalRootId: dto.externalRootId,
      chatType: dto.chatType, syncMode: effectiveSyncMode, threadIsolation: policy.threadIsolation,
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
        const claimedInbound = await WorkshopInboundDedupPolicy.claimInboundInTransaction(tx, {
          organizationId: installation.organizationId,
          installationId: installation.id,
          eventType: `bridge.${dto.provider}.message`,
          deliveryId: dto.externalMessageId,
          requestPreview: (dto.content || '').slice(0, 500),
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
                ...(policy.systemPromptAppend ? { systemPromptAppend: policy.systemPromptAppend } : {}),
              },
            },
          },
        });

        await WorkshopInboundDedupPolicy.finalizeInboundInTransaction(tx, claimedInbound, {
          organizationId: installation.organizationId,
          installationId: installation.id,
          eventType: `bridge.${dto.provider}.message`,
          deliveryId: dto.externalMessageId,
          turnId: created.id,
          requestPreview: triggerBody.slice(0, 500),
        });
        if (botUnavailable) {
          await BridgeBotAvailabilityPolicy.recordInboundUnavailableLog(tx, {
            organizationId: installation.organizationId, installationId: installation.id,
            provider: dto.provider, deliveryId: dto.externalMessageId, turnId: created.id,
            requestPreview: triggerBody, unavailable: botUnavailable,
          });
        }

        if (typeof tx.externalChannelBinding?.update === 'function' && binding.id) {
          const nextName = dto.externalChatName?.trim();
          const nextChatType = BridgeChatPolicy.mergeObservedChatType(binding.chatType, dto.chatType);
          await tx.externalChannelBinding.update({
            where: { id: binding.id },
            data: {
              lastActivityAt: new Date(),
              updatedAt: new Date(),
              ...(nextName && nextName !== binding.externalChatName ? { externalChatName: nextName } : {}),
              ...(nextChatType !== binding.chatType ? { chatType: nextChatType } : {}),
            },
          });
        }

        if (this.events && this.messageMapper && channelRecord) {
          const messageRow = created as unknown as MessageRecord;
          const formatted = this.messageMapper.formatMessageRow(messageRow);
          const dispatchAgents = shouldTrigger && !blockAgentDispatch;
          pendingEvents.push(
            new MessageCreatedEvent(channelRecord, messageRow, formatted, {
              dispatchAgents,
              notifyMobile: channelRecord.kind !== 'bridge',
              broadcast: true,
              ...(dispatchAgents && targetBotId ? { mentions: [{ id: targetBotId, role: 'agent' }] } : {}),
            }),
          );
        }
        return created;
      });
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        const racedDup = await WorkshopInboundDedupPolicy.findInboundDuplicate(
          this.prisma, installation.id, dto.externalMessageId,
        );
        return this.resolveVerifiedDuplicateReceipt(
          racedDup?.turnId ?? null, null, targetChannelId,
          installation.organizationId ?? null, effectiveActorId,
        );
      }
      throw err;
    }

    if (this.events) {
      for (const evt of pendingEvents) await this.events.emitAsync(EventNames.MessageCreated, evt);
    }
    return {
      ok: true,
      duplicate: false,
      channelId: binding.bubChannelId,
      messageId: message.id,
      ...(botUnavailable ? { botUnavailable } : {}),
    };
  }
}
