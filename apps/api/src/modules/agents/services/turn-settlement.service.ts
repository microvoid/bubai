import { Inject, Injectable } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  and,
  asyncAgentTurns,
  channelMembers,
  channels,
  eq,
  isNull,
  messages,
  sql,
  type ChatDb,
  type MessageAttachment,
} from '@buzz-botmux/db';
import { finalizeProgressSnapshot } from '@bubx/bot-adapters/progress';
import { DRIZZLE_DB } from '../../../common/constants/injection-tokens.js';
import { MessageCreatedEvent, type MessageRow } from '../../../common/events/domain-events.js';
import { EventNames } from '../../../common/events/event-names.js';
import { BroadcastService } from '../../../realtime/broadcast.service.js';
import { ChannelAccessPolicy } from '../../channels/policies/channel-access.policy.js';
import { MessageMapper } from '../../messages/mappers/message.mapper.js';
import { BotGatewayAdapter } from '../adapters/bot-gateway.adapter.js';
import { AgentMentionPolicy } from '../policies/agent-mention.policy.js';
import { ReplyPolicy } from '../policies/reply.policy.js';
import { TurnReactionsService } from './turn-reactions.service.js';
import { TurnStateService, type ActiveWorkingTurnRecord } from './turn-state.service.js';

export type BotTurnTerminalStatus = 'completed' | 'failed' | 'interrupted' | 'timeout' | 'dispatch_failed';

export interface BotTurnCompletion {
  content: string;
  status: BotTurnTerminalStatus;
  adapterMeta?: Record<string, unknown>;
  attachments?: MessageAttachment[];
}

@Injectable()
export class TurnSettlementService {
  constructor(
    @Inject(DRIZZLE_DB) private readonly db: ChatDb,
    private readonly events: EventEmitter2,
    private readonly broadcast: BroadcastService,
    private readonly channelAccess: ChannelAccessPolicy,
    private readonly messageMapper: MessageMapper,
    private readonly turnReactions: TurnReactionsService,
    private readonly turnState: TurnStateService,
    private readonly mentionPolicy: AgentMentionPolicy,
    private readonly gatewayAdapter: BotGatewayAdapter,
  ) {}

