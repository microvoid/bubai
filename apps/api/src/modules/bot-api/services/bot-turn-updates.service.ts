import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  and,
  channels,
  eq,
  isNull,
  messages,
  sql,
  type ChatDb,
  type MessageCardData,
} from '@buzz-botmux/db';
import { finalizeProgressSnapshot, normalizeProgressSnapshot } from '@bubx/bot-adapters/progress';
import type { BotAuthResult } from '../../../auth/auth.service.js';
import { DRIZZLE_DB } from '../../../common/constants/injection-tokens.js';
import { UUID_REGEX } from '../../../common/constants/patterns.js';
import { MessageCreatedEvent } from '../../../common/events/domain-events.js';
import { EventNames } from '../../../common/events/event-names.js';
import { BroadcastService } from '../../../realtime/broadcast.service.js';
import { AgentMentionPolicy } from '../../agents/policies/agent-mention.policy.js';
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
  'completed',
  'failed',
  'interrupted',
  'timeout',
];

@Injectable()
export class BotTurnUpdatesService {
  constructor(
    @Inject(DRIZZLE_DB) private readonly db: ChatDb,
    private readonly events: EventEmitter2,
    private readonly broadcast: BroadcastService,
    private readonly channelAccess: ChannelAccessPolicy,
    private readonly messageMapper: MessageMapper,
    private readonly mentionPolicy: AgentMentionPolicy,
    private readonly turnReactions: TurnReactionsService,
    private readonly turnState: TurnStateService,
    private readonly turnSettlement: TurnSettlementService,
  ) {}

  async pushProgress(botAuth: BotAuthResult, messageId: string, body: Record<string, unknown> | null) {
    const trimmedId = messageId?.trim();
    if (!trimmedId) throw new BadRequestException('messageId is required');
    const rawProgress = body && 'progress' in body ? body.progress : body;
    const normalized = normalizeProgressSnapshot(rawProgress);
    if (!normalized) {
      throw new BadRequestException(
        'Invalid progress payload: expected { activeLabel?, toolCount, steps[] }',
      );
    }

    const activeTurn = this.turnState.getActiveTurn(trimmedId);
    if (activeTurn) {
      if (
        botAuth.method === 'bot-key' &&
        (activeTurn.botId !== botAuth.botUserId ||
          !(await this.channelAccess.isBotChannelMember(activeTurn.channelId, activeTurn.botId)))
      ) {
        throw new ForbiddenException('Forbidden: message belongs to another agent');
      }
      const working = await this.turnState.applyActiveTurnProgress(activeTurn, normalized);
      return { ok: true, updated: Boolean(working), working };
    }

    const [row] = await this.db
      .select()
      .from(messages)
      .where(and(eq(messages.id, trimmedId), isNull(messages.deletedAt)))
      .limit(1);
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
    if (!row.card || row.card.status !== 'running') {
      throw new ConflictException('Message is not in running state');
    }

    const updated = await this.turnState.applyMessageProgress(row, normalized);
    const effective = updated ?? row;
    const reactions = (await this.messageMapper.getReactionsForMessages([effective.id])).get(effective.id) || [];
    return {
      ok: true,
      updated: Boolean(updated),
      message: this.messageMapper.formatMessageRow(effective, 0, reactions),
    };
  }

