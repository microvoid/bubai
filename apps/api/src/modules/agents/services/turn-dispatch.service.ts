import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  and,
  asyncAgentTurns,
  channelMembers,
  eq,
  isNull,
  messages,
  sql,
  type AsyncAgentTurnContext,
  type ChatDb,
} from '@buzz-botmux/db';
import { DRIZZLE_DB } from '../../../common/constants/injection-tokens.js';
import {
  BOTMUX_TRIGGER_SUMMARY_PREFIX,
  type ReplyMode,
} from '../../../common/constants/patterns.js';
import {
  SessionsChangedEvent,
  type ChannelRow,
  type MessageRow,
  type StructuredMentionPayload,
} from '../../../common/events/domain-events.js';
import { EventNames } from '../../../common/events/event-names.js';
import { AppConfigService } from '../../../config/app-config.service.js';
import { BroadcastService } from '../../../realtime/broadcast.service.js';
import { ChannelMapper } from '../../channels/mappers/channel.mapper.js';
import { ChannelAccessPolicy } from '../../channels/policies/channel-access.policy.js';
import { MessageMapper } from '../../messages/mappers/message.mapper.js';
import type { ResolvedAgent } from '../adapters/agent-adapter.interface.js';
import { AgentDispatcherService } from '../adapters/agent-dispatcher.service.js';
import { BotmuxAgentAdapter } from '../adapters/botmux-agent.adapter.js';
import { AgentMentionPolicy } from '../policies/agent-mention.policy.js';
import {
  TurnContextBuilderService,
  type BuiltTurnContext,
} from './turn-context-builder.service.js';
import { TurnReactionsService } from './turn-reactions.service.js';
import { TurnSettlementService } from './turn-settlement.service.js';
import { TurnStateService } from './turn-state.service.js';

interface SingleAgentDispatchParams {
  agent: ResolvedAgent;
  channelRow: ChannelRow;
  channelReplyMode: ReplyMode;
  threadId?: string;
  replyThreadId: string | null;
  saved: MessageRow;
  trimmed: string;
  ctx: BuiltTurnContext;
  initialAdapterMeta: Record<string, unknown> | null;
  nextHop: number;
  turnStartedAt: number;
  baseOutboundUrl: string;
}

@Injectable()
export class TurnDispatchService {
  private readonly logger = new Logger(TurnDispatchService.name);

  constructor(
    @Inject(DRIZZLE_DB) private readonly db: ChatDb,
    private readonly config: AppConfigService,
    private readonly events: EventEmitter2,
    private readonly broadcast: BroadcastService,
    private readonly channelAccess: ChannelAccessPolicy,
    private readonly channelMapper: ChannelMapper,
    private readonly messageMapper: MessageMapper,
    private readonly dispatcher: AgentDispatcherService,
    private readonly botmuxAdapter: BotmuxAgentAdapter,
    private readonly mentionPolicy: AgentMentionPolicy,
    private readonly contextBuilder: TurnContextBuilderService,
    private readonly turnReactions: TurnReactionsService,
    private readonly turnState: TurnStateService,
    private readonly turnSettlement: TurnSettlementService,
  ) {}

