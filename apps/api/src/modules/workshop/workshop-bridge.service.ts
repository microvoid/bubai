import type { ChannelRecord, ChatPrismaClient, MessageRecord } from '@bubai/db';
import { Inject, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { PRISMA_CLIENT } from '../../common/constants/injection-tokens.js';
import { EventNames } from '../../common/events/event-names.js';
import { MessageCreatedEvent } from '../../common/events/domain-events.js';
import { MessageMapper } from '../messages/mappers/message.mapper.js';
import type { BridgeInboundMessageDto } from './workshop.dto.js';

@Injectable()
export class WorkshopBridgeService {
  private readonly inflightInboundKeys = new Set<string>();

  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    @Optional() private readonly events?: EventEmitter2,
    @Optional() private readonly messageMapper?: MessageMapper,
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
    dto: BridgeInboundMessageDto,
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
    dto: BridgeInboundMessageDto,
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

    // Idempotency check via WorkshopDeliveryLog(installationId, direction='inbound', deliveryId=externalMessageId)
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

    let binding = existingBinding;
    let channelRecord: ChannelRecord | null = null;
    if (!binding) {
      const targetChannelId =
        typeof configObj.targetChannelId === 'string' ? configObj.targetChannelId.trim() : '';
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

    const rawOwner = configObj.ownerExternalId ?? configObj.ownerOpenId;
    const ownerExternalId = typeof rawOwner === 'string' ? rawOwner.trim() : '';
    const resolvedSenderUserId = dto.senderExternalId
      ? ownerExternalId && dto.senderExternalId === ownerExternalId
        ? actorUserId
        : null
      : actorUserId;

    const prefix = dto.senderName ? `[${dto.senderName}] ` : '';
    const message = await this.prisma.message.create({
      data: {
        channelId: binding.bubChannelId,
        senderUserId: resolvedSenderUserId,
        content: `${prefix}${dto.content}`,
        adapterMeta: {
          bridge: {
            provider: dto.provider,
            installationId: installation.id,
            externalChatId: dto.externalChatId,
            externalMessageId: dto.externalMessageId,
            senderExternalId: dto.senderExternalId ?? null,
            senderName: dto.senderName ?? null,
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
        requestPreview: dto.content.slice(0, 500),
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
