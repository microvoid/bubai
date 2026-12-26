import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Prisma, type AsyncAgentTurnContext, type ChatPrismaClient } from '@bubai/db';
import { PRISMA_CLIENT } from '../../../common/constants/injection-tokens.js';
import { BOTMUX_TRIGGER_SUMMARY_PREFIX, type ReplyMode } from '../../../common/constants/patterns.js';
import { SessionsChangedEvent, type ChannelRow, type MessageRow, type StructuredMentionPayload } from '../../../common/events/domain-events.js';
import { EventNames } from '../../../common/events/event-names.js';
import { AppConfigService } from '../../../config/app-config.service.js';
import { ServerLoggerService } from '../../../logging/server-logger.service.js';
import { BroadcastService } from '../../../realtime/broadcast.service.js';
import { ChannelMapper } from '../../channels/mappers/channel.mapper.js';
import { ChannelAccessPolicy } from '../../channels/policies/channel-access.policy.js';
import { MessageMapper } from '../../messages/mappers/message.mapper.js';
import type { ResolvedAgent } from '../adapters/agent-adapter.interface.js';
import { AgentDispatcherService } from '../adapters/agent-dispatcher.service.js';
import { BotmuxAgentAdapter } from '../adapters/botmux-agent.adapter.js';
import { AgentMentionPolicy } from '../policies/agent-mention.policy.js';
import { ConversationHistoryPolicy } from '../policies/conversation-history.policy.js';
import { ReplyPolicy } from '../policies/reply.policy.js';
import { AgentCapabilitiesService } from './agent-capabilities.service.js';
import { MentionRelayGuardService } from './mention-relay-guard.service.js';
import { SmartGateService } from './smart-gate.service.js';
import { TurnContextBuilderService, type BuiltTurnContext } from './turn-context-builder.service.js';
import { TurnReactionsService } from './turn-reactions.service.js';
import { TurnSettlementService } from './turn-settlement.service.js';
import { TurnStateService } from './turn-state.service.js';

export interface SingleAgentDispatchParams {
  agent: ResolvedAgent; channelRow: ChannelRow; channelReplyMode: ReplyMode;
  threadId?: string; replyThreadId: string | null; saved: MessageRow; trimmed: string;
  ctx: BuiltTurnContext; initialAdapterMeta: Record<string, unknown> | null;
  nextHop: number; turnStartedAt: number; baseOutboundUrl: string;
  smartSilentDispatch?: boolean; triggerMode?: string;
}

@Injectable()
export class TurnDispatchService {
  private readonly logger = new Logger(TurnDispatchService.name);

  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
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
    private readonly smartGate: SmartGateService,
    @Optional() private readonly serverLogger?: ServerLoggerService,
    @Optional() private readonly agentCapabilities?: AgentCapabilitiesService,
    @Optional() private readonly mentionRelayGuard?: MentionRelayGuardService,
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

    let knownAgents = await this.dispatcher.listAgents(channelRow.organizationId);
    if (knownAgents.length === 0 && this.botmuxAdapter.isEnabled()) {
      await this.dispatcher.syncBotmuxAgents();
      knownAgents = await this.dispatcher.listAgents(channelRow.organizationId);
    }

    const enforceMembership = this.channelAccess.requiresAgentMembership(channelRow);
    const { channelAgentIds, profileByAgentId, policyByAgentId, acceptedAgentIds, autoReplyBotIds } =
      await this.smartGate.loadChannelDispatchPolicies({
        channelId,
        channelKind: channelRow.kind,
        requiresMembership: enforceMembership,
        knownAgents,
        senderAgentId: senderAgentId ?? undefined,
        senderUserId: ReplyPolicy.resolveEffectiveSenderId(saved.senderUserId, saved.adapterMeta),
      });
    const currentHop = this.mentionPolicy.getAgentMentionHop(saved.adapterMeta);
    const eligibleKnownAgents = senderAgentId
      ? knownAgents
      : knownAgents.filter((a) => acceptedAgentIds.has(a.id));

