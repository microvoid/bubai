import { Inject, Injectable, Optional } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Prisma, type ChatPrismaClient, type MessageAttachment } from '@bubai/db';
import { finalizeProgressSnapshot } from '@bubx/bot-adapters/progress';
import { sanitizeTurnUsage } from '@bubx/bot-adapters/workshop';
import { PRISMA_CLIENT } from '../../../common/constants/injection-tokens.js';
import { SETTLEMENT_TX_OPTIONS } from '../../../common/constants/patterns.js';
import { TurnTimeoutPolicy } from '../../../common/constants/turn-timeout.util.js';
import { MessageCreatedEvent, type MessageRow } from '../../../common/events/domain-events.js';
import { EventNames } from '../../../common/events/event-names.js';
import { RequestContextService } from '../../../logging/request-context.service.js';
import { ServerLoggerService } from '../../../logging/server-logger.service.js';
import { BroadcastService } from '../../../realtime/broadcast.service.js';
import { ChannelAccessPolicy } from '../../channels/policies/channel-access.policy.js';
import { MessageMapper } from '../../messages/mappers/message.mapper.js';
import { BotGatewayAdapter } from '../adapters/bot-gateway.adapter.js';
import { AgentMentionPolicy } from '../policies/agent-mention.policy.js';
import { ReplyPolicy } from '../policies/reply.policy.js';
import { AgentScheduleSettlementService } from './agent-schedule-settlement.service.js';
import { SteeredTurnTrackerService } from './steered-turn-tracker.service.js';
import { TurnReactionsService } from './turn-reactions.service.js';
import { TurnStateService, type ActiveWorkingTurnRecord } from './turn-state.service.js';

export type BotTurnTerminalStatus = 'completed' | 'failed' | 'interrupted' | 'timeout' | 'dispatch_failed';

export interface BotTurnCompletion {
  content: string;
  status: BotTurnTerminalStatus;
  adapterMeta?: Record<string, unknown>;
  attachments?: MessageAttachment[];
  timedOutBy?: 'server' | 'agent';
  usage?: unknown;
}

function extractAbsorbMeta(adapterMeta?: Record<string, unknown>) {
  const raw = typeof adapterMeta?.absorbedByTurnId === 'string' ? adapterMeta.absorbedByTurnId.trim() : '';
  if (!raw) return null;
  const mode = adapterMeta?.absorbMode === 'steer' ? 'steer' : 'coalesce';
  return { absorbedByTurnId: raw, absorbMode: mode as 'steer' | 'coalesce' };
}

