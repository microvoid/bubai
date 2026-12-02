import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import {
  and,
  desc,
  eq,
  inArray,
  isNull,
  messagePins,
  messages,
  type ChatDb,
} from '@buzz-botmux/db';
import { DRIZZLE_DB } from '../../../common/constants/injection-tokens.js';
import type { ChannelRow } from '../../../common/events/domain-events.js';
import { BroadcastService } from '../../../realtime/broadcast.service.js';

@Injectable()
export class ChannelPinsService {
  constructor(
    @Inject(DRIZZLE_DB) private readonly db: ChatDb,
    private readonly broadcast: BroadcastService,
  ) {}

  async listPins(channelId: string) {
    const pinRows = await this.db
      .select()
      .from(messagePins)
      .where(eq(messagePins.channelId, channelId))
      .orderBy(desc(messagePins.pinnedAt));
    if (pinRows.length === 0) return [];

    const msgRows = await this.db
      .select()
      .from(messages)
      .where(
        and(
          eq(messages.channelId, channelId),
          inArray(
            messages.id,
            pinRows.map((p) => p.messageId),
          ),
          isNull(messages.deletedAt),
        ),
      );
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
    await this.db
      .insert(messagePins)
      .values({ channelId, messageId, pinnedByUserId: userId })
      .onConflictDoNothing();

    const pins = await this.listPins(channelId);
    void this.broadcast
      .broadcastChannel({ type: 'pins.updated', payload: { channelId, pins } }, preloaded ?? channelId)
      .catch((err) => console.error('[Api] Broadcast pins failed:', err));
    return { pins };
  }

  async unpinMessage(channelId: string, messageId: string, preloaded: ChannelRow | null) {
    await this.db
      .delete(messagePins)
      .where(and(eq(messagePins.channelId, channelId), eq(messagePins.messageId, messageId)));

    const pins = await this.listPins(channelId);
    void this.broadcast
      .broadcastChannel({ type: 'pins.updated', payload: { channelId, pins } }, preloaded ?? channelId)
      .catch((err) => console.error('[Api] Broadcast pins failed:', err));
    return { pins };
  }
}
