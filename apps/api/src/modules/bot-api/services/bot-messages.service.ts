import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  and,
  channels,
  desc,
  eq,
  isNull,
  messageReactions,
  messages,
  sql,
  type ChatDb,
} from '@buzz-botmux/db';
import { finalizeProgressSnapshot } from '@bubx/bot-adapters/progress';
import type { BotAuthResult } from '../../../auth/auth.service.js';
import { DRIZZLE_DB } from '../../../common/constants/injection-tokens.js';
import { UUID_REGEX } from '../../../common/constants/patterns.js';
import {
  MessageCreatedEvent,
  type ChannelRow,
  type MessageRow,
} from '../../../common/events/domain-events.js';
import { EventNames } from '../../../common/events/event-names.js';
import { AppConfigService } from '../../../config/app-config.service.js';
import { BroadcastService } from '../../../realtime/broadcast.service.js';
import { AgentDispatcherService } from '../../agents/adapters/agent-dispatcher.service.js';
import { BotmuxAgentAdapter } from '../../agents/adapters/botmux-agent.adapter.js';
import { AgentMentionPolicy } from '../../agents/policies/agent-mention.policy.js';
import { TurnReactionsService } from '../../agents/services/turn-reactions.service.js';
import { ChannelAccessPolicy } from '../../channels/policies/channel-access.policy.js';
import { MessageMapper } from '../../messages/mappers/message.mapper.js';
import type { BotPostMessageDto, BotReactionDto } from '../dto/bot-api.dto.js';

@Injectable()
export class BotMessagesService {
  constructor(
    @Inject(DRIZZLE_DB) private readonly db: ChatDb,
    private readonly config: AppConfigService,
    private readonly events: EventEmitter2,
    private readonly broadcast: BroadcastService,
    private readonly channelAccess: ChannelAccessPolicy,
    private readonly messageMapper: MessageMapper,
    private readonly dispatcher: AgentDispatcherService,
    private readonly botmuxAdapter: BotmuxAgentAdapter,
    private readonly mentionPolicy: AgentMentionPolicy,
    private readonly turnReactions: TurnReactionsService,
  ) {}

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

    let knownAgents = await this.dispatcher.listAgents();
    if (knownAgents.length === 0 && this.botmuxAdapter.isEnabled()) {
      await this.dispatcher.syncBotmuxAgents();
      knownAgents = await this.dispatcher.listAgents();
    }
    const matchedAgent = knownAgents.find(
      (a) =>
        a.id === rawBotRef ||
        a.externalId === rawBotRef ||
        a.name.toLowerCase() === rawBotRef.toLowerCase() ||
        a.defaultName.toLowerCase() === rawBotRef.toLowerCase(),
    );
    const botId = matchedAgent?.id || rawBotRef;
    if (botAuth.method === 'bot-key' && botAuth.botUserId && botId !== botAuth.botUserId) {
      throw new ForbiddenException('Forbidden: bot key does not match botId');
    }

    const [channelRow] = rawChannelId
      ? await this.db.select().from(channels).where(eq(channels.id, rawChannelId))
      : await this.db.select().from(channels).where(eq(channels.name, rawChannelName!));
    if (!channelRow) throw new NotFoundException('Channel not found');
    if (channelRow.archived || (channelRow.expiresAt && channelRow.expiresAt.getTime() <= Date.now())) {
      throw new BadRequestException('Channel is archived');
    }
    if (
      (botAuth.method === 'bot-key' || channelRow.visibility === 'private') &&
      !(await this.channelAccess.isBotChannelMember(channelRow.id, botId))
    ) {
      throw new ForbiddenException('Forbidden: agent is not a member of this channel');
    }

    const resolvedThreadId = body.threadId ? body.threadId.trim() : null;
    const resolvedReplyToId = resolvedThreadId && body.replyToId ? body.replyToId.trim() : null;
    const requestedMessageId = body.messageId ? body.messageId.trim() : null;
    const requestedSessionId = body.botmuxSessionId ? body.botmuxSessionId.trim() : null;

