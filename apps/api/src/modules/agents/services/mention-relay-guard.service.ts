import { Inject, Injectable, Logger } from '@nestjs/common';
import { Prisma, type ChatPrismaClient } from '@bubai/db';
import { PRISMA_CLIENT } from '../../../common/constants/injection-tokens.js';
import type { ChannelRow, MessageRow } from '../../../common/events/domain-events.js';
import { BroadcastService } from '../../../realtime/broadcast.service.js';
import { MessageMapper } from '../../messages/mappers/message.mapper.js';
import type { ResolvedAgent } from '../adapters/agent-adapter.interface.js';
import {
  AgentMentionPolicy,
  type MentionHopPauseMeta,
  type MentionHopPauseReason,
} from '../policies/agent-mention.policy.js';

const MESSAGE_SELECT_COLS = Prisma.sql`
  id, channel_id AS "channelId", thread_id AS "threadId", reply_to_id AS "replyToId",
  agent_request_id AS "agentRequestId", sender_user_id AS "senderUserId",
  sender_agent_id AS "senderAgentId", content, card, attachments,
  botmux_session_id AS "botmuxSessionId", adapter_meta AS "adapterMeta",
  created_at AS "createdAt", updated_at AS "updatedAt", deleted_at AS "deletedAt"
`;

@Injectable()
export class MentionRelayGuardService {
  private readonly logger = new Logger(MentionRelayGuardService.name);

  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    private readonly broadcast: BroadcastService,
    private readonly messageMapper: MessageMapper,
    private readonly mentionPolicy: AgentMentionPolicy,
  ) {}

  async guardAgentMentionRelay(params: {
    channelRow: ChannelRow;
    saved: MessageRow;
    threadId?: string;
    senderAgentId: string | null;
    trimmed: string;
    currentHop: number;
    effectiveMaxHops: number;
    hopLimitReached: boolean;
    blockedTargets: ResolvedAgent[];
    directTargets: ResolvedAgent[];
  }): Promise<boolean> {
    if (params.hopLimitReached) {
      this.logger.warn(
        `Paused agent-to-agent dispatch in channel ${params.channelRow.id}: hop limit (${params.effectiveMaxHops}) reached`,
      );
      await this.recordMentionRelayPause({
        channelRow: params.channelRow,
        saved: params.saved,
        reason: 'hop_limit',
        limit: params.effectiveMaxHops,
        hop: params.currentHop,
        blockedTargets: params.blockedTargets,
      });
      return true;
    }
    if (!params.senderAgentId) return false;
    if (params.currentHop >= params.effectiveMaxHops) return true;
    if (
      params.directTargets.length > 0 &&
      (await this.isRepetitiveMentionLoop({
        channelId: params.channelRow.id,
        threadId: params.threadId,
        saved: params.saved,
        senderAgentId: params.senderAgentId,
        trimmed: params.trimmed,
        currentHop: params.currentHop,
      }))
    ) {
      this.logger.warn(
        `Paused agent-to-agent dispatch in channel ${params.channelRow.id}: repetitive mention loop detected`,
      );
      await this.recordMentionRelayPause({
        channelRow: params.channelRow,
        saved: params.saved,
        reason: 'loop_detected',
        limit: params.effectiveMaxHops,
        hop: params.currentHop,
        blockedTargets: params.directTargets,
      });
      return true;
    }
    return false;
  }

  async isRepetitiveMentionLoop(params: {
    channelId: string;
    threadId?: string;
    saved: MessageRow;
    senderAgentId: string;
    trimmed: string;
    currentHop: number;
  }): Promise<boolean> {
    if (params.currentHop < 2 || !this.prisma.message?.findMany) {
      return false;
    }
    const createdAt =
      params.saved.createdAt instanceof Date
        ? params.saved.createdAt
        : new Date(params.saved.createdAt);
    const recentRows = await this.prisma.message.findMany({
      where: {
        channelId: params.channelId,
        threadId: params.threadId ?? null,
        deletedAt: null,
        id: { not: params.saved.id },
        createdAt: { lte: createdAt },
      },
      select: {
        senderAgentId: true,
        content: true,
        createdAt: true,
        adapterMeta: true,
      },
      orderBy: { createdAt: 'desc' },
      take: 12,
    });
    if (!recentRows.length) return false;
    return this.mentionPolicy.detectRepetitiveMentionLoop({
      senderAgentId: params.senderAgentId,
      content: params.trimmed,
      currentHop: params.currentHop,
      recentMessagesNewestFirst: recentRows.map((row) => ({
        senderAgentId: row.senderAgentId,
        content: row.content,
        createdAtMs: row.createdAt instanceof Date ? row.createdAt.getTime() : Number(row.createdAt),
        adapterMeta: (row.adapterMeta as Record<string, unknown> | null) ?? null,
      })),
      nowMs: createdAt.getTime(),
    });
  }

  async recordMentionRelayPause(params: {
    channelRow: ChannelRow;
    saved: MessageRow;
    reason: MentionHopPauseReason;
    limit: number;
    hop: number;
    blockedTargets: ResolvedAgent[];
  }): Promise<MessageRow | null> {
    if (!params.blockedTargets.length || !this.prisma.$queryRaw) {
      return null;
    }
    const pausedAt = Date.now();
    const pause: MentionHopPauseMeta = {
      status: 'paused',
      reason: params.reason,
      limit: params.limit,
      hop: params.hop,
      blockedTargets: params.blockedTargets.map((agent) => ({
        id: agent.id,
        name: agent.name,
      })),
      pausedAt,
    };
    const rows = await this.prisma.$queryRaw<MessageRow[]>(Prisma.sql`
      UPDATE messages
      SET
        adapter_meta = jsonb_set(
          COALESCE(adapter_meta, '{}'::jsonb),
          '{mentionHopPause}',
          ${JSON.stringify(pause)}::jsonb,
          true
        ),
        updated_at = ${new Date(pausedAt)}
      WHERE id = ${params.saved.id}::uuid
        AND deleted_at IS NULL
      RETURNING ${MESSAGE_SELECT_COLS}
    `);
    const updated = rows[0] ?? null;
    if (!updated) return null;
    const reactions =
      (await this.messageMapper.getReactionsForMessages([updated.id])).get(updated.id) || [];
    const formatted = this.messageMapper.formatMessageRow(updated, 0, reactions);
    await this.broadcast.broadcastChannel(
      { type: 'message.updated', payload: formatted },
      params.channelRow,
    );
    return updated;
  }
}