    const effectiveMaxHops =
      this.mentionPolicy.resolveEffectiveMaxAgentMentionHops?.(channelRow.maxAgentMentionHops) ??
      this.config.maxAgentMentionHops;
    const { targets: directTargets, blockedTargets, nextHop, hopLimitReached } =
      this.mentionPolicy.selectAgentReplyTargets({
        content: trimmed, mentions, knownAgents: eligibleKnownAgents, channelAgentIds,
        autoReplyBotIds, enforceChannelMembership: enforceMembership, senderAgentId,
        currentHop, maxAgentMentionHops: effectiveMaxHops,
        findMentionedAgents: (content, agents) => this.dispatcher.findMentionedAgents(content, agents),
      });

    if (
      await this.mentionRelayGuard?.guardAgentMentionRelay({
        channelRow, saved, threadId, senderAgentId, trimmed, currentHop,
        effectiveMaxHops, hopLimitReached, blockedTargets, directTargets,
      })
    ) {
      return;
    }
    if (!this.mentionRelayGuard && (hopLimitReached || (senderAgentId && currentHop >= effectiveMaxHops))) {
      this.logger.warn(`Skipped agent-to-agent dispatch in channel ${channelId}: hop limit (${effectiveMaxHops}) reached`);
      return;
    }

    const directTargetIds = new Set(directTargets.map((a) => a.id));
    const cooldownMs = this.config.smartGateCooldownMs;
    const smartCandidates = ReplyPolicy.isTrivialSmartMessage(trimmed, attachments.length > 0)
      ? []
      : eligibleKnownAgents.filter((agent) => {
          if (agent.archived || directTargetIds.has(agent.id)) return false;
          if (senderAgentId && agent.id === senderAgentId) return false;
          if (enforceMembership && !channelAgentIds.has(agent.id)) return false;
          return (
            policyByAgentId.get(agent.id)?.triggerMode === 'smart' &&
            !ReplyPolicy.isSmartBotInCooldown(channelId, agent.id, cooldownMs)
          );
        });

    if (directTargets.length === 0 && smartCandidates.length === 0) return;

    const allPotentialTargets = [...directTargets, ...smartCandidates];
    const ctx = await this.contextBuilder.buildContext({
      channelId,
      threadId,
      saved,
      trimmed,
      attachments,
      knownAgents,
      targets: allPotentialTargets,
    });

    let smartFallbackIds = new Set<string>();
    let smartSelectedTargets: ResolvedAgent[] = [];
    if (smartCandidates.length > 0) {
      const smartResult = await this.smartGate.resolveSmartTargets({
        channelRow,
        messageId: saved.id,
        trimmed,
        senderAgentId: senderAgentId ?? undefined,
        senderName: ctx.senderName,
        currentHop,
        maxHops: effectiveMaxHops,
        mentionedOtherNames: this.dispatcher.findMentionedAgents(trimmed, knownAgents).map((a) => a.name),
        smartCandidates,
        policyByAgentId,
        profileByAgentId,
        recentMessages: ctx.historyMessages,
      });
      smartFallbackIds = smartResult.fallbackIds;
      smartSelectedTargets = smartResult.selectedTargets;
    }

    const targets = [...directTargets, ...smartSelectedTargets];
    if (targets.length === 0) return;

