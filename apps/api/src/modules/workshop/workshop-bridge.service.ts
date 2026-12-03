import type { ChatPrismaClient } from '@buzz-botmux/db';
import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { PRISMA_CLIENT } from '../../common/constants/injection-tokens.js';
import type { BridgeInboundMessageDto } from './workshop.dto.js';

@Injectable()
export class WorkshopBridgeService {
  constructor(@Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient) {}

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

    let binding = existingBinding;
    if (!binding) {
      const channelName =
        dto.externalChatName?.trim() ||
        `${dto.provider}-${dto.externalChatId.slice(0, 12)}`;
      const channel = await this.prisma.channel.create({
        data: {
          name: channelName,
          topic: `Bridged from ${dto.provider} (${dto.externalChatId})`,
          organizationId: installation.organizationId,
          createdByUserId: actorUserId,
          visibility: 'public',
          kind: 'channel',
        },
      });
      binding = await this.prisma.externalChannelBinding.create({
        data: {
          organizationId: installation.organizationId,
          installationId: installation.id,
          platform: dto.provider,
          externalChatId: dto.externalChatId,
          bubChannelId: channel.id,
          botId: dto.targetBotId ?? installation.botId ?? null,
        },
      });
    }

    const prefix = dto.senderName ? `[${dto.senderName}] ` : '';
    const message = await this.prisma.message.create({
      data: {
        channelId: binding.bubChannelId,
        senderUserId: actorUserId,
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

    return {
      ok: true,
      duplicate: false,
      channelId: binding.bubChannelId,
      messageId: message.id,
    };
  }
}