    const placeholderConditions = [
      eq(messages.channelId, channelRow.id),
      eq(messages.senderAgentId, botId),
      isNull(messages.deletedAt),
      sql`${messages.card}->>'status' = 'running'`,
    ];
    if (requestedMessageId) {
      placeholderConditions.push(eq(messages.id, requestedMessageId));
    } else {
      if (requestedSessionId) {
        placeholderConditions.push(eq(messages.botmuxSessionId, requestedSessionId));
      }
      if (resolvedThreadId) {
        placeholderConditions.push(eq(messages.threadId, resolvedThreadId));
      } else {
        placeholderConditions.push(isNull(messages.threadId));
      }
    }

    const [pendingPlaceholder] =
      body.standalone === true
        ? []
        : await this.db
            .select()
            .from(messages)
            .where(and(...placeholderConditions))
            .orderBy(desc(messages.createdAt))
            .limit(1);

    if (pendingPlaceholder) {
      const settledProgress = finalizeProgressSnapshot(pendingPlaceholder.card?.progress, 'completed');
      const finishedAt = Date.now();
      const startedAt = pendingPlaceholder.card?.startedAt ?? pendingPlaceholder.createdAt.getTime();
      const [settled] = await this.db
        .update(messages)
        .set({
          content: trimmed,
          attachments: hasFiles ? body.attachments! : pendingPlaceholder.attachments,
          botmuxSessionId: body.botmuxSessionId || pendingPlaceholder.botmuxSessionId,
          adapterMeta: this.mentionPolicy.mergeAgentMentionHop(
            body.adapterMeta,
            pendingPlaceholder.adapterMeta,
          ),
          updatedAt: new Date(),
          card: {
            title: pendingPlaceholder.card?.title || matchedAgent?.name || botId,
            status: 'completed',
            ...(pendingPlaceholder.card?.parallel ? { parallel: true } : {}),
            ...(pendingPlaceholder.card?.triggerMessageId
              ? { triggerMessageId: pendingPlaceholder.card.triggerMessageId }
              : {}),
            startedAt,
            finishedAt,
            summary: 'Agent turn completed (outbound reply)',
            ...(settledProgress ? { progress: settledProgress } : {}),
          },
        })
        .where(and(eq(messages.id, pendingPlaceholder.id), sql`${messages.card}->>'status' = 'running'`))
        .returning();

      if (settled) {
        const reactions = (await this.messageMapper.getReactionsForMessages([settled.id])).get(settled.id) || [];
        const dto = { ...this.messageMapper.formatMessageRow(settled, 0, reactions), justCompleted: true };
        await this.broadcast.broadcastChannel({ type: 'message.updated', payload: dto }, channelRow);
        await this.turnReactions.settleTurnReaction({
          messageId: pendingPlaceholder.card?.triggerMessageId,
          channel: channelRow,
          botId,
          status: 'completed',
          useAsyncPush: false,
        });
        this.emitFollowupEvents(channelRow, settled, dto);
        return { status: 200, body: { message: dto, settledPlaceholder: true } };
      }
    }

    let standaloneAdapterMeta = body.adapterMeta ?? null;
    if (this.mentionPolicy.getAgentMentionHop(standaloneAdapterMeta) === 0) {
      const [activeTurn] = await this.db
        .select({ adapterMeta: messages.adapterMeta })
        .from(messages)
        .where(
          and(
            eq(messages.channelId, channelRow.id),
            eq(messages.senderAgentId, botId),
            isNull(messages.deletedAt),
            sql`${messages.card}->>'status' = 'running'`,
          ),
        )
        .orderBy(desc(messages.createdAt))
        .limit(1);
      const [latestInScope] = await this.db
        .select({ senderAgentId: messages.senderAgentId, adapterMeta: messages.adapterMeta })
        .from(messages)
        .where(
          and(
            eq(messages.channelId, channelRow.id),
            resolvedThreadId ? eq(messages.threadId, resolvedThreadId) : isNull(messages.threadId),
            isNull(messages.deletedAt),
          ),
        )
        .orderBy(desc(messages.createdAt))
        .limit(1);
      const inheritedHop = Math.max(
        this.mentionPolicy.getAgentMentionHop(activeTurn?.adapterMeta),
        latestInScope?.senderAgentId ? this.mentionPolicy.getAgentMentionHop(latestInScope.adapterMeta) : 0,
      );
      if (inheritedHop > 0) {
        standaloneAdapterMeta = this.mentionPolicy.mergeAgentMentionHop(
          standaloneAdapterMeta,
          null,
          inheritedHop,
        );
      }
    }

