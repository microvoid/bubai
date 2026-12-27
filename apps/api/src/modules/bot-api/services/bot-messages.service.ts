import {
  BadRequestException, ForbiddenException, Inject, Injectable,
  NotFoundException, Optional, UnauthorizedException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Prisma, type ChatPrismaClient } from '@bubai/db';
import { finalizeProgressSnapshot } from '@bubx/bot-adapters/progress';
import { AuthService, type BotAuthResult } from '../../../auth/auth.service.js';
import { PRISMA_CLIENT } from '../../../common/constants/injection-tokens.js';
import { SETTLEMENT_TX_OPTIONS, UUID_REGEX } from '../../../common/constants/patterns.js';
import { AttachmentUrlPolicy } from '../../../common/security/attachment-url.policy.js';
import {
  MessageCreatedEvent,
  type ChannelRow,
  type MessageRow,
} from '../../../common/events/domain-events.js';
import { EventNames } from '../../../common/events/event-names.js';
import { AppConfigService } from '../../../config/app-config.service.js';
import { BroadcastService } from '../../../realtime/broadcast.service.js';
import { AgentDispatcherService } from '../../agents/adapters/agent-dispatcher.service.js';
import { BotGatewayAdapter } from '../../agents/adapters/bot-gateway.adapter.js';
import { BotmuxAgentAdapter } from '../../agents/adapters/botmux-agent.adapter.js';
import { AgentMentionPolicy } from '../../agents/policies/agent-mention.policy.js';
import { AgentScheduleSettlementService } from '../../agents/services/agent-schedule-settlement.service.js';
import { SteeredTurnTrackerService } from '../../agents/services/steered-turn-tracker.service.js';
import { TurnReactionsService } from '../../agents/services/turn-reactions.service.js';
import { ChannelAccessPolicy } from '../../channels/policies/channel-access.policy.js';
import { MessageMapper } from '../../messages/mappers/message.mapper.js';
import type { BotPostMessageDto, BotReactionDto } from '../dto/bot-api.dto.js';
import { BotMessageReadService } from './bot-message-read.service.js';

const MESSAGE_SELECT_COLS = Prisma.sql`
  id, channel_id AS "channelId", thread_id AS "threadId", reply_to_id AS "replyToId",
  agent_request_id AS "agentRequestId", sender_user_id AS "senderUserId",
  sender_agent_id AS "senderAgentId", content, card, attachments,
  botmux_session_id AS "botmuxSessionId", adapter_meta AS "adapterMeta",
  created_at AS "createdAt", updated_at AS "updatedAt", deleted_at AS "deletedAt"
`;

