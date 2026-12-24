import {
  BadRequestException, ConflictException, ForbiddenException,
  Inject, Injectable, InternalServerErrorException, NotFoundException, Optional,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  Prisma,
  type ChatPrismaClient,
  type MessageCardData,
} from '@bubai/db';
import {
  finalizeProgressSnapshot,
  mergeProgressSnapshots,
  normalizeProgressSnapshot,
} from '@bubx/bot-adapters/progress';
import type { BotAuthResult } from '../../../auth/auth.service.js';
import { PRISMA_CLIENT } from '../../../common/constants/injection-tokens.js';
import { SETTLEMENT_TX_OPTIONS, UUID_REGEX } from '../../../common/constants/patterns.js';
import { AttachmentUrlPolicy } from '../../../common/security/attachment-url.policy.js';
import { AppConfigService } from '../../../config/app-config.service.js';
import {
  MessageCreatedEvent,
  type ChannelRow,
  type MessageRow,
} from '../../../common/events/domain-events.js';
import { EventNames } from '../../../common/events/event-names.js';
import { BroadcastService } from '../../../realtime/broadcast.service.js';
import { AgentDispatcherService } from '../../agents/adapters/agent-dispatcher.service.js';
import { BotGatewayAdapter } from '../../agents/adapters/bot-gateway.adapter.js';
import { AgentMentionPolicy } from '../../agents/policies/agent-mention.policy.js';
import { AgentScheduleSettlementService } from '../../agents/services/agent-schedule-settlement.service.js';
import { TurnContextBuilderService } from '../../agents/services/turn-context-builder.service.js';
import { TurnReactionsService } from '../../agents/services/turn-reactions.service.js';
import {
  TurnSettlementService,
  type BotTurnTerminalStatus,
} from '../../agents/services/turn-settlement.service.js';
import { TurnStateService } from '../../agents/services/turn-state.service.js';
import { ChannelAccessPolicy } from '../../channels/policies/channel-access.policy.js';
import { MessageMapper } from '../../messages/mappers/message.mapper.js';
import type { BotCompleteTurnDto, BotPatchMessageDto } from '../dto/bot-api.dto.js';

const BOT_TURN_TERMINAL_STATUSES: readonly BotTurnTerminalStatus[] = [
  'completed', 'failed', 'interrupted', 'timeout', 'dispatch_failed',
];