  async completeActiveWorkingTurn(
    turn: ActiveWorkingTurnRecord,
    { content, status, adapterMeta, attachments }: BotTurnCompletion,
    options?: { requireChannelMembership: boolean },
  ) {
    if (
      options?.requireChannelMembership &&
      !(await this.channelAccess.isBotChannelMember(turn.channelId, turn.botId))
    ) {
      return { forbidden: true as const };
    }
    const trimmed = content.trim();
    const silent = status === 'completed' && ReplyPolicy.isNoReplyContent(trimmed) && !attachments?.length;
    const progress = finalizeProgressSnapshot(
      turn.progress,
      status === 'completed' ? 'completed' : 'failed',
    );
    const finishedAt = Date.now();
    const result = await this.db.transaction(async (tx) => {
      const [claimed] = await tx
        .update(asyncAgentTurns)
        .set({ settledSilently: true })
        .where(
          and(
            eq(asyncAgentTurns.id, turn.turnId),
            eq(asyncAgentTurns.settledSilently, false),
            options?.requireChannelMembership
              ? sql`exists (
                  select 1 from ${channelMembers} where ${channelMembers.channelId} = ${turn.channelId}
                    and ${channelMembers.agentId} = ${turn.botId}
                )`
              : undefined,
          ),
        )
        .returning({ id: asyncAgentTurns.id });
      if (!claimed) return { settled: false };
      if (silent) return { settled: true };
      const [inserted] = await tx
        .insert(messages)
        .values({
          id: turn.turnId,
          channelId: turn.channelId,
          threadId: turn.threadId,
          agentRequestId: turn.agentRequestId,
          senderAgentId: turn.botId,
          content: trimmed || (status === 'completed' ? '' : `Agent turn ${status}`),
          adapterMeta: this.mentionPolicy.mergeAgentMentionHop(
            adapterMeta,
            turn.initialAdapterMeta,
            turn.nextHop,
          ),
          ...(attachments ? { attachments } : {}),
          updatedAt: new Date(finishedAt),
          card: {
            title: turn.botName || turn.botId,
            status,
            ...(turn.parallel ? { parallel: true } : {}),
            ...(turn.triggerMessageId ? { triggerMessageId: turn.triggerMessageId } : {}),
            startedAt: turn.startedAt,
            finishedAt,
            summary: status === 'completed' ? 'Agent turn completed (gateway)' : trimmed || status,
            ...(progress ? { progress } : {}),
          },
        })
        .onConflictDoNothing({ target: messages.id })
        .returning();
      await tx.delete(asyncAgentTurns).where(eq(asyncAgentTurns.id, turn.turnId));
      return { settled: Boolean(inserted), inserted };
    });

    if (!result.settled) {
      if (
        options?.requireChannelMembership &&
        !(await this.channelAccess.isBotChannelMember(turn.channelId, turn.botId))
      ) {
        return { forbidden: true as const };
      }
      const existing = await this.turnState.findBotTurnMessage(turn.turnId);
      if (!existing) return { settled: false as const, message: null };
      const reactions = (await this.messageMapper.getReactionsForMessages([existing.id])).get(existing.id) || [];
      return {
        settled: false as const,
        message: this.messageMapper.formatMessageRow(existing, 0, reactions),
      };
    }

    this.turnState.deleteActiveTurn(turn.turnId);
    await this.gatewayAdapter.removeTurnPermissions(turn.turnId);
    const clearedTurns: ActiveWorkingTurnRecord[] = [turn];
    for (const [otherId, other] of this.turnState.entries()) {
      if (
        status === 'completed' &&
        other.threadId === turn.threadId &&
        other.channelId === turn.channelId &&
        other.botId === turn.botId &&
        other.startedAt <= turn.startedAt
      ) {
        this.turnState.deleteActiveTurn(otherId);
        clearedTurns.push(other);
      }
    }
    for (const cleared of clearedTurns) {
      await this.broadcast.broadcastChannel(
        {
          type: 'agent.idle',
          payload: {
            turnId: cleared.turnId,
            channelId: cleared.channelId,
            threadId: cleared.threadId,
            botId: cleared.botId,
          },
        },
        cleared.channelId,
      );
      await this.turnReactions.settleTurnReaction({
        messageId: cleared.triggerMessageId,
        channel: cleared.channelId,
        botId: cleared.botId,
        status,
        useAsyncPush: true,
      });
    }

    if (!result.inserted) return { settled: true as const, message: null };
    const inserted = result.inserted;
    const message = { ...this.messageMapper.formatMessageRow(inserted, 0, []), justCompleted: true };
    await this.broadcast.broadcastChannel({ type: 'message.created', payload: message }, inserted.channelId);
    if (status === 'completed') {
      await this.emitAgentMentionFollowup(inserted);
    }
    return { settled: true as const, message };
  }