@Injectable()
export class BotMessagesService {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    private readonly config: AppConfigService,
    private readonly events: EventEmitter2,
    private readonly broadcast: BroadcastService,
    private readonly channelAccess: ChannelAccessPolicy,
    private readonly messageMapper: MessageMapper,
    private readonly dispatcher: AgentDispatcherService,
    private readonly botmuxAdapter: BotmuxAgentAdapter,
    private readonly mentionPolicy: AgentMentionPolicy,
    private readonly turnReactions: TurnReactionsService,
    private readonly scheduleSettlement: AgentScheduleSettlementService,
    @Optional() private readonly gatewayAdapter?: BotGatewayAdapter,
    @Optional() private readonly attachmentUrlPolicy?: AttachmentUrlPolicy,
    @Optional() private readonly authService?: AuthService,
    @Optional() private readonly readService?: BotMessageReadService,
    @Optional() private readonly steeredTracker?: SteeredTurnTrackerService,
  ) {}

  private getReadService(): BotMessageReadService {
    return (
      this.readService ??
      new BotMessageReadService(this.prisma, this.config, this.channelAccess, this.messageMapper, this.dispatcher, this.authService)
    );
  }

  private matchAgentRef<T extends { id: string; externalId?: string | null; name: string; defaultName: string }>(
    agents: readonly T[],
    rawBotRef: string,
  ): T | undefined {
    const lower = rawBotRef.toLowerCase();
    return agents.find(
      (a) => a.id === rawBotRef || a.externalId === rawBotRef || a.name.toLowerCase() === lower || a.defaultName.toLowerCase() === lower,
    );
  }

  async postMessage(botAuth: BotAuthResult, body: BotPostMessageDto) {
    const rawBotRef = body.botId?.trim() || (botAuth.method === 'bot-key' ? botAuth.botUserId : undefined);
    const rawChannelId = body.channelId?.trim();
    const rawChannelName = body.channelName?.trim().replace(/^#/, '');
    const trimmed = (body.content || '').trim();
    const hasFiles = Array.isArray(body.attachments) && body.attachments.length > 0;

    if (!rawBotRef || (!rawChannelId && !rawChannelName)) {
      throw new BadRequestException('botId and channelId (or channelName) are required');
    }
    if (!trimmed && !hasFiles) {
      throw new BadRequestException('content or attachments required');
    }
    if (hasFiles) {
      (this.attachmentUrlPolicy ?? new AttachmentUrlPolicy(this.config)).assertAllSafe(body.attachments);
    }

    const channelRow = (rawChannelId
      ? await this.prisma.channel.findUnique({ where: { id: rawChannelId } })
      : await this.prisma.channel.findFirst({ where: { name: rawChannelName! } })) as ChannelRow | null;
    if (!channelRow) throw new NotFoundException('Channel not found');
    if (channelRow.archived || (channelRow.expiresAt && channelRow.expiresAt.getTime() <= Date.now())) {
      throw new BadRequestException('Channel is archived');
    }

    let knownAgents = await this.dispatcher.listAgents(channelRow.organizationId);
    if (knownAgents.length === 0 && this.botmuxAdapter.isEnabled()) {
      await this.dispatcher.syncBotmuxAgents();
      knownAgents = await this.dispatcher.listAgents(channelRow.organizationId);
    }
    const matchedAgent = this.matchAgentRef(knownAgents, rawBotRef);
    const botId = matchedAgent?.id || rawBotRef;
    if (botAuth.method === 'bot-key' && botAuth.botUserId && botId !== botAuth.botUserId) {
      throw new ForbiddenException('Forbidden: bot key does not match botId');
    }

    if (
      (botAuth.method === 'bot-key' || channelRow.visibility === 'private') &&
      !(await this.channelAccess.isBotChannelMember(channelRow.id, botId))
    ) {
      throw new ForbiddenException('Forbidden: agent is not a member of this channel');
    }

    const resolvedThreadId = body.threadId ? body.threadId.trim() : null;
    const rawReplyToId = body.replyToId ? body.replyToId.trim() : null;
    if (rawReplyToId && !UUID_REGEX.test(rawReplyToId)) {
      throw new BadRequestException('Invalid replyToId');
    }
    const resolvedReplyToId = rawReplyToId || null;
    if (resolvedReplyToId) {
      const replyTarget = await this.prisma.message.findFirst({
        where: { id: resolvedReplyToId, channelId: channelRow.id, deletedAt: null },
        select: { id: true },
      });
      if (!replyTarget) {
        throw new BadRequestException('The replied message is unavailable in this channel');
      }
    }
    const requestedMessageId = body.messageId ? body.messageId.trim() : null;
    const requestedSessionId = body.botmuxSessionId ? body.botmuxSessionId.trim() : null;

    const pendingPlaceholder =
      body.standalone === true
        ? undefined
        : (
            await this.prisma.$queryRaw<MessageRow[]>(Prisma.sql`
              SELECT ${MESSAGE_SELECT_COLS}
              FROM messages
              WHERE channel_id = ${channelRow.id}::uuid
                AND sender_agent_id = ${botId}
                AND deleted_at IS NULL
                AND card->>'status' = 'running'
                ${
                  requestedMessageId
                    ? Prisma.sql`AND id = ${requestedMessageId}::uuid`
                    : Prisma.sql`
                        AND COALESCE(adapter_meta->>'silent', 'false') <> 'true'
                        ${requestedSessionId ? Prisma.sql`AND botmux_session_id = ${requestedSessionId}` : Prisma.empty}
                        ${resolvedThreadId ? Prisma.sql`AND thread_id = ${resolvedThreadId}::uuid` : Prisma.sql`AND thread_id IS NULL`}
                      `
                }
              ORDER BY created_at DESC
              LIMIT 1
            `)
          )[0];

    if (pendingPlaceholder) {
      const isSilentPlaceholder = Boolean(
        (pendingPlaceholder.adapterMeta as Record<string, unknown> | null)?.silent,
      );
      const finishedAt = Date.now();
      if (isSilentPlaceholder) {
        const result = await this.prisma.$transaction(async (tx) => {
          const [settled] = await tx.$queryRaw<MessageRow[]>(Prisma.sql`
            UPDATE messages
            SET
              deleted_at = ${new Date(finishedAt)},
              updated_at = ${new Date(finishedAt)}
            WHERE id = ${pendingPlaceholder.id}::uuid
              AND deleted_at IS NULL
              AND card->>'status' = 'running'
            RETURNING ${MESSAGE_SELECT_COLS}
          `);
          const schedule = settled
            ? await this.scheduleSettlement.settleRunInTransaction(tx, {
                turnId: settled.id,
                status: 'completed',
                messageId: null,
                finishedAt: new Date(finishedAt),
              })
            : null;
          return { settled, schedule };
        }, SETTLEMENT_TX_OPTIONS);
        await this.scheduleSettlement.emitUpdated(result.schedule);

        if (result.settled) {
          await (this.gatewayAdapter ?? this.dispatcher.gateway)?.removeTurnPermissions(result.settled.id);
          await this.turnReactions.settleTurnReaction({
            messageId: pendingPlaceholder.card?.triggerMessageId,
            channel: channelRow,
            botId,
            status: 'completed',
            useAsyncPush: false,
          });
          return { status: 200, body: { message: null, settledPlaceholder: true } };
        }
        return { status: 200, body: { message: null, settledPlaceholder: false } };
      }

      const settledProgress = finalizeProgressSnapshot(pendingPlaceholder.card?.progress, 'completed');
      const startedAt = pendingPlaceholder.card?.startedAt ?? pendingPlaceholder.createdAt.getTime();
      const nextAttachments = hasFiles ? body.attachments! : pendingPlaceholder.attachments;
      const nextAdapterMeta = this.mentionPolicy.mergeAgentMentionHop(
        body.adapterMeta,
        pendingPlaceholder.adapterMeta,
      );
      const nextCard = {
        title: pendingPlaceholder.card?.title || matchedAgent?.name || botId,
        status: 'completed',
        ...(pendingPlaceholder.card?.parallel ? { parallel: true } : {}),
        ...(pendingPlaceholder.card?.triggerMessageId
          ? { triggerMessageId: pendingPlaceholder.card.triggerMessageId }
          : {}),
        ...(pendingPlaceholder.card?.attachmentSourceId
          ? { attachmentSourceId: pendingPlaceholder.card.attachmentSourceId }
          : {}),
        startedAt,
        finishedAt,
        summary: 'Agent turn completed (outbound reply)',
        ...(settledProgress ? { progress: settledProgress } : {}),
      };
      const steeredSettlement = this.steeredTracker
        ? await this.steeredTracker.resolveHostSteeredSettlement({
            hostTurnId: pendingPlaceholder.id, channelId: channelRow.id, threadId: pendingPlaceholder.threadId,
            botId, hostTriggerMessageId: pendingPlaceholder.card?.triggerMessageId,
            adapterMeta: body.adapterMeta, finishedAt, allowReposition: true,
          })
        : { consumedTriggerIds: [], unconsumedTriggerIds: [], repositionedCreatedAt: null };
      const result = await this.prisma.$transaction(async (tx) => {
        const [settled] = await tx.$queryRaw<MessageRow[]>(Prisma.sql`
          UPDATE messages
          SET
            content = ${trimmed},
            attachments = ${nextAttachments ? JSON.stringify(nextAttachments) : null}::jsonb,
            botmux_session_id = ${body.botmuxSessionId || pendingPlaceholder.botmuxSessionId},
            adapter_meta = ${nextAdapterMeta ? JSON.stringify(nextAdapterMeta) : null}::jsonb,
            ${steeredSettlement.repositionedCreatedAt ? Prisma.sql`created_at = ${steeredSettlement.repositionedCreatedAt},` : Prisma.empty}
            updated_at = ${new Date(finishedAt)},
            card = ${JSON.stringify(nextCard)}::jsonb
          WHERE id = ${pendingPlaceholder.id}::uuid AND card->>'status' = 'running'
          RETURNING ${MESSAGE_SELECT_COLS}
        `);
        const schedule = settled
          ? await this.scheduleSettlement.settleRunInTransaction(tx, {
              turnId: settled.id, status: 'completed', messageId: settled.id, finishedAt: new Date(finishedAt),
            })
          : null;
        return { settled, schedule };
      }, SETTLEMENT_TX_OPTIONS);
      const settled = result.settled;
      await this.scheduleSettlement.emitUpdated(result.schedule);

      if (settled) {
        await (this.gatewayAdapter ?? this.dispatcher.gateway)?.removeTurnPermissions(settled.id);
        const reactions = (await this.messageMapper.getReactionsForMessages([settled.id])).get(settled.id) || [];
        const dto = { ...this.messageMapper.formatMessageRow(settled, 0, reactions), justCompleted: true };
        await this.broadcast.broadcastChannel({ type: 'message.updated', payload: dto }, channelRow);
        await this.turnReactions.settleTurnReaction({
          messageId: pendingPlaceholder.card?.triggerMessageId, channel: channelRow, botId, status: 'completed', useAsyncPush: false,
        });
        await this.steeredTracker?.finalizeHostSteeredSettlement({
          hostTurnId: settled.id, channel: channelRow, channelId: channelRow.id, botId,
          status: 'completed', useAsyncPush: false, settlement: steeredSettlement,
        });
        this.emitFollowupEvents(channelRow, settled, dto);
        return { status: 200, body: { message: dto, settledPlaceholder: true } };
      }
    }

    let standaloneAdapterMeta = body.adapterMeta ?? null;
    if (this.mentionPolicy.getAgentMentionHop(standaloneAdapterMeta) === 0) {
      const [activeTurn] = await this.prisma.$queryRaw<
        Array<{ adapterMeta: Record<string, unknown> | null }>
      >(Prisma.sql`
        SELECT adapter_meta AS "adapterMeta"
        FROM messages
        WHERE channel_id = ${channelRow.id}::uuid
          AND sender_agent_id = ${botId}
          AND deleted_at IS NULL
          AND card->>'status' = 'running'
        ORDER BY created_at DESC
        LIMIT 1
      `);
      const latestInScope = await this.prisma.message.findFirst({
        where: {
          channelId: channelRow.id,
          threadId: resolvedThreadId ?? null,
          deletedAt: null,
        },
        select: { senderAgentId: true, adapterMeta: true },
        orderBy: { createdAt: 'desc' },
      });
      const inheritedHop = Math.max(
        this.mentionPolicy.getAgentMentionHop(activeTurn?.adapterMeta),
        latestInScope?.senderAgentId
          ? this.mentionPolicy.getAgentMentionHop(
              latestInScope.adapterMeta as Record<string, unknown> | null,
            )
          : 0,
      );
      if (inheritedHop > 0) {
        standaloneAdapterMeta = this.mentionPolicy.mergeAgentMentionHop(
          standaloneAdapterMeta,
          null,
          inheritedHop,
        );
      }
    }

    const saved = (await this.prisma.message.create({
      data: {
        channelId: channelRow.id,
        threadId: resolvedThreadId,
        replyToId: resolvedReplyToId,
        senderAgentId: botId,
        content: trimmed,
        attachments: (hasFiles ? body.attachments! : Prisma.DbNull) as unknown as Prisma.InputJsonValue,
        botmuxSessionId: body.botmuxSessionId || null,
        adapterMeta: (standaloneAdapterMeta ?? Prisma.DbNull) as unknown as Prisma.InputJsonValue,
      },
    })) as unknown as MessageRow;

    const dto = this.messageMapper.formatMessageRow(saved);
    await this.broadcast.broadcastChannel({ type: 'message.created', payload: dto }, channelRow);
    this.emitFollowupEvents(channelRow, saved, dto);
    return { status: 201, body: { message: dto } };
  }

  async reactToMessage(botAuth: BotAuthResult, messageId: string, body: BotReactionDto) {
    const trimmedId = messageId?.trim();
    if (!trimmedId || !UUID_REGEX.test(trimmedId)) {
      throw new BadRequestException('Invalid message ID');
    }
    const emoji = typeof body?.emoji === 'string' ? body.emoji.trim() : '';
    if (!emoji || emoji.length > 64) {
      throw new BadRequestException('Emoji required');
    }
    const action = body?.action ?? 'toggle';

    const found = await this.prisma.message.findFirst({
      where: { id: trimmedId, deletedAt: null },
      select: { id: true, channel: true },
    });
    if (!found) throw new NotFoundException('Message not found');
    const ch = found.channel as unknown as ChannelRow;

    const rawBotRef = typeof body?.botId === 'string' ? body.botId.trim() : '';
    let botId = '';
    if (botAuth.method === 'bot-key') {
      if (!botAuth.botUserId) throw new UnauthorizedException('Unauthorized');
      if (rawBotRef && rawBotRef !== botAuth.botUserId) {
        throw new ForbiddenException('Forbidden: bot key does not match botId');
      }
      botId = botAuth.botUserId;
    } else {
      if (!rawBotRef) throw new BadRequestException('botId is required');
      const knownAgents = await this.dispatcher.listAgents(ch.organizationId);
      botId = this.matchAgentRef(knownAgents, rawBotRef)?.id || rawBotRef;
    }

    if (
      (botAuth.method === 'bot-key' || ch.visibility === 'private') &&
      !(await this.channelAccess.isBotChannelMember(ch.id, botId))
    ) {
      throw new ForbiddenException('Forbidden: agent is not a member of this channel');
    }

    if (action === 'add') {
      await this.prisma.messageReaction.createMany({
        data: [{ messageId: trimmedId, userId: botId, emoji }],
        skipDuplicates: true,
      });
    } else if (action === 'remove') {
      await this.prisma.messageReaction.deleteMany({
        where: { messageId: trimmedId, userId: botId, emoji },
      });
    } else {
      await this.prisma.$executeRaw(Prisma.sql`
        WITH deleted AS (
          DELETE FROM message_reactions
          WHERE message_id = ${trimmedId}::uuid
            AND user_id = ${botId}
            AND emoji = ${emoji}
          RETURNING emoji
        )
        INSERT INTO message_reactions (message_id, user_id, emoji)
        SELECT ${trimmedId}::uuid, ${botId}, ${emoji}
        WHERE NOT EXISTS (SELECT 1 FROM deleted)
        ON CONFLICT DO NOTHING
      `);
    }

    const reactions = (await this.messageMapper.getReactionsForMessages([trimmedId])).get(trimmedId) || [];
    void this.broadcast.broadcastChannel(
      { type: 'reaction.updated', payload: { messageId: trimmedId, reactions } },
      ch,
    );
    return { ok: true, messageId: trimmedId, reactions };
  }

  getMessage(botAuth: BotAuthResult, messageId: string, query: { botId?: string } = {}) {
    return this.getReadService().getMessage(botAuth, messageId, query);
  }

  getChannelMessages(
    botAuth: BotAuthResult,
    channelId: string,
    query: { botId?: string; threadId?: string; scope?: string; before?: string; limit?: string },
  ) {
    return this.getReadService().getChannelMessages(botAuth, channelId, query);
  }

  private emitFollowupEvents(channelRow: ChannelRow, saved: MessageRow, dto: Record<string, unknown>): void {
    this.events.emit(
      EventNames.MessageCreated,
      new MessageCreatedEvent(channelRow, saved, dto, { dispatchAgents: true, notifyMobile: true, broadcast: false }),
    );
  }
}