@Injectable()
export class BotTurnUpdatesService {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    private readonly events: EventEmitter2,
    private readonly broadcast: BroadcastService,
    private readonly channelAccess: ChannelAccessPolicy,
    private readonly messageMapper: MessageMapper,
    private readonly mentionPolicy: AgentMentionPolicy,
    private readonly turnReactions: TurnReactionsService,
    private readonly turnState: TurnStateService,
    private readonly turnSettlement: TurnSettlementService,
    private readonly scheduleSettlement: AgentScheduleSettlementService,
    private readonly contextBuilder: TurnContextBuilderService,
    private readonly dispatcher: AgentDispatcherService,
    @Optional() private readonly gatewayAdapter?: BotGatewayAdapter,
    @Optional() private readonly config?: AppConfigService,
    @Optional() private readonly attachmentUrlPolicy?: AttachmentUrlPolicy,
  ) {}

  private async resolveAsyncOrMessageTurn(turnId: string, includeSettled = false): Promise<{
    activeTurn?: Awaited<ReturnType<TurnStateService['findAsyncTurn']>>;
    messageRow?: MessageRow | null;
  }> {
    if (typeof this.turnState.getActiveTurn === 'function' && typeof this.turnState.loadPersistedAsyncTurn === 'function') {
      const inMemory = this.turnState.getActiveTurn(turnId);
      if (inMemory) return { activeTurn: inMemory };
      const [persisted, messageRow] = await Promise.all([
        this.turnState.loadPersistedAsyncTurn(turnId, includeSettled),
        this.prisma.message.findFirst({ where: { id: turnId, deletedAt: null } }) as unknown as Promise<MessageRow | null>,
      ]);
      return persisted ? { activeTurn: persisted, messageRow } : { messageRow };
    }
    const activeTurn = await this.turnState.findAsyncTurn(turnId, includeSettled);
    if (activeTurn) return { activeTurn };
    const messageRow = (await this.prisma.message.findFirst({ where: { id: turnId, deletedAt: null } })) as unknown as MessageRow | null;
    return { messageRow };
  }

  private async assertBotCanMutateTurn(botAuth: BotAuthResult, channelId: string, ownerBotId: string): Promise<void> {
    if (
      botAuth.method === 'bot-key' &&
      (ownerBotId !== botAuth.botUserId || !(await this.channelAccess.isBotChannelMember(channelId, ownerBotId)))
    ) {
      throw new ForbiddenException('Forbidden: message belongs to another agent');
    }
  }

  async getTurnHistory(botAuth: BotAuthResult, messageId: string) {
    const trimmedId = messageId?.trim();
    if (!trimmedId) throw new BadRequestException('messageId is required');
    const { activeTurn, messageRow } = await this.resolveAsyncOrMessageTurn(trimmedId);
    let target: { botId: string; channelId: string; threadId?: string | null; excludeMessageId?: string; excludeTurnId: string };
    if (activeTurn) {
      target = {
        botId: activeTurn.botId, channelId: activeTurn.channelId, threadId: activeTurn.threadId,
        excludeMessageId: activeTurn.triggerMessageId, excludeTurnId: activeTurn.turnId,
      };
    } else {
      if (!messageRow) throw new NotFoundException('Message not found');
      if (!messageRow.senderAgentId) throw new ForbiddenException('Forbidden: bots cannot inspect human messages');
      target = {
        botId: messageRow.senderAgentId, channelId: messageRow.channelId, threadId: messageRow.threadId,
        excludeMessageId: messageRow.card?.triggerMessageId ?? messageRow.agentRequestId ?? undefined, excludeTurnId: messageRow.id,
      };
    }
    await this.assertBotCanMutateTurn(botAuth, target.channelId, target.botId);
    const channelOrgId = await this.channelAccess.getChannelOrgId(target.channelId);
    const history = await this.contextBuilder.buildHistoryForTurn({
      ...target,
      knownAgents: await this.dispatcher.listAgents(channelOrgId),
    });
    return { ok: true, history };
  }

  async pushProgress(botAuth: BotAuthResult, messageId: string, body: Record<string, unknown> | null) {
    const trimmedId = messageId?.trim();
    if (!trimmedId) throw new BadRequestException('messageId is required');
    const isHeartbeat = body?.heartbeat === true;
    const shouldMerge = body?.merge === true;
    const rawProgress = body && 'progress' in body ? body.progress : body;
    const normalized = normalizeProgressSnapshot(rawProgress);
    if (!normalized && !isHeartbeat) {
      throw new BadRequestException('Invalid progress payload: expected { activeLabel?, toolCount, steps[] }');
    }

    const { activeTurn, messageRow } = await this.resolveAsyncOrMessageTurn(trimmedId);
    if (activeTurn) {
      await this.assertBotCanMutateTurn(botAuth, activeTurn.channelId, activeTurn.botId);
      if (!normalized) {
        await this.turnState.touchActiveTurn(activeTurn);
        return { ok: true, updated: false, heartbeat: true };
      }
      const nextProgress = shouldMerge ? mergeProgressSnapshots(activeTurn.progress, normalized) : normalized;
      const working = await this.turnState.applyActiveTurnProgress(activeTurn, nextProgress);
      return { ok: true, updated: Boolean(working), working };
    }

    const row = messageRow;
    if (!row) throw new NotFoundException('Message not found');
    if (!row.senderAgentId) throw new ForbiddenException('Forbidden: bots cannot update human messages');
    await this.assertBotCanMutateTurn(botAuth, row.channelId, row.senderAgentId);
    if (!row.card || row.card.status !== 'running') throw new ConflictException('Message is not in running state');

    if (!normalized) {
      await this.turnState.touchRunningTurn(row.id);
      return { ok: true, updated: false, heartbeat: true };
    }

    const nextProgress = shouldMerge ? mergeProgressSnapshots(row.card.progress, normalized) : normalized;
    let formattedMessage: ReturnType<MessageMapper['formatMessageRow']> | undefined;
    const updated = await this.turnState.applyMessageProgress(row, nextProgress, {
      onFormatted: (formatted) => { formattedMessage = formatted; },
    });
    const effective = updated ?? row;
    const message = formattedMessage ?? this.messageMapper.formatMessageRow(
      effective, 0, (await this.messageMapper.getReactionsForMessages([effective.id])).get(effective.id) || [],
    );
    return { ok: true, updated: Boolean(updated), message };
  }

  async completeTurn(botAuth: BotAuthResult, messageId: string, body: BotCompleteTurnDto) {
    if (!UUID_REGEX.test(messageId)) {
      throw new BadRequestException('Invalid message ID');
    }
    if (body.attachments !== undefined) {
      (this.attachmentUrlPolicy ?? new AttachmentUrlPolicy(this.config)).assertAllSafe(body.attachments);
    }

    const requireChannelMembership = botAuth.method === 'bot-key';
    const { activeTurn, messageRow } = await this.resolveAsyncOrMessageTurn(messageId, true);
    if (activeTurn) {
      if (requireChannelMembership && activeTurn.botId !== botAuth.botUserId) {
        throw new ForbiddenException('Forbidden: message belongs to another agent');
      }
      const outcome = await this.turnSettlement.completeActiveWorkingTurn(
        activeTurn,
        {
          content: body.content,
          status: body.status,
          attachments: body.attachments,
          adapterMeta: body.adapterMeta,
          usage: body.usage,
        },
        { requireChannelMembership },
      );
      if ('forbidden' in outcome) throw new ForbiddenException('Forbidden: agent is not a member of this channel');
      return { ok: true, settled: outcome.settled, messageId: outcome.message?.id ?? messageId, message: outcome.message };
    }

    const row = messageRow !== undefined ? (messageRow ?? undefined) : await this.turnState.findBotTurnMessage(messageId);
    if (!row) throw new NotFoundException('Message not found');
    if (!row.senderAgentId) throw new ForbiddenException('Forbidden: bots cannot update human messages');
    if (requireChannelMembership && row.senderAgentId !== botAuth.botUserId) {
      throw new ForbiddenException('Forbidden: message belongs to another agent');
    }

    const message = await this.turnSettlement.settleBotTurn(
      row,
      { content: body.content, status: body.status, attachments: body.attachments, adapterMeta: body.adapterMeta, usage: body.usage },
      { requireChannelMembership },
    );
    if (message !== undefined) {
      return { ok: true, settled: true, messageId: message?.id ?? messageId, message };
    }

    const effective = row.card?.status === 'running' ? await this.turnState.findBotTurnMessage(messageId) : row;
    if (!effective) throw new NotFoundException('Message not found');
    if (requireChannelMembership && !(await this.channelAccess.isBotChannelMember(row.channelId, row.senderAgentId))) {
      throw new ForbiddenException('Forbidden: agent is not a member of this channel');
    }
    if (!BOT_TURN_TERMINAL_STATUSES.some((value) => value === effective.card?.status)) {
      throw new ConflictException('Message is not an active or settled turn');
    }
    const reactions = (await this.messageMapper.getReactionsForMessages([effective.id])).get(effective.id) || [];
    return { ok: true, settled: false, messageId: effective.id, message: this.messageMapper.formatMessageRow(effective, 0, reactions) };
  }

  async patchMessage(botAuth: BotAuthResult, messageId: string, body: BotPatchMessageDto) {
    const trimmedId = messageId?.trim();
    if (!trimmedId) throw new BadRequestException('messageId is required');
    if (body.attachments !== undefined) {
      (this.attachmentUrlPolicy ?? new AttachmentUrlPolicy(this.config)).assertAllSafe(body.attachments);
    }
    const row = (await this.prisma.message.findFirst({
      where: { id: trimmedId, deletedAt: null },
    })) as unknown as MessageRow | null;
    if (!row) throw new NotFoundException('Message not found');
    if (!row.senderAgentId) {
      throw new ForbiddenException('Forbidden: bots cannot update human messages');
    }
    if (
      botAuth.method === 'bot-key' &&
      (row.senderAgentId !== botAuth.botUserId ||
        !(await this.channelAccess.isBotChannelMember(row.channelId, row.senderAgentId)))
    ) {
      throw new ForbiddenException('Forbidden: message belongs to another agent');
    }

    const nextStatus = body.status ?? row.card?.status ?? 'running';
    const rawNormalizedProgress = body.progress ? normalizeProgressSnapshot(body.progress) : undefined;
    const normalizedProgress = rawNormalizedProgress
      ? { ...rawNormalizedProgress, updatedAt: Math.max(Date.now(), row.card?.progress?.updatedAt ?? 0) }
      : undefined;
    const isTerminal =
      nextStatus === 'completed' ||
      nextStatus === 'failed' ||
      nextStatus === 'interrupted' ||
      nextStatus === 'timeout' ||
      nextStatus === 'dispatch_failed';
    const effectiveProgress = isTerminal
      ? finalizeProgressSnapshot(
          normalizedProgress ?? row.card?.progress,
          nextStatus === 'completed'
            ? 'completed'
            : nextStatus === 'interrupted'
              ? 'cancelled'
              : 'failed',
        )
      : (normalizedProgress ?? row.card?.progress);

    const nextCard: MessageCardData | null = row.card
      ? {
          ...row.card,
          status: nextStatus,
          ...(body.summary !== undefined ? { summary: body.summary } : {}),
          ...(isTerminal ? { finishedAt: row.card.finishedAt ?? Date.now() } : {}),
          ...(effectiveProgress ? { progress: effectiveProgress } : {}),
        }
      : null;

    const transitioningCardToCompleted = Boolean(
      row.card && row.card.status !== 'completed' && nextStatus === 'completed',
    );
    const nextAdapterMeta =
      body.adapterMeta !== undefined
        ? this.mentionPolicy.mergeAgentMentionHop(body.adapterMeta, row.adapterMeta)
        : undefined;
    const now = new Date();
    const result = await this.prisma.$transaction(async (tx) => {
      const scheduledRun = await tx.agentScheduleRun.findFirst({
        where: { turnId: trimmedId },
        select: { id: true },
      });
      let updated: MessageRow | null = null;
      if (scheduledRun) {
        const updatedRows = await tx.message.updateManyAndReturn({
          // A stale progress or terminal PATCH cannot overwrite the callback
          // that won the running -> terminal transition in another request.
          where: {
            id: trimmedId,
            deletedAt: null,
            card: { path: ['status'], equals: row.card?.status ?? Prisma.AnyNull },
          },
          data: {
            ...(body.content !== undefined ? { content: body.content } : {}),
            ...(body.attachments !== undefined
              ? { attachments: body.attachments as unknown as Prisma.InputJsonValue }
              : {}),
            ...(nextAdapterMeta !== undefined
              ? { adapterMeta: (nextAdapterMeta ?? Prisma.DbNull) as unknown as Prisma.InputJsonValue }
              : {}),
            ...(row.card?.status === 'running' && nextCard
              ? { card: nextCard as unknown as Prisma.InputJsonValue }
              : {}),
            updatedAt: now,
          },
        });
        updated = (updatedRows[0] as unknown as MessageRow | undefined) ?? null;
      } else if (transitioningCardToCompleted) {
        const updatedRows = await tx.$queryRaw<MessageRow[]>(Prisma.sql`
          UPDATE messages
          SET
            content = COALESCE(${body.content ?? null}, content),
            attachments = COALESCE(${body.attachments !== undefined ? JSON.stringify(body.attachments) : null}::jsonb, attachments),
            adapter_meta = COALESCE(${nextAdapterMeta !== undefined ? JSON.stringify(nextAdapterMeta) : null}::jsonb, adapter_meta),
            card = COALESCE(${nextCard ? JSON.stringify(nextCard) : null}::jsonb, card),
            updated_at = ${now}
          WHERE id = ${trimmedId}::uuid
            AND COALESCE(card->>'status', '') <> 'completed'
          RETURNING
            id, channel_id AS "channelId", thread_id AS "threadId", reply_to_id AS "replyToId",
            agent_request_id AS "agentRequestId", sender_user_id AS "senderUserId",
            sender_agent_id AS "senderAgentId", content, card, attachments,
            botmux_session_id AS "botmuxSessionId", adapter_meta AS "adapterMeta",
            created_at AS "createdAt", updated_at AS "updatedAt", deleted_at AS "deletedAt"
        `);
        updated = updatedRows[0] ?? null;
      } else {
        updated = (await tx.message.update({
          where: { id: trimmedId },
          data: {
            ...(body.content !== undefined ? { content: body.content } : {}),
            ...(body.attachments !== undefined
              ? { attachments: body.attachments as unknown as Prisma.InputJsonValue }
              : {}),
            ...(nextAdapterMeta !== undefined
              ? { adapterMeta: (nextAdapterMeta ?? Prisma.DbNull) as unknown as Prisma.InputJsonValue }
              : {}),
            ...(nextCard ? { card: nextCard as unknown as Prisma.InputJsonValue } : {}),
            updatedAt: now,
          },
        })) as unknown as MessageRow;
      }
      const schedule = updated && isTerminal
        ? await this.scheduleSettlement.settleRunInTransaction(tx, {
            turnId: updated.id,
            status: nextStatus,
            messageId: updated.id,
            ...(nextStatus !== 'completed'
              ? { error: updated.content || body.summary || `Agent turn ${nextStatus}` }
              : {}),
            finishedAt: new Date(nextCard?.finishedAt ?? now),
          })
        : null;
      return { updated, schedule, scheduled: Boolean(scheduledRun) };
    }, SETTLEMENT_TX_OPTIONS);
    const updated = result.updated;
    await this.scheduleSettlement.emitUpdated(result.schedule);

    if (!updated) {
      if (result.scheduled || transitioningCardToCompleted) {
        const latest = await this.turnState.findBotTurnMessage(trimmedId);
        if (latest) {
          const reactions = (await this.messageMapper.getReactionsForMessages([latest.id])).get(latest.id) || [];
          return { ok: true, message: this.messageMapper.formatMessageRow(latest, 0, reactions) };
        }
      }
      throw new InternalServerErrorException('Message update failed');
    }

    if (isTerminal) {
      await (this.gatewayAdapter ?? this.dispatcher.gateway)?.removeTurnPermissions(updated.id);
    }
    const reactions = (await this.messageMapper.getReactionsForMessages([updated.id])).get(updated.id) || [];
    const dto = {
      ...this.messageMapper.formatMessageRow(updated, 0, reactions),
      ...(isTerminal ? { justCompleted: true } : {}),
    };
    await this.broadcast.broadcastChannel({ type: 'message.updated', payload: dto }, updated.channelId);
    if (row.card?.status === 'running' && isTerminal && updated.senderAgentId) {
      await this.turnReactions.settleTurnReaction({
        messageId: row.card.triggerMessageId,
        channel: updated.channelId,
        botId: updated.senderAgentId,
        status: nextStatus,
        useAsyncPush: false,
      });
    }
    if (transitioningCardToCompleted && (!result.scheduled || row.card?.status === 'running')) {
      const ch = (await this.prisma.channel.findUnique({
        where: { id: updated.channelId },
      })) as ChannelRow | null;
      if (ch && !ch.archived) {
        this.events.emit(
          EventNames.MessageCreated,
          new MessageCreatedEvent(ch, updated, dto, { dispatchAgents: true, notifyMobile: false, broadcast: false }),
        );
      }
    }
    return { ok: true, message: dto };
  }
}