    const effectiveNextHop = senderAgentId ? Math.max(nextHop, currentHop + 1) : nextHop;
    await this.dispatchTargetList({
      channelRow, saved, trimmed, threadId, ctx, targets, effectiveNextHop,
      smartFallbackIds, policyByAgentId,
    });
  }

  async dispatchTargetList(params: {
    channelRow: ChannelRow; saved: MessageRow; trimmed: string; threadId?: string;
    ctx: BuiltTurnContext; targets: ResolvedAgent[]; effectiveNextHop: number;
    smartFallbackIds?: Set<string>; policyByAgentId?: Map<string, { triggerMode?: string }>;
    onTargetDispatched?: (agentId: string, dispatchedOk: boolean) => void;
  }): Promise<void> {
    const {
      channelRow, saved, trimmed, threadId, ctx, targets, effectiveNextHop,
      smartFallbackIds = new Set(), policyByAgentId = new Map(), onTargetDispatched,
    } = params;
    const channelId = channelRow.id;
    const channelReplyMode = this.channelMapper.parseReplyMode(channelRow.replyMode);
    const initialAdapterMeta = effectiveNextHop > 0 ? { agentMentionHop: effectiveNextHop } : null;
    const baseOutboundUrl = (this.config.publicUrl || `http://127.0.0.1:${this.config.port}`).replace(/\/+$/, '');

    for (const agent of targets) {
      const hasRunningMainTurn =
        !threadId && channelRow.kind !== 'dm' && channelReplyMode === 'follow_source'
          ? await this.turnState.hasRunningTopLevelTurn(channelId, agent.id)
          : false;
      const replyThreadId = this.messageMapper.resolveReplyThreadId(
        channelReplyMode, saved.id, threadId, channelRow.kind, hasRunningMainTurn,
      );
      const turnStartedAt = Date.now();
      const smartSilentDispatch = smartFallbackIds.has(agent.id);
      const useAsyncPush =
        smartSilentDispatch ||
        (this.config.asyncPushEnabled && Boolean(agent.capabilities?.includes('async_push')));
      const payload: SingleAgentDispatchParams = {
        agent, channelRow, channelReplyMode, threadId, replyThreadId, saved, trimmed, ctx,
        initialAdapterMeta, nextHop: effectiveNextHop, turnStartedAt, baseOutboundUrl,
        smartSilentDispatch, triggerMode: policyByAgentId.get(agent.id)?.triggerMode,
      };
      const dispatchedOk = useAsyncPush
        ? await this.dispatchAsyncPushTurn(payload)
        : await this.dispatchPlaceholderTurn(payload);
      onTargetDispatched?.(agent.id, dispatchedOk);
    }
  }

  private async dispatchAsyncPushTurn(p: SingleAgentDispatchParams) {
    const turnId = randomUUID();
    this.serverLogger?.logAgentTurnStarted({
      turnId, cliId: p.agent.cliId, adapterType: p.agent.adapterType,
      triggerMode: p.triggerMode ?? (p.smartSilentDispatch ? 'smart' : undefined),
      botId: p.agent.id, channelId: p.channelRow.id,
    });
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
    await this.prisma.asyncAgentTurn.create({
      data: {
        id: turnId,
        channelId: p.channelRow.id,
        context: context as unknown as Prisma.InputJsonValue,
      },
    });
    const workingTurn = { ...context, turnId, channelId: p.channelRow.id };
    this.turnState.setActiveTurn(turnId, workingTurn);
    if (!p.smartSilentDispatch) {
      await this.broadcast.broadcastChannel(
        { type: 'agent.working', payload: this.turnState.toPublicWorkingTurn(workingTurn) },
        p.channelRow,
      );
    }

    const staticServe = await this.agentCapabilities?.resolveTurnStaticServeContext(p.agent.id, p.channelRow.organizationId, p.baseOutboundUrl);
    const dispatched = await this.dispatcher.dispatchTurn(this.buildDispatchRequest(p, turnId, true, staticServe));
    if (!dispatched.ok) {
      workingTurn.parallel = dispatched.parallel;
      await this.turnSettlement.completeActiveWorkingTurn(workingTurn, {
        content: p.smartSilentDispatch ? '' : (dispatched.error || 'Agent 派发失败'),
        status: p.smartSilentDispatch ? 'completed' : 'dispatch_failed',
      });
      return false;
    }

    if (this.turnState.hasActiveTurn(turnId) && !p.smartSilentDispatch) {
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
    return true;
  }

  private async dispatchPlaceholderTurn(p: SingleAgentDispatchParams) {
    const placeholder = (await this.prisma.message.create({
      data: {
        channelId: p.channelRow.id,
        threadId: p.replyThreadId,
        agentRequestId: p.replyThreadId ? null : p.ctx.request.id,
        senderAgentId: p.agent.id,
        content: '',
        adapterMeta: p.initialAdapterMeta === null ? Prisma.DbNull : (p.initialAdapterMeta as unknown as Prisma.InputJsonValue),
        card: {
          title: p.agent.name,
          status: 'running',
          phase: 'connecting',
          triggerMessageId: p.saved.id,
          ...(p.ctx.attachmentSourceId ? { attachmentSourceId: p.ctx.attachmentSourceId } : {}),
          startedAt: p.turnStartedAt,
        } as unknown as Prisma.InputJsonValue,
      },
    })) as unknown as MessageRow;
    await this.broadcast.broadcastChannel({ type: 'message.created', payload: this.messageMapper.formatMessageRow(placeholder) }, p.channelRow);
    const outcome = await this.dispatchExistingPlaceholderTurn(placeholder, p);
    return outcome.dispatched;
  }

  async dispatchExistingPlaceholderTurn(placeholder: MessageRow, p: SingleAgentDispatchParams) {
    this.serverLogger?.logAgentTurnStarted({
      turnId: placeholder.id, cliId: p.agent.cliId, adapterType: p.agent.adapterType,
      triggerMode: p.triggerMode, botId: p.agent.id, channelId: p.channelRow.id,
    });
    const effectiveAttachmentSourceId = p.ctx.attachmentSourceId ?? placeholder.card?.attachmentSourceId ?? null;
    const staticServe = await this.agentCapabilities?.resolveTurnStaticServeContext(p.agent.id, p.channelRow.organizationId, p.baseOutboundUrl);
    const dispatched = await this.dispatcher.dispatchTurn(this.buildDispatchRequest(p, placeholder.id, false, staticServe));
    if (!dispatched.ok) {
      const errMsg = dispatched.error || 'Agent 派发失败';
      const failedRows = await this.prisma.message.updateManyAndReturn({
        where: { id: placeholder.id, deletedAt: null, card: { path: ['status'], equals: 'running' } },
        data: {
          content: errMsg,
          card: {
            title: p.agent.name, status: 'dispatch_failed', ...(dispatched.parallel ? { parallel: true } : {}),
            triggerMessageId: p.saved.id,
            ...(effectiveAttachmentSourceId ? { attachmentSourceId: effectiveAttachmentSourceId } : {}),
            startedAt: p.turnStartedAt, finishedAt: Date.now(), summary: errMsg,
          } as unknown as Prisma.InputJsonValue,
        },
      });
      const failed = failedRows[0] as unknown as MessageRow | undefined;
      if (!failed) return { dispatched: false, message: this.messageMapper.formatMessageRow(placeholder), error: errMsg };
      this.serverLogger?.logAgentTurnFinished({
        turnId: placeholder.id, status: 'dispatch_failed', durationMs: Date.now() - p.turnStartedAt,
        cliId: p.agent.cliId, adapterType: dispatched.adapterType || p.agent.adapterType,
        botId: p.agent.id, channelId: p.channelRow.id,
      });
      const reactions = (await this.messageMapper.getReactionsForMessages([failed.id])).get(failed.id) || [];
      const formatted = this.messageMapper.formatMessageRow(failed, 0, reactions);
      await this.broadcast.broadcastChannel({ type: 'message.updated', payload: formatted }, p.channelRow);
      return { dispatched: false, message: formatted, error: errMsg };
    }

    const summary = dispatched.triggerId
      ? `${BOTMUX_TRIGGER_SUMMARY_PREFIX}${dispatched.triggerId}`
      : `adapter: ${dispatched.adapterType}`;
    const mergedMeta = this.mentionPolicy.mergeAgentMentionHop(
      dispatched.adapterMeta,
      placeholder.adapterMeta,
      p.nextHop,
    );
    const runningRows = await this.prisma.message.updateManyAndReturn({
      where: { id: placeholder.id, card: { path: ['status'], equals: 'running' } },
      data: {
        botmuxSessionId: dispatched.sessionId || null,
        adapterMeta: mergedMeta ? (mergedMeta as unknown as Prisma.InputJsonValue) : Prisma.DbNull,
        content: '',
        updatedAt: new Date(),
        card: {
          title: p.agent.name, status: 'running', phase: 'thinking',
          ...(dispatched.parallel ? { parallel: true } : {}),
          triggerMessageId: p.saved.id,
          ...(effectiveAttachmentSourceId ? { attachmentSourceId: effectiveAttachmentSourceId } : {}),
          startedAt: p.turnStartedAt, summary,
        } as unknown as Prisma.InputJsonValue,
      },
    });
    const running = runningRows[0] as unknown as MessageRow | undefined;
    let formatted = this.messageMapper.formatMessageRow(placeholder);
    if (running) {
      const reactions = (await this.messageMapper.getReactionsForMessages([running.id])).get(running.id) || [];
      formatted = this.messageMapper.formatMessageRow(running, 0, reactions);
      await this.broadcast.broadcastChannel({ type: 'message.updated', payload: formatted }, p.channelRow);
      await this.turnReactions.markTurnWorking({ messageId: p.saved.id, channel: p.channelRow, botId: p.agent.id, useAsyncPush: false });
    }
    if (dispatched.adapterType === 'botmux') {
      void this.dispatcher.getSessions().then((sessions) => this.events.emit(EventNames.SessionsChanged, new SessionsChangedEvent(sessions)));
    }
    return { dispatched: true, message: formatted };
  }

  private buildDispatchRequest(
    p: SingleAgentDispatchParams,
    turnId: string,
    asyncPush: boolean,
    staticServe?: Awaited<ReturnType<AgentCapabilitiesService['resolveTurnStaticServeContext']>>,
  ) {
    const triggerCreatedAt = ConversationHistoryPolicy.toTimestampMs(p.saved.createdAt);
    const bridgePromptRaw = (p.saved.adapterMeta as { bridge?: { systemPromptAppend?: unknown } } | null)?.bridge?.systemPromptAppend;
    const bridgePrompt = typeof bridgePromptRaw === 'string' && bridgePromptRaw.trim() ? bridgePromptRaw.trim() : '';
    const agent = bridgePrompt ? { ...p.agent, systemPrompt: [p.agent.systemPrompt, bridgePrompt].filter(Boolean).join('\n\n') } : p.agent;
    return {
      agent, turnId,
      channel: { id: p.channelRow.id, name: p.channelRow.name || p.channelRow.id, kind: p.channelRow.kind || 'channel', topic: p.channelRow.topic || '', replyMode: p.channelReplyMode },
      ...(p.threadId ? { threadId: p.threadId } : {}),
      replyThreadId: p.replyThreadId,
      triggerMessage: {
        id: p.saved.id, senderId: p.ctx.senderId, senderName: p.ctx.senderName,
        senderRole: p.saved.senderAgentId ? ('agent' as const) : ('human' as const),
        content: p.trimmed,
        ...(triggerCreatedAt !== undefined ? { createdAt: triggerCreatedAt } : {}),
        attachments: p.ctx.triggerAttachments,
        ...(p.ctx.replyTo ? { replyTo: p.ctx.replyTo } : {}),
      },
      promptWithAttachments: `${p.trimmed}${p.ctx.attachmentNote}`,
      history: p.ctx.historyMessages,
      ...(p.ctx.historyMeta ? { historyMeta: p.ctx.historyMeta } : {}),
      ...(p.ctx.channelContext ? { channelContext: p.ctx.channelContext } : {}),
      outboundApi: {
        endpoint: `${p.baseOutboundUrl}/api/bot/messages`, progressEndpoint: `${p.baseOutboundUrl}/api/bot/messages/${turnId}/progress`,
        cliScriptPath: this.config.buzzSendCliPath, botId: p.agent.id, channelId: p.channelRow.id,
        ...(p.replyThreadId ? { threadId: p.replyThreadId } : {}),
        placeholderMessageId: turnId, ...(asyncPush ? { asyncPush: true } : {}),
      },
      ...(staticServe ? { staticServe } : {}),
      turnStartedAt: p.turnStartedAt,
    };
  }
}