@Injectable()
export class TurnSettlementService {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    private readonly events: EventEmitter2,
    private readonly broadcast: BroadcastService,
    private readonly channelAccess: ChannelAccessPolicy,
    private readonly messageMapper: MessageMapper,
    private readonly turnReactions: TurnReactionsService,
    private readonly turnState: TurnStateService,
    private readonly mentionPolicy: AgentMentionPolicy,
    private readonly gatewayAdapter: BotGatewayAdapter,
    private readonly scheduleSettlement: AgentScheduleSettlementService,
    @Optional() private readonly requestContext?: RequestContextService,
    @Optional() private readonly serverLogger?: ServerLoggerService,
    @Optional() private readonly steeredTracker?: SteeredTurnTrackerService,
  ) {}

  private isHostActiveInMemory(hostTurnId: string, channelId: string, botId: string): boolean {
    const active = this.turnState.getActiveTurn(hostTurnId);
    return Boolean(active && active.channelId === channelId && active.botId === botId);
  }

  private getSteeredTracker(): SteeredTurnTrackerService {
    return this.steeredTracker ?? new SteeredTurnTrackerService(this.prisma, this.turnReactions);
  }

  async completeActiveWorkingTurn(
    turn: ActiveWorkingTurnRecord,
    { content, status, adapterMeta, attachments, timedOutBy, usage }: BotTurnCompletion,
    options?: { requireChannelMembership: boolean },
  ) {
    this.requestContext?.patch({ turnId: turn.turnId });
    if (options?.requireChannelMembership && !(await this.channelAccess.isBotChannelMember(turn.channelId, turn.botId))) {
      return { forbidden: true as const };
    }
    const cleanUsage = sanitizeTurnUsage(usage);
    const trimmed = content.trim();
    const isSilentTurn = Boolean(
      turn.silent || (turn.initialAdapterMeta as Record<string, unknown> | null)?.silent,
    );
    const silent =
      status === 'completed' &&
      (isSilentTurn || (ReplyPolicy.isNoReplyContent(trimmed) && !attachments?.length));
    const absorbMeta = silent ? extractAbsorbMeta(adapterMeta) : null;
    const progress = finalizeProgressSnapshot(
      turn.progress,
      status === 'completed' ? 'completed' : status === 'interrupted' ? 'cancelled' : 'failed',
    );
    const finishedAt = Date.now();
    const membershipGuardSql = options?.requireChannelMembership
      ? Prisma.sql`AND EXISTS (SELECT 1 FROM channel_members WHERE channel_id = ${turn.channelId}::uuid AND agent_id = ${turn.botId})`
      : Prisma.empty;
    const steeredSettlement = !silent
      ? await this.getSteeredTracker().resolveHostSteeredSettlement({
          hostTurnId: turn.turnId, channelId: turn.channelId, threadId: turn.threadId, botId: turn.botId,
          hostTriggerMessageId: turn.triggerMessageId, adapterMeta, finishedAt, allowReposition: status === 'completed',
        })
      : { consumedTriggerIds: [], unconsumedTriggerIds: [], repositionedCreatedAt: null };
    const result = await this.prisma.$transaction(async (tx) => {
      // Non-silent completions atomically claim & DELETE in one statement (avoids UPDATE + DELETE).
      const claimed = await tx.$queryRaw<Array<{ id: string }>>(
        silent
          ? Prisma.sql`UPDATE async_agent_turns SET settled_silently = true WHERE id = ${turn.turnId}::uuid AND settled_silently = false ${membershipGuardSql} RETURNING id`
          : Prisma.sql`DELETE FROM async_agent_turns WHERE id = ${turn.turnId}::uuid AND settled_silently = false ${membershipGuardSql} RETURNING id`,
      );
      if (!claimed.length) return { settled: false as const, schedule: null };
      if (silent) {
        const schedule = await this.scheduleSettlement.settleRunInTransaction(tx, {
          turnId: turn.turnId, status, messageId: null, finishedAt: new Date(finishedAt),
        });
        return { settled: true as const, schedule };
      }

      const mergedMeta = this.mentionPolicy.mergeAgentMentionHop(adapterMeta, turn.initialAdapterMeta, turn.nextHop);
      const insertedRows = await tx.message.createManyAndReturn({
        data: [
          {
            id: turn.turnId, channelId: turn.channelId, threadId: turn.threadId,
            agentRequestId: turn.agentRequestId, senderAgentId: turn.botId,
            content: trimmed || (status === 'completed' ? '' : `Agent turn ${status}`),
            adapterMeta: mergedMeta === null || mergedMeta === undefined ? Prisma.DbNull : (mergedMeta as unknown as Prisma.InputJsonValue),
            ...(attachments ? { attachments: attachments as unknown as Prisma.InputJsonValue } : {}),
            ...(steeredSettlement.repositionedCreatedAt ? { createdAt: steeredSettlement.repositionedCreatedAt } : {}),
            updatedAt: new Date(finishedAt),
            card: {
              title: turn.botName || turn.botId, status,
              ...(turn.parallel ? { parallel: true } : {}),
              ...(turn.triggerMessageId ? { triggerMessageId: turn.triggerMessageId } : {}),
              ...(turn.attachmentSourceId ? { attachmentSourceId: turn.attachmentSourceId } : {}),
              startedAt: turn.startedAt, finishedAt,
              summary: status === 'completed' ? 'Agent turn completed (gateway)' : trimmed || status,
              ...(status === 'timeout' ? { timedOutBy: timedOutBy ?? 'agent' } : {}),
              ...(progress ? { progress } : {}),
              ...(cleanUsage ? { usage: cleanUsage } : {}),
            } as unknown as Prisma.InputJsonValue,
          },
        ],
        skipDuplicates: true,
      });
      const inserted = insertedRows[0] as unknown as MessageRow | undefined;
      const schedule = inserted
        ? await this.scheduleSettlement.settleRunInTransaction(tx, {
            turnId: turn.turnId, status, messageId: inserted.id,
            ...(status !== 'completed' ? { error: trimmed || `Agent turn ${status}` } : {}),
            finishedAt: new Date(finishedAt),
          })
        : null;
      return { settled: Boolean(inserted), inserted, schedule };
    }, SETTLEMENT_TX_OPTIONS);
    await this.scheduleSettlement.emitUpdated(result.schedule);

    if (!result.settled) {
      if (options?.requireChannelMembership && !(await this.channelAccess.isBotChannelMember(turn.channelId, turn.botId))) {
        return { forbidden: true as const };
      }
      const existing = await this.turnState.findBotTurnMessage(turn.turnId);
      if (!existing) return { settled: false as const, message: null };
      const reactions = (await this.messageMapper.getReactionsForMessages([existing.id])).get(existing.id) || [];
      return { settled: false as const, message: this.messageMapper.formatMessageRow(existing, 0, reactions) };
    }

    this.turnState.deleteActiveTurn(turn.turnId);
    await this.gatewayAdapter.removeTurnPermissions(turn.turnId);
    const activeAdapter =
      adapterMeta?.adapter ?? (turn.initialAdapterMeta as Record<string, unknown> | null)?.adapter;
    this.serverLogger?.logAgentTurnFinished({
      turnId: turn.turnId, status, durationMs: finishedAt - turn.startedAt,
      adapterType: typeof activeAdapter === 'string' ? activeAdapter : undefined,
      botId: turn.botId, channelId: turn.channelId, ...ServerLoggerService.extractTurnTelemetryFields(adapterMeta),
    });
    this.logTurnAbsorbed(absorbMeta, turn.turnId, turn.botId, turn.channelId, turn.threadId);
    const clearedTurns: ActiveWorkingTurnRecord[] = [turn];
    if (status === 'completed' && !turn.parallel && !absorbMeta) {
      for (const [otherId, other] of this.turnState.entries()) {
        if (!other.initialAdapterMeta?.scheduleId && !other.parallel && other.threadId === turn.threadId &&
            other.channelId === turn.channelId && other.botId === turn.botId && other.startedAt < turn.startedAt &&
            !(other.lastActivityAt && other.lastActivityAt > turn.startedAt)) {
          this.turnState.deleteActiveTurn(otherId);
          clearedTurns.push(other);
        }
      }
    }
    for (const cleared of clearedTurns) {
      this.gatewayAdapter.clearActiveTurn?.(cleared.botId, cleared.turnId);
      const clearedSilent = Boolean(cleared.silent || (cleared.initialAdapterMeta as Record<string, unknown> | null)?.silent);
      if (!clearedSilent) {
        await this.broadcast.broadcastChannel(
          { type: 'agent.idle', payload: { turnId: cleared.turnId, channelId: cleared.channelId, threadId: cleared.threadId, botId: cleared.botId } },
          cleared.channelId,
        );
      }
    }
    const inserted = result.inserted;
    const message = inserted ? { ...this.messageMapper.formatMessageRow(inserted, 0, []), justCompleted: true } : null;
    if (inserted && message) {
      await this.broadcast.broadcastChannel({ type: 'message.created', payload: message }, inserted.channelId);
      if (status !== 'interrupted') await this.emitTurnSettledMessage(inserted, status);
    }
    for (const cleared of clearedTurns) {
      if (absorbMeta && cleared.turnId === turn.turnId) {
        await this.getSteeredTracker().handleAbsorbedTurnReaction({
          absorbMode: absorbMeta.absorbMode, hostTurnId: absorbMeta.absorbedByTurnId,
          triggerMessageId: cleared.triggerMessageId, channelId: cleared.channelId, threadId: cleared.threadId,
          botId: cleared.botId, useAsyncPush: true,
          hostActiveInMemory: this.isHostActiveInMemory(absorbMeta.absorbedByTurnId, cleared.channelId, cleared.botId),
        });
      } else {
        await this.turnReactions.settleTurnReaction({
          messageId: cleared.triggerMessageId, channel: cleared.channelId, botId: cleared.botId, status, useAsyncPush: true,
        });
      }
    }
    if (!silent) {
      await this.getSteeredTracker().finalizeHostSteeredSettlement({
        hostTurnId: turn.turnId, channel: turn.channelId, channelId: turn.channelId, botId: turn.botId,
        status, useAsyncPush: true, settlement: steeredSettlement,
      });
    }
    return { settled: true as const, message };
  }

  async settleBotTurn(
    row: MessageRow,
    { content, status, adapterMeta, attachments, timedOutBy, usage }: BotTurnCompletion,
    options?: { requireChannelMembership: boolean },
  ) {
    const cleanUsage = sanitizeTurnUsage(usage);
    const recoveringTimeout =
      status === 'completed' && TurnTimeoutPolicy.isRecoverableServerTimeoutMessage(row);
    if (!row.senderAgentId || !row.card || (row.card.status !== 'running' && !recoveringTimeout)) return undefined;
    this.requestContext?.patch({ turnId: row.id });
    const trimmed = content.trim();
    const isSilentTurn = Boolean((row.adapterMeta as Record<string, unknown> | null)?.silent);
    const silent =
      status === 'completed' &&
      (isSilentTurn || (ReplyPolicy.isNoReplyContent(trimmed) && !attachments?.length));
    const absorbMeta = silent ? extractAbsorbMeta(adapterMeta) : null;
    const progress = finalizeProgressSnapshot(
      row.card.progress,
      status === 'completed' ? 'completed' : status === 'interrupted' ? 'cancelled' : 'failed',
    );
    const finishedAt = Date.now();
    const membershipFilter: Prisma.MessageWhereInput = options?.requireChannelMembership
      ? { channel: { members: { some: { agentId: row.senderAgentId } } } }
      : {};

    const mergedMeta = this.mentionPolicy.mergeAgentMentionHop(adapterMeta, row.adapterMeta);
    const steeredSettlement = !silent
      ? await this.getSteeredTracker().resolveHostSteeredSettlement({
          hostTurnId: row.id, channelId: row.channelId, threadId: row.threadId, botId: row.senderAgentId,
          hostTriggerMessageId: row.card.triggerMessageId, adapterMeta, finishedAt, allowReposition: status === 'completed',
        })
      : { consumedTriggerIds: [], unconsumedTriggerIds: [], repositionedCreatedAt: null };
    const result = await this.prisma.$transaction(async (tx) => {
      const updatedRows = await tx.message.updateManyAndReturn({
        where: {
          id: row.id,
          senderAgentId: row.senderAgentId,
          deletedAt: null,
          ...(recoveringTimeout
            ? { OR: [{ card: { path: ['status'], equals: 'running' } }, { card: { path: ['status'], equals: 'timeout' } }] }
            : { card: { path: ['status'], equals: 'running' } }),
          ...membershipFilter,
        },
        data: silent ? {
          deletedAt: new Date(finishedAt),
          updatedAt: new Date(finishedAt),
        } : {
          content: trimmed || (status === 'completed' ? '' : `Agent turn ${status}`),
          adapterMeta: mergedMeta === null || mergedMeta === undefined ? Prisma.DbNull : (mergedMeta as unknown as Prisma.InputJsonValue),
          ...(attachments ? { attachments: attachments as unknown as Prisma.InputJsonValue } : {}),
          ...(steeredSettlement.repositionedCreatedAt ? { createdAt: steeredSettlement.repositionedCreatedAt } : {}),
          updatedAt: new Date(finishedAt),
          card: {
            title: row.card!.title || row.senderAgentId, status,
            ...(row.card!.parallel ? { parallel: true } : {}),
            ...(row.card!.triggerMessageId ? { triggerMessageId: row.card!.triggerMessageId } : {}),
            ...(row.card!.attachmentSourceId ? { attachmentSourceId: row.card!.attachmentSourceId } : {}),
            startedAt: row.card!.startedAt ?? row.createdAt.getTime(), finishedAt,
            summary: status === 'completed' ? 'Agent turn completed (gateway)' : content || status,
            ...(status === 'timeout' ? { timedOutBy: timedOutBy ?? 'agent' } : {}),
            ...(progress ? { progress } : {}),
            ...(cleanUsage ? { usage: cleanUsage } : row.card!.usage ? { usage: row.card!.usage } : {}),
          } as unknown as Prisma.InputJsonValue,
        },
      });
      const settled = updatedRows[0] as unknown as MessageRow | undefined;
      if (!settled) return { settled, schedule: null };
      const schedule = await this.scheduleSettlement.settleRunInTransaction(tx, {
        turnId: row.id, status, messageId: silent ? null : row.id,
        ...(status !== 'completed' ? { error: trimmed || `Agent turn ${status}` } : {}),
        finishedAt: new Date(finishedAt),
      });
      return { settled, schedule };
    }, SETTLEMENT_TX_OPTIONS);
    const settled = result.settled;
    if (!settled) return undefined;
    const settledAdapter = (settled.adapterMeta as Record<string, unknown> | null)?.adapter ?? (settled.botmuxSessionId ? 'botmux' : undefined);
    this.serverLogger?.logAgentTurnFinished({
      turnId: settled.id, status, durationMs: finishedAt - (row.card.startedAt ?? row.createdAt.getTime()),
      adapterType: typeof settledAdapter === 'string' ? settledAdapter : undefined,
      botId: settled.senderAgentId ?? undefined, channelId: settled.channelId,
      ...ServerLoggerService.extractTurnTelemetryFields(settled.adapterMeta),
    });
    this.logTurnAbsorbed(absorbMeta, settled.id, settled.senderAgentId ?? undefined, settled.channelId, settled.threadId);
    await this.scheduleSettlement.emitUpdated(result.schedule);
    if (settled.senderAgentId) this.gatewayAdapter.clearActiveTurn?.(settled.senderAgentId, settled.id);
    await this.gatewayAdapter.removeTurnPermissions(settled.id);

    let settledMessage: (ReturnType<MessageMapper['formatMessageRow']> & { justCompleted: true }) | undefined;
    if (silent) {
      if (!isSilentTurn || recoveringTimeout) {
        await this.broadcast.broadcastChannel(
          { type: 'message.deleted', payload: { id: settled.id, channelId: settled.channelId, threadId: settled.threadId || undefined } },
          settled.channelId,
        );
      }
    } else {
      const reactions = (await this.messageMapper.getReactionsForMessages([settled.id])).get(settled.id) || [];
      settledMessage = { ...this.messageMapper.formatMessageRow(settled, 0, reactions), justCompleted: true };
      await this.broadcast.broadcastChannel({ type: 'message.updated', payload: settledMessage }, settled.channelId);
      if (status !== 'interrupted') await this.emitTurnSettledMessage(settled, status);
    }
    if (absorbMeta) {
      await this.getSteeredTracker().handleAbsorbedTurnReaction({
        absorbMode: absorbMeta.absorbMode, hostTurnId: absorbMeta.absorbedByTurnId,
        triggerMessageId: row.card.triggerMessageId, channelId: settled.channelId, threadId: settled.threadId,
        botId: settled.senderAgentId!, useAsyncPush: false,
        hostActiveInMemory: this.isHostActiveInMemory(absorbMeta.absorbedByTurnId, settled.channelId, settled.senderAgentId!),
      });
    } else {
      await this.turnReactions.settleTurnReaction({
        messageId: row.card.triggerMessageId, channel: settled.channelId, botId: settled.senderAgentId!, status, useAsyncPush: false,
      });
    }
    if (!silent) {
      await this.getSteeredTracker().finalizeHostSteeredSettlement({
        hostTurnId: settled.id, channel: settled.channelId, channelId: settled.channelId,
        botId: settled.senderAgentId!, status, useAsyncPush: false, settlement: steeredSettlement,
      });
    }

    // Only serial Botmux turns can coalesce earlier overlapping placeholders into one reply.
    if (status === 'completed' && settled.senderAgentId && settledAdapter === 'botmux' && !row.card?.parallel) {
      const pendingSchedules = await this.prisma.agentScheduleRun.findMany({
        where: { status: 'running', turnId: { not: null }, schedule: { channelId: settled.channelId, threadId: settled.threadId ?? null, botId: settled.senderAgentId } },
        select: { turnId: true },
      });
      const excludedIds = [settled.id, ...pendingSchedules.map((run) => run.turnId!)];
      const runningCandidates = (await this.prisma.message.findMany({
        where: { channelId: settled.channelId, threadId: settled.threadId ?? null, senderAgentId: settled.senderAgentId, id: { notIn: excludedIds }, createdAt: { lte: settled.createdAt }, deletedAt: null, card: { path: ['status'], equals: 'running' } },
      })) as unknown as MessageRow[];
      const staleIds = runningCandidates
        .filter((c) => !c.card?.parallel && (((c.adapterMeta as Record<string, unknown> | null)?.adapter ?? (c.botmuxSessionId ? 'botmux' : undefined)) === 'botmux'))
        .map((c) => c.id);
      const stalePlaceholders = staleIds.length > 0
        ? ((await this.prisma.message.updateManyAndReturn({
            where: { id: { in: staleIds }, deletedAt: null, card: { path: ['status'], equals: 'running' } },
            data: { deletedAt: new Date(finishedAt), updatedAt: new Date(finishedAt) },
          })) as unknown as MessageRow[])
        : [];
      for (const stale of stalePlaceholders) {
        await this.gatewayAdapter.removeTurnPermissions(stale.id);
        await this.broadcast.broadcastChannel(
          { type: 'message.deleted', payload: { id: stale.id, channelId: stale.channelId, threadId: stale.threadId || undefined } },
          stale.channelId,
        );
        await this.turnReactions.settleTurnReaction({ messageId: stale.card?.triggerMessageId, channel: stale.channelId, botId: stale.senderAgentId!, status, useAsyncPush: false });
      }
    }

    if (silent) return null;
    if (settledMessage) return settledMessage;
    const reactions = (await this.messageMapper.getReactionsForMessages([settled.id])).get(settled.id) || [];
    return { ...this.messageMapper.formatMessageRow(settled, 0, reactions), justCompleted: true };
  }

  private logTurnAbsorbed(
    absorbMeta: ReturnType<typeof extractAbsorbMeta>, turnId: string,
    botId: string | undefined, channelId: string, threadId?: string | null,
  ): void {
    if (!absorbMeta) return;
    this.serverLogger?.info('Agent turn absorbed', {
      event: 'turn_absorbed', turn_id: turnId, absorbed_by_turn_id: absorbMeta.absorbedByTurnId,
      absorb_mode: absorbMeta.absorbMode, ...(botId ? { bot_id: botId } : {}), channel_id: channelId,
      ...(threadId ? { thread_id: threadId } : {}),
    });
  }

  private async emitTurnSettledMessage(saved: MessageRow, status: BotTurnCompletion['status']): Promise<void> {
    const hasContent = Boolean(saved.content.trim());
    const hasAttachments = Array.isArray(saved.attachments) && saved.attachments.length > 0;
    if (!saved.senderAgentId || (!hasContent && !hasAttachments)) return;
    const channelRow = await this.prisma.channel.findUnique({ where: { id: saved.channelId } });
    if (!channelRow || channelRow.archived) return;
    this.events.emit(
      EventNames.MessageCreated,
      new MessageCreatedEvent(channelRow, saved, this.messageMapper.formatMessageRow(saved), {
        dispatchAgents: status === 'completed' && hasContent, notifyMobile: false, broadcast: false,
      }),
    );
  }
}