  async settleBotTurn(
    row: MessageRow,
    { content, status, adapterMeta, attachments }: BotTurnCompletion,
    options?: { requireChannelMembership: boolean },
  ) {
    if (!row.senderAgentId || row.card?.status !== 'running') return undefined;
    const trimmed = content.trim();
    const silent = status === 'completed' && ReplyPolicy.isNoReplyContent(trimmed) && !attachments?.length;
    const progress = finalizeProgressSnapshot(
      row.card.progress,
      status === 'completed' ? 'completed' : 'failed',
    );
    const finishedAt = Date.now();
    const membershipCondition = options?.requireChannelMembership
      ? sql`exists (
          select 1 from ${channelMembers}
          where ${channelMembers.channelId} = ${row.channelId}
            and ${channelMembers.agentId} = ${row.senderAgentId}
        )`
      : undefined;

    let settled: MessageRow | undefined;
    if (silent) {
      const [deleted] = await this.db
        .update(messages)
        .set({ deletedAt: new Date(finishedAt), updatedAt: new Date(finishedAt) })
        .where(
          and(
            eq(messages.id, row.id),
            eq(messages.senderAgentId, row.senderAgentId),
            isNull(messages.deletedAt),
            sql`${messages.card}->>'status' = 'running'`,
            membershipCondition,
          ),
        )
        .returning();
      if (!deleted) return undefined;
      await this.gatewayAdapter.removeTurnPermissions(deleted.id);
      await this.broadcast.broadcastChannel(
        {
          type: 'message.deleted',
          payload: {
            id: deleted.id,
            channelId: deleted.channelId,
            threadId: deleted.threadId || undefined,
          },
        },
        deleted.channelId,
      );
      await this.turnReactions.settleTurnReaction({
        messageId: row.card.triggerMessageId,
        channel: deleted.channelId,
        botId: deleted.senderAgentId!,
        status,
        useAsyncPush: false,
      });
      settled = deleted;
    } else {
      const [updated] = await this.db
        .update(messages)
        .set({
          content: trimmed || (status === 'completed' ? '' : `Agent turn ${status}`),
          adapterMeta: this.mentionPolicy.mergeAgentMentionHop(adapterMeta, row.adapterMeta),
          ...(attachments ? { attachments } : {}),
          updatedAt: new Date(finishedAt),
          card: {
            title: row.card.title || row.senderAgentId,
            status,
            ...(row.card.parallel ? { parallel: true } : {}),
            ...(row.card.triggerMessageId ? { triggerMessageId: row.card.triggerMessageId } : {}),
            startedAt: row.card.startedAt ?? row.createdAt.getTime(),
            finishedAt,
            summary: status === 'completed' ? 'Agent turn completed (gateway)' : content || status,
            ...(progress ? { progress } : {}),
          },
        })
        .where(
          and(
            eq(messages.id, row.id),
            eq(messages.senderAgentId, row.senderAgentId),
            isNull(messages.deletedAt),
            sql`${messages.card}->>'status' = 'running'`,
            membershipCondition,
          ),
        )
        .returning();
      if (!updated) return undefined;
      await this.gatewayAdapter.removeTurnPermissions(updated.id);

      const reactions = (await this.messageMapper.getReactionsForMessages([updated.id])).get(updated.id) || [];
      const message = { ...this.messageMapper.formatMessageRow(updated, 0, reactions), justCompleted: true };
      await this.broadcast.broadcastChannel({ type: 'message.updated', payload: message }, updated.channelId);
      await this.turnReactions.settleTurnReaction({
        messageId: row.card.triggerMessageId,
        channel: updated.channelId,
        botId: updated.senderAgentId!,
        status,
        useAsyncPush: false,
      });
      settled = updated;
    }

    if (status === 'completed' && settled.senderAgentId) {
      const stalePlaceholders = await this.db
        .update(messages)
        .set({ deletedAt: new Date(finishedAt), updatedAt: new Date(finishedAt) })
        .where(
          and(
            eq(messages.channelId, settled.channelId),
            settled.threadId ? eq(messages.threadId, settled.threadId) : isNull(messages.threadId),
            eq(messages.senderAgentId, settled.senderAgentId),
            sql`${messages.id} <> ${settled.id}`,
            sql`${messages.createdAt} <= ${settled.createdAt}`,
            isNull(messages.deletedAt),
            sql`${messages.card}->>'status' = 'running'`,
          ),
        )
        .returning();
      for (const stale of stalePlaceholders) {
        await this.gatewayAdapter.removeTurnPermissions(stale.id);
        await this.broadcast.broadcastChannel(
          {
            type: 'message.deleted',
            payload: {
              id: stale.id,
              channelId: stale.channelId,
              threadId: stale.threadId || undefined,
            },
          },
          stale.channelId,
        );
        await this.turnReactions.settleTurnReaction({
          messageId: stale.card?.triggerMessageId,
          channel: stale.channelId,
          botId: stale.senderAgentId!,
          status,
          useAsyncPush: false,
        });
      }
    }

    if (silent) return null;
    if (status === 'completed') {
      await this.emitAgentMentionFollowup(settled);
    }
    const reactions = (await this.messageMapper.getReactionsForMessages([settled.id])).get(settled.id) || [];
    return { ...this.messageMapper.formatMessageRow(settled, 0, reactions), justCompleted: true };
  }

  private async emitAgentMentionFollowup(saved: MessageRow): Promise<void> {
    if (!saved.senderAgentId || !saved.content.trim()) return;
    const [channelRow] = await this.db
      .select()
      .from(channels)
      .where(eq(channels.id, saved.channelId))
      .limit(1);
    if (!channelRow || channelRow.archived) return;
    this.events.emit(
      EventNames.MessageCreated,
      new MessageCreatedEvent(channelRow, saved, this.messageMapper.formatMessageRow(saved), {
        dispatchAgents: true,
        notifyMobile: false,
      }),
    );
  }
}
