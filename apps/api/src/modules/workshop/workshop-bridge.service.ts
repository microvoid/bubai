import type { ChannelRecord, ChatPrismaClient, MessageRecord } from '@bubai/db';
import { Inject, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { PRISMA_CLIENT } from '../../common/constants/injection-tokens.js';
import { EventNames } from '../../common/events/event-names.js';
import { MessageCreatedEvent } from '../../common/events/domain-events.js';
import { MessageMapper } from '../messages/mappers/message.mapper.js';
import { UploadsService } from '../uploads/services/uploads.service.js';
import { FeishuProtocol } from './feishu-protocol.policy.js';
import type {
  InboundAttachmentPayload,
  InboundContextMessage,
} from './im-bridge-adapter.interface.js';
import { WorkshopBridgeThreadService } from './workshop-bridge-thread.service.js';
import type { BridgeInboundMessageDto } from './workshop.dto.js';

export interface BridgeInboundInput extends BridgeInboundMessageDto {
  attachments?: InboundAttachmentPayload[];
  contextMessages?: InboundContextMessage[];
}

@Injectable()
export class WorkshopBridgeService {
  private readonly inflightInboundKeys = new Set<string>();
  private readonly threadAnchorLocks = new Map<string, Promise<string>>();

  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    @Optional() private readonly events?: EventEmitter2,
    @Optional() private readonly messageMapper?: MessageMapper,
    @Optional() private readonly uploadsService?: UploadsService,
    @Optional()
    private readonly threadService: WorkshopBridgeThreadService = new WorkshopBridgeThreadService(),
  ) {}

  async listBindings(organizationId: string | null, installationId: string) {
    const inst = await this.prisma.workshopInstallation.findUnique({
      where: { id: installationId },
    });
    if (!inst || (organizationId && inst.organizationId && inst.organizationId !== organizationId)) {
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
  ) {
    const inflightKey = `${dto.installationId}:${dto.externalMessageId}`;
    if (this.inflightInboundKeys.has(inflightKey)) {
      return { ok: true, duplicate: true, channelId: null, messageId: null };
    }
    this.inflightInboundKeys.add(inflightKey);
    try {
      return await this.ingestMessageInner(organizationId, actorUserId, dto);
    } finally {
      this.inflightInboundKeys.delete(inflightKey);
    }
  }

  private async ingestMessageInner(
    organizationId: string | null,
    actorUserId: string | null,
    dto: BridgeInboundInput,
  ) {
    const installation = await this.prisma.workshopInstallation.findUnique({
      where: { id: dto.installationId },
    });
    if (
      !installation ||
      (organizationId && installation.organizationId && installation.organizationId !== organizationId)
    ) {
      throw new NotFoundException(`Installation "${dto.installationId}" not found`);
    }

    const duplicate = await this.prisma.workshopDeliveryLog.findFirst({
      where: {
        installationId: installation.id,
        direction: 'inbound',
        deliveryId: dto.externalMessageId,
      },
      select: { id: true, turnId: true },
    });
    const existingBinding = await this.prisma.externalChannelBinding.findUnique({
      where: {
        installationId_platform_externalChatId: {
          installationId: installation.id,
          platform: dto.provider,
          externalChatId: dto.externalChatId,
        },
      },
    });
    if (duplicate) {
      return {
        ok: true,
        duplicate: true,
        channelId: existingBinding?.bubChannelId ?? null,
        messageId: duplicate.turnId ?? null,
      };
    }

    let configObj: Record<string, unknown> = {};
    try {
      configObj = JSON.parse(installation.configJson || '{}') as Record<string, unknown>;
    } catch {
      // ignore invalid configJson
    }

    const targetChannelId =
      typeof configObj.targetChannelId === 'string' ? configObj.targetChannelId.trim() : '';

    let binding = existingBinding;
    let channelRecord: ChannelRecord | null = null;
    if (!binding) {
      let usedTargetChannel = false;
      if (targetChannelId && this.prisma.channel?.findUnique) {
        try {
          const existingChannel = await this.prisma.channel.findUnique({
            where: { id: targetChannelId },
          });
          const sameOrg =
            existingChannel &&
            existingChannel.archived !== true &&
            (existingChannel.organizationId ?? null) === (installation.organizationId ?? null);
          if (sameOrg) {
            channelRecord = existingChannel as unknown as ChannelRecord;
            usedTargetChannel = true;
          }
        } catch {
          // Invalid channel UUID or lookup failure: fall back to creating a mirror channel
        }
      }

      if (!channelRecord) {
        const channelName =
          dto.externalChatName?.trim() ||
          `${dto.provider}-${dto.externalChatId.slice(0, 12)}`;
        const channel = await this.prisma.channel.create({
          data: {
            name: channelName,
            topic: `Bridged from ${dto.provider} (${dto.externalChatId})`,
            organizationId: installation.organizationId,
            createdByUserId: actorUserId,
            visibility: dto.chatType === 'dm' ? 'private' : 'public',
            kind: 'channel',
          },
        });
        if (dto.chatType === 'dm' && actorUserId) {
          await this.prisma.channelMember.create({
            data: {
              channelId: channel.id,
              userId: actorUserId,
            },
          });
        }
        channelRecord = channel as unknown as ChannelRecord;
      }

      binding = await this.prisma.externalChannelBinding.create({
        data: {
          organizationId: installation.organizationId,
          installationId: installation.id,
          platform: dto.provider,
          externalChatId: dto.externalChatId,
          bubChannelId: channelRecord.id,
          botId: dto.targetBotId ?? installation.botId ?? null,
          syncMode: usedTargetChannel ? 'target_channel' : 'shadow_channel',
        },
      });
    } else {
      const found = await this.prisma.channel.findUnique({
        where: { id: binding.bubChannelId },
      });
      channelRecord = (found as unknown as ChannelRecord | null) ?? null;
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
      syncMode: effectiveSyncMode,
      threadIsolation: FeishuProtocol.resolveThreadIsolation(configObj),
    });

    const targetThreadId = threadKey
      ? await this.threadService.ensureBridgeThreadAnchor({
          prisma: this.prisma,
          locks: this.threadAnchorLocks,
          channelId: binding.bubChannelId,
          channelRecord,
          events: this.events,
          messageMapper: this.messageMapper,
          installationId: installation.id,
          provider: dto.provider,
          externalChatId: dto.externalChatId,
          externalChatName: dto.externalChatName,
          externalThreadId: dto.externalThreadId,
          externalRootId: dto.externalRootId,
          externalParentId: dto.externalParentId,
          threadKey,
        })
      : null;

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

    const contextAttachmentMessageIds = await this.threadService.backfillBridgeContextMessages({
      prisma: this.prisma,
      uploadsService: this.uploadsService,
      events: this.events,
      messageMapper: this.messageMapper,
      channelId: binding.bubChannelId,
      channelRecord,
      organizationId: installation.organizationId,
      privateChannelId,
      actorUserId,
      ownerExternalId,
      installationId: installation.id,
      provider: dto.provider,
      externalChatId: dto.externalChatId,
      externalParentId: dto.externalParentId,
      threadId: targetThreadId,
      contextMessages: dto.contextMessages,
    });

    const storedAttachments = await this.threadService.persistBridgeAttachments({
      uploadsService: this.uploadsService,
      attachments: dto.attachments,
      channelId: binding.bubChannelId,
      organizationId: installation.organizationId,
      privateChannelId,
      uploadedByUserId: resolvedSenderUserId ?? actorUserId,
    });

    const prefix = dto.senderName ? `[${dto.senderName}] ` : '';
    const triggerBody = dto.content || (storedAttachments.length > 0 ? '[附件]' : '');
    const message = await this.prisma.message.create({
      data: {
        channelId: binding.bubChannelId,
        ...(targetThreadId ? { threadId: targetThreadId } : {}),
        senderUserId: resolvedSenderUserId,
        content: `${prefix}${triggerBody}`,
        ...(storedAttachments.length > 0 ? { attachments: storedAttachments as never } : {}),
        adapterMeta: {
          bridge: {
            provider: dto.provider,
            installationId: installation.id,
            externalChatId: dto.externalChatId,
            externalMessageId: dto.externalMessageId,
            ...(dto.externalThreadId ? { externalThreadId: dto.externalThreadId } : {}),
            ...(dto.externalRootId ? { externalRootId: dto.externalRootId } : {}),
            ...(dto.externalParentId ? { externalParentId: dto.externalParentId } : {}),
            senderExternalId: dto.senderExternalId ?? null,
            senderName: dto.senderName ?? null,
            ...(contextAttachmentMessageIds.length > 0 ? { contextAttachmentMessageIds } : {}),
          },
        },
      },
    });

    await this.prisma.workshopDeliveryLog.create({
      data: {
        organizationId: installation.organizationId,
        installationId: installation.id,
        direction: 'inbound',
        eventType: `bridge.${dto.provider}.message`,
        deliveryId: dto.externalMessageId,
        turnId: message.id,
        httpStatus: 200,
        latencyMs: 0,
        attempt: 1,
        ok: true,
        requestPreview: triggerBody.slice(0, 500),
      },
    });

    if (this.events && this.messageMapper && channelRecord) {
      const messageRow = message as unknown as MessageRecord;
      const formatted = this.messageMapper.formatMessageRow(messageRow);
      const shouldMention = Boolean(
        targetBotId &&
          (dto.mentionedBot === true ||
            dto.chatType === 'dm' ||
            (dto.mentionedBot === undefined && dto.chatType === undefined)),
      );
      await this.events.emitAsync(
        EventNames.MessageCreated,
        new MessageCreatedEvent(channelRecord, messageRow, formatted, {
          dispatchAgents: true,
          notifyMobile: true,
          broadcast: true,
          ...(shouldMention && targetBotId ? { mentions: [{ id: targetBotId, role: 'agent' }] } : {}),
        }),
      );
    }

    return {
      ok: true,
      duplicate: false,
      channelId: binding.bubChannelId,
      messageId: message.id,
    };
  }
}