  async dispatchAgentTurnsForMessage(params: {
    channelRow: ChannelRow;
    saved: MessageRow;
    mentions?: readonly StructuredMentionPayload[];
  }): Promise<void> {
    const { channelRow, saved, mentions } = params;
    const channelId = channelRow.id;
    const threadId = saved.threadId ?? undefined;
    const trimmed = saved.content.trim();
    const attachments = Array.isArray(saved.attachments) ? saved.attachments : [];
    const senderAgentId = saved.senderAgentId ?? null;
    if (senderAgentId && !trimmed) return;

    let knownAgents = await this.dispatcher.listAgents();
    if (knownAgents.length === 0 && this.botmuxAdapter.isEnabled()) {
      await this.dispatcher.syncBotmuxAgents();
      knownAgents = await this.dispatcher.listAgents();
    }

    const channelMemberRows = await this.db
      .select()
      .from(channelMembers)
      .where(eq(channelMembers.channelId, channelId));
    const channelAgentIds = new Set(
      channelMemberRows.map((m) => m.agentId).filter((id): id is string => Boolean(id)),
    );
    const autoReplyBotIds = new Set(
      channelMemberRows
        .filter((m) => m.autoReply)
        .map((m) => m.agentId)
        .filter((id): id is string => Boolean(id)),
    );

    const { targets, nextHop, hopLimitReached } = this.mentionPolicy.selectAgentReplyTargets({
      content: trimmed,
      mentions,
      knownAgents,
      channelAgentIds,
      autoReplyBotIds,
      enforceChannelMembership: this.channelAccess.requiresAgentMembership(channelRow),
      senderAgentId,
      currentHop: this.mentionPolicy.getAgentMentionHop(saved.adapterMeta),
      maxAgentMentionHops: this.config.maxAgentMentionHops,
      findMentionedAgents: (content, agents) => this.dispatcher.findMentionedAgents(content, agents),
    });

    if (hopLimitReached) {
      this.logger.warn(
        `Skipped agent-to-agent @mention dispatch in channel ${channelId}: hop limit (${this.config.maxAgentMentionHops}) reached`,
      );
      return;
    }
    if (targets.length === 0) return;

    const ctx = await this.contextBuilder.buildContext({
      channelId,
      threadId,
      saved,
      trimmed,
      attachments,
      knownAgents,
      targets,
    });
    const channelReplyMode = this.channelMapper.parseReplyMode(channelRow.replyMode);
    const initialAdapterMeta = nextHop > 0 ? { agentMentionHop: nextHop } : null;
    const baseOutboundUrl = (this.config.publicUrl || `http://127.0.0.1:${this.config.port}`).replace(/\/+$/, '');

    for (const agent of targets) {
      const replyThreadId = this.messageMapper.resolveReplyThreadId(
        channelReplyMode,
        saved.id,
        threadId,
        channelRow.kind,
      );
      const turnStartedAt = Date.now();
      const useAsyncPush = this.config.asyncPushEnabled && Boolean(agent.capabilities?.includes('async_push'));
      const payload: SingleAgentDispatchParams = {
        agent,
        channelRow,
        channelReplyMode,
        threadId,
        replyThreadId,
        saved,
        trimmed,
        ctx,
        initialAdapterMeta,
        nextHop,
        turnStartedAt,
        baseOutboundUrl,
      };
      if (useAsyncPush) {
        await this.dispatchAsyncPushTurn(payload);
      } else {
        await this.dispatchPlaceholderTurn(payload);
      }
    }
  }

  private async dispatchAsyncPushTurn(p: SingleAgentDispatchParams) {
    const turnId = randomUUID();
    const context: AsyncAgentTurnContext = {
      threadId: p.replyThreadId,
      triggerMessageId: p.saved.id,
      agentRequestId: p.replyThreadId ? null : p.ctx.request.id,
      attachmentSourceId: p.ctx.attachmentSourceId,
      botId: p.agent.id,
      botName: p.agent.name,
      startedAt: p.turnStartedAt,
      phase: 'connecting',
      initialAdapterMeta: p.initialAdapterMeta,
      nextHop: p.nextHop,
    };
    await this.db.insert(asyncAgentTurns).values({ id: turnId, channelId: p.channelRow.id, context });
    const workingTurn = { ...context, turnId, channelId: p.channelRow.id };
    this.turnState.setActiveTurn(turnId, workingTurn);
    await this.broadcast.broadcastChannel(
      { type: 'agent.working', payload: this.turnState.toPublicWorkingTurn(workingTurn) },
      p.channelRow,
    );

    const dispatched = await this.dispatcher.dispatchTurn(this.buildDispatchRequest(p, turnId, true));
    if (!dispatched.ok) {
      workingTurn.parallel = dispatched.parallel;
      await this.turnSettlement.completeActiveWorkingTurn(workingTurn, {
        content: dispatched.error || 'Agent 派发失败',
        status: 'dispatch_failed',
      });
      return;
    }

    if (this.turnState.hasActiveTurn(turnId)) {
      workingTurn.phase = 'thinking';
      workingTurn.parallel = dispatched.parallel;
      await this.broadcast.broadcastChannel(
        { type: 'agent.working', payload: this.turnState.toPublicWorkingTurn(workingTurn) },
        p.channelRow,
      );
      await this.turnReactions.markTurnWorking({
        messageId: p.saved.id,
        channel: p.channelRow,
        botId: p.agent.id,
        useAsyncPush: true,
      });
    }
    if (dispatched.adapterType === 'botmux') {
      void this.dispatcher.getSessions().then((sessions) => {
        this.events.emit(EventNames.SessionsChanged, new SessionsChangedEvent(sessions));
      });
    }
  }

