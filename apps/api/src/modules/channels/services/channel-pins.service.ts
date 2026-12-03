import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import type { ChatPrismaClient } from '@buzz-botmux/db';
import { PRISMA_CLIENT } from '../../../common/constants/injection-tokens.js';
import type { ChannelRow } from '../../../common/events/domain-events.js';
import { BroadcastService } from '../../../realtime/broadcast.service.js';

@Injectable()
export class ChannelPinsService {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    private readonly broadcast: BroadcastService,
  ) {}

  async listPins(channelId: string) {
    const pinRows = await this.prisma.messagePin.findMany({
      where: { channelId },
      orderBy: { pinnedAt: 'desc' },
    });
    if (pinRows.length === 0) return [];

    const msgRows = await this.prisma.message.findMany({
      where: {
        channelId,
        id: { in: pinRows.map((p) => p.messageId) },
        deletedAt: null,
      },
    });
    const msgMap = new Map(msgRows.map((m) => [m.id, m]));
    return pinRows
      .map((p) => {
        const m = msgMap.get(p.messageId);
        if (!m) return null;
        return {
          id: m.id,
          channelId: m.channelId,
          threadId: m.threadId || undefined,
          replyToId: m.replyToId || undefined,
          senderId: m.senderAgentId || m.senderUserId || 'u-owner',
          senderRole: m.senderAgentId ? ('agent' as const) : ('human' as const),
          content: m.content,
          card: m.card || undefined,
          attachments: m.attachments || undefined,
          botmuxSessionId: m.botmuxSessionId || undefined,
          adapterMeta: m.adapterMeta || undefined,
          replyCount: 0,
          reactions: [],
          pinned: true,
          createdAt: m.createdAt.getTime(),
          updatedAt: m.updatedAt?.getTime(),
          pinnedByUserId: p.pinnedByUserId,
          pinnedAt: p.pinnedAt.getTime(),
        };
      })
      .filter((item): item is NonNullable<typeof item> => item !== null);
  }

  async pinMessage(
    channelId: string,
    messageId: string | undefined,
    userId: string,
    preloaded: ChannelRow | null,
  ) {
    if (!messageId) throw new BadRequestException('messageId required');
    await this.prisma.messagePin.createMany({
      data: [{ channelId, messageId, pinnedByUserId: userId }],
      skipDuplicates: true,
    });

    const pins = await this.listPins(channelId);
    void this.broadcast
      .broadcastChannel({ type: 'pins.updated', payload: { channelId, pins } }, preloaded ?? channelId)
      .catch((err) => console.error('[Api] Broadcast pins failed:', err));
    return { pins };
  }

  async unpinMessage(channelId: string, messageId: string, preloaded: ChannelRow | null) {
    await this.prisma.messagePin.deleteMany({
      where: { channelId, messageId },
    });

    const pins = await this.listPins(channelId);
    void this.broadcast
      .broadcastChannel({ type: 'pins.updated', payload: { channelId, pins } }, preloaded ?? channelId)
      .catch((err) => console.error('[Api] Broadcast pins failed:', err));
    return { pins };
  }
}