    const [saved] = await this.db
      .insert(messages)
      .values({
        channelId: channelRow.id,
        threadId: resolvedThreadId,
        replyToId: resolvedReplyToId,
        senderAgentId: botId,
        content: trimmed,
        attachments: hasFiles ? body.attachments! : null,
        botmuxSessionId: body.botmuxSessionId || null,
        adapterMeta: standaloneAdapterMeta,
      })
      .returning();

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
      const knownAgents = await this.dispatcher.listAgents();
      const matchedAgent = knownAgents.find(
        (a) =>
          a.id === rawBotRef ||
          a.externalId === rawBotRef ||
          a.name.toLowerCase() === rawBotRef.toLowerCase() ||
          a.defaultName.toLowerCase() === rawBotRef.toLowerCase(),
      );
      botId = matchedAgent?.id || rawBotRef;
    }

    const [found] = await this.db
      .select({ id: messages.id, ch: channels })
      .from(messages)
      .innerJoin(channels, eq(channels.id, messages.channelId))
      .where(and(eq(messages.id, trimmedId), isNull(messages.deletedAt)))
      .limit(1);
    if (!found) throw new NotFoundException('Message not found');
    const { ch } = found;
    if (
      (botAuth.method === 'bot-key' || ch.visibility === 'private') &&
      !(await this.channelAccess.isBotChannelMember(ch.id, botId))
    ) {
      throw new ForbiddenException('Forbidden: agent is not a member of this channel');
    }

    if (action === 'add') {
      await this.db
        .insert(messageReactions)
        .values({ messageId: trimmedId, userId: botId, emoji })
        .onConflictDoNothing();
    } else if (action === 'remove') {
      await this.db
        .delete(messageReactions)
        .where(
          and(
            eq(messageReactions.messageId, trimmedId),
            eq(messageReactions.userId, botId),
            eq(messageReactions.emoji, emoji),
          ),
        );
    } else {
      await this.db.execute(sql`
        WITH deleted AS (
          DELETE FROM ${messageReactions}
          WHERE ${messageReactions.messageId} = ${trimmedId}
            AND ${messageReactions.userId} = ${botId}
            AND ${messageReactions.emoji} = ${emoji}
          RETURNING ${messageReactions.emoji}
        )
        INSERT INTO ${messageReactions} (message_id, user_id, emoji)
        SELECT ${trimmedId}, ${botId}, ${emoji}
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

  async getChannelMessages(
    botAuth: BotAuthResult,
    channelId: string,
    query: { botId?: string; threadId?: string; limit?: string },
  ) {
    const requestedBotId = query.botId?.trim() || botAuth.botUserId;
    const [channel] = await this.db.select().from(channels).where(eq(channels.id, channelId)).limit(1);
    if (!channel) throw new NotFoundException('Channel not found');
    const botId = botAuth.method === 'bot-key' ? botAuth.botUserId : requestedBotId;
    if (
      botAuth.method === 'bot-key' ||
      channel.visibility === 'private' ||
      (this.config.authRequired && botId)
    ) {
      if (!botId || !(await this.channelAccess.isBotChannelMember(channelId, botId))) {
        throw new ForbiddenException('Forbidden: agent is not a member of this channel');
      }
    }
    const threadId = query.threadId?.trim() || null;
    const limit = Math.min(Math.max(Number(query.limit || 30), 1), 100);
    const conditions = [eq(messages.channelId, channelId), isNull(messages.deletedAt)];
    if (threadId) {
      conditions.push(eq(messages.threadId, threadId));
    } else {
      conditions.push(isNull(messages.threadId));
    }
    const rows = await this.db
      .select()
      .from(messages)
      .where(and(...conditions))
      .orderBy(desc(messages.createdAt))
      .limit(limit);
    return {
      channelId,
      threadId,
      messages: rows.reverse().map((r) => this.messageMapper.formatMessageRow(r)),
    };
  }

  private emitFollowupEvents(channelRow: ChannelRow, saved: MessageRow, dto: Record<string, unknown>): void {
    this.events.emit(
      EventNames.MessageCreated,
      new MessageCreatedEvent(channelRow, saved, dto, { dispatchAgents: true, notifyMobile: true }),
    );
  }
}