  private async dispatchPlaceholderTurn(p: SingleAgentDispatchParams) {
    const [placeholder] = await this.db
      .insert(messages)
      .values({
        channelId: p.channelRow.id,
        threadId: p.replyThreadId,
        agentRequestId: p.replyThreadId ? null : p.ctx.request.id,
        senderAgentId: p.agent.id,
        content: '',
        adapterMeta: p.initialAdapterMeta,
        card: {
          title: p.agent.name,
          status: 'running',
          phase: 'connecting',
          triggerMessageId: p.saved.id,
          startedAt: p.turnStartedAt,
        },
      })
      .returning();
    await this.broadcast.broadcastChannel(
      { type: 'message.created', payload: this.messageMapper.formatMessageRow(placeholder) },
      p.channelRow,
    );

    const dispatched = await this.dispatcher.dispatchTurn(this.buildDispatchRequest(p, placeholder.id, false));
    if (!dispatched.ok) {
      const errMsg = dispatched.error || 'Agent 派发失败';
      const [failed] = await this.db
        .update(messages)
        .set({
          content: errMsg,
          card: {
            title: p.agent.name,
            status: 'dispatch_failed',
            ...(dispatched.parallel ? { parallel: true } : {}),
            triggerMessageId: p.saved.id,
            startedAt: p.turnStartedAt,
            finishedAt: Date.now(),
            summary: errMsg,
          },
        })
        .where(
          and(
            eq(messages.id, placeholder.id),
            isNull(messages.deletedAt),
            sql`${messages.card}->>'status' = 'running'`,
          ),
        )
        .returning();
      if (failed) {
        await this.broadcast.broadcastChannel(
          { type: 'message.updated', payload: this.messageMapper.formatMessageRow(failed) },
          p.channelRow,
        );
      }
      return;
    }

    const summary = dispatched.triggerId
      ? `${BOTMUX_TRIGGER_SUMMARY_PREFIX}${dispatched.triggerId}`
      : `adapter: ${dispatched.adapterType}`;
    const [running] = await this.db
      .update(messages)
      .set({
        botmuxSessionId: dispatched.sessionId || null,
        adapterMeta: this.mentionPolicy.mergeAgentMentionHop(
          dispatched.adapterMeta,
          placeholder.adapterMeta,
          p.nextHop,
        ),
        content: '',
        updatedAt: new Date(),
        card: {
          title: p.agent.name,
          status: 'running',
          phase: 'thinking',
          ...(dispatched.parallel ? { parallel: true } : {}),
          triggerMessageId: p.saved.id,
          startedAt: p.turnStartedAt,
          summary,
        },
      })
      .where(and(eq(messages.id, placeholder.id), sql`${messages.card}->>'status' = 'running'`))
      .returning();
    if (running) {
      await this.broadcast.broadcastChannel(
        { type: 'message.updated', payload: this.messageMapper.formatMessageRow(running) },
        p.channelRow,
      );
      await this.turnReactions.markTurnWorking({
        messageId: p.saved.id,
        channel: p.channelRow,
        botId: p.agent.id,
        useAsyncPush: false,
      });
    }
    if (dispatched.adapterType === 'botmux') {
      void this.dispatcher.getSessions().then((sessions) => {
        this.events.emit(EventNames.SessionsChanged, new SessionsChangedEvent(sessions));
      });
    }
  }

  private buildDispatchRequest(p: SingleAgentDispatchParams, turnId: string, asyncPush: boolean) {
    return {
      agent: p.agent,
      turnId,
      channel: {
        id: p.channelRow.id,
        name: p.channelRow.soloTitle || p.channelRow.name || p.channelRow.id,
        kind: p.channelRow.kind || 'channel',
        topic: p.channelRow.topic || '',
        replyMode: p.channelReplyMode,
      },
      ...(p.threadId ? { threadId: p.threadId } : {}),
      replyThreadId: p.replyThreadId,
      triggerMessage: {
        id: p.saved.id,
        senderId: p.ctx.senderId,
        senderName: p.ctx.senderName,
        content: p.trimmed,
        attachments: p.ctx.triggerAttachments,
      },
      promptWithAttachments: `${p.trimmed}${p.ctx.attachmentNote}`,
      history: p.ctx.historyMessages,
      outboundApi: {
        endpoint: `${p.baseOutboundUrl}/api/bot/messages`,
        progressEndpoint: `${p.baseOutboundUrl}/api/bot/messages/${turnId}/progress`,
        cliScriptPath: this.config.buzzSendCliPath,
        botId: p.agent.id,
        channelId: p.channelRow.id,
        ...(p.replyThreadId ? { threadId: p.replyThreadId } : {}),
        placeholderMessageId: turnId,
        ...(asyncPush ? { asyncPush: true } : {}),
      },
      turnStartedAt: p.turnStartedAt,
    };
  }
}