  async completeTurn(botAuth: BotAuthResult, messageId: string, body: BotCompleteTurnDto) {
    if (!UUID_REGEX.test(messageId)) {
      throw new BadRequestException('Invalid message ID');
    }
    if (
      body.attachments !== undefined &&
      !body.attachments.every(
        (a) => /^https?:\/\//i.test(a.url) || a.url.startsWith('/api/uploads/'),
      )
    ) {
      throw new BadRequestException('Invalid attachments');
    }

    const requireChannelMembership = botAuth.method === 'bot-key';
    const activeTurn = await this.turnState.findAsyncTurn(messageId, true);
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
        },
        { requireChannelMembership },
      );
      if ('forbidden' in outcome) {
        throw new ForbiddenException('Forbidden: agent is not a member of this channel');
      }
      return { ok: true, settled: outcome.settled, message: outcome.message };
    }

    const row = await this.turnState.findBotTurnMessage(messageId);
    if (!row) throw new NotFoundException('Message not found');
    if (!row.senderAgentId) {
      throw new ForbiddenException('Forbidden: bots cannot update human messages');
    }
    if (requireChannelMembership && row.senderAgentId !== botAuth.botUserId) {
      throw new ForbiddenException('Forbidden: message belongs to another agent');
    }

    const message = await this.turnSettlement.settleBotTurn(
      row,
      {
        content: body.content,
        status: body.status,
        attachments: body.attachments,
        adapterMeta: body.adapterMeta,
      },
      { requireChannelMembership },
    );
    if (message !== undefined) {
      return { ok: true, settled: true, message };
    }

    const effective = row.card?.status === 'running' ? await this.turnState.findBotTurnMessage(messageId) : row;
    if (!effective) throw new NotFoundException('Message not found');
    if (
      requireChannelMembership &&
      !(await this.channelAccess.isBotChannelMember(row.channelId, row.senderAgentId))
    ) {
      throw new ForbiddenException('Forbidden: agent is not a member of this channel');
    }
    if (!BOT_TURN_TERMINAL_STATUSES.some((value) => value === effective.card?.status)) {
      throw new ConflictException('Message is not an active or settled turn');
    }
    const reactions = (await this.messageMapper.getReactionsForMessages([effective.id])).get(effective.id) || [];
    return {
      ok: true,
      settled: false,
      message: this.messageMapper.formatMessageRow(effective, 0, reactions),
    };
  }

  async patchMessage(botAuth: BotAuthResult, messageId: string, body: BotPatchMessageDto) {
    const trimmedId = messageId?.trim();
    if (!trimmedId) throw new BadRequestException('messageId is required');
    const [row] = await this.db
      .select()
      .from(messages)
      .where(and(eq(messages.id, trimmedId), isNull(messages.deletedAt)))
      .limit(1);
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
    const normalizedProgress = body.progress ? normalizeProgressSnapshot(body.progress) : undefined;
    const isTerminal =
      nextStatus === 'completed' ||
      nextStatus === 'failed' ||
      nextStatus === 'interrupted' ||
      nextStatus === 'timeout' ||
      nextStatus === 'dispatch_failed';
    const effectiveProgress = isTerminal
      ? finalizeProgressSnapshot(
          normalizedProgress ?? row.card?.progress,
          nextStatus === 'completed' ? 'completed' : 'failed',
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
    const [updated] = await this.db
      .update(messages)
      .set({
        ...(body.content !== undefined ? { content: body.content } : {}),
        ...(body.attachments !== undefined ? { attachments: body.attachments } : {}),
        ...(body.adapterMeta !== undefined
          ? { adapterMeta: this.mentionPolicy.mergeAgentMentionHop(body.adapterMeta, row.adapterMeta) }
          : {}),
        ...(nextCard ? { card: nextCard } : {}),
        updatedAt: new Date(),
      })
      .where(
        transitioningCardToCompleted
          ? and(eq(messages.id, trimmedId), sql`coalesce(${messages.card}->>'status', '') != 'completed'`)
          : eq(messages.id, trimmedId),
      )
      .returning();

    if (!updated) {
      if (transitioningCardToCompleted) {
        const latest = await this.turnState.findBotTurnMessage(trimmedId);
        if (latest) {
          const reactions = (await this.messageMapper.getReactionsForMessages([latest.id])).get(latest.id) || [];
          return { ok: true, message: this.messageMapper.formatMessageRow(latest, 0, reactions) };
        }
      }
      throw new InternalServerErrorException('Message update failed');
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
    if (transitioningCardToCompleted) {
      const [ch] = await this.db.select().from(channels).where(eq(channels.id, updated.channelId)).limit(1);
      if (ch && !ch.archived) {
        this.events.emit(
          EventNames.MessageCreated,
          new MessageCreatedEvent(ch, updated, dto, { dispatchAgents: true, notifyMobile: false }),
        );
      }
    }
    return { ok: true, message: dto };
  }
}
