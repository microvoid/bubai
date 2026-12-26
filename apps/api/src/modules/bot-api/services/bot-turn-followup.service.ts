import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { Prisma, type AsyncAgentTurnContext, type ChatPrismaClient } from '@bubai/db';
import type { BotAuthResult } from '../../../auth/auth.service.js';
import { PRISMA_CLIENT } from '../../../common/constants/injection-tokens.js';
import { UUID_REGEX } from '../../../common/constants/patterns.js';
import type { ChannelRow } from '../../../common/events/domain-events.js';
import { ServerLoggerService } from '../../../logging/server-logger.service.js';
import { BroadcastService } from '../../../realtime/broadcast.service.js';
import { AgentDispatcherService } from '../../agents/adapters/agent-dispatcher.service.js';
import { AgentMentionPolicy } from '../../agents/policies/agent-mention.policy.js';
import { TurnContextBuilderService } from '../../agents/services/turn-context-builder.service.js';
import { TurnReactionsService } from '../../agents/services/turn-reactions.service.js';
import { TurnStateService } from '../../agents/services/turn-state.service.js';
import { ChannelAccessPolicy } from '../../channels/policies/channel-access.policy.js';
import type { BotCreateFollowupTurnDto } from '../dto/bot-api.dto.js';

@Injectable()
export class BotTurnFollowupService {
  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    private readonly broadcast: BroadcastService,
    private readonly channelAccess: ChannelAccessPolicy,
    private readonly dispatcher: AgentDispatcherService,
    private readonly mentionPolicy: AgentMentionPolicy,
    private readonly contextBuilder: TurnContextBuilderService,
    private readonly turnReactions: TurnReactionsService,
    private readonly turnState: TurnStateService,
    @Optional() private readonly serverLogger?: ServerLoggerService,
  ) {}

  async createFollowupTurn(botAuth: BotAuthResult, body: BotCreateFollowupTurnDto) {
    const channelId = body.channelId?.trim() || '';
    if (!UUID_REGEX.test(channelId)) {
      throw new BadRequestException('Invalid channelId');
    }
    const rawThreadId = typeof body.threadId === 'string' ? body.threadId.trim() : '';
    const threadId = rawThreadId ? rawThreadId : null;
    if (threadId && !UUID_REGEX.test(threadId)) {
      throw new BadRequestException('Invalid threadId');
    }
    const parentTurnId = typeof body.parentTurnId === 'string' && body.parentTurnId.trim()
      ? body.parentTurnId.trim()
      : undefined;
    if (parentTurnId && !UUID_REGEX.test(parentTurnId)) {
      throw new BadRequestException('Invalid parentTurnId');
    }

    const triggerMessageIds = [...new Set(
      (body.triggerMessageIds ?? [])
        .map((id) => (typeof id === 'string' ? id.trim() : ''))
        .filter((id) => UUID_REGEX.test(id)),
    )];
    if (triggerMessageIds.length === 0) {
      throw new BadRequestException('At least one valid triggerMessageId is required');
    }
    const absorbedTurnIds = [...new Set(
      (body.absorbedTurnIds ?? [])
        .map((id) => (typeof id === 'string' ? id.trim() : ''))
        .filter((id) => UUID_REGEX.test(id)),
    )];

    const channelRow = (await this.prisma.channel.findUnique({
      where: { id: channelId },
    })) as ChannelRow | null;
    if (!channelRow) {
      throw new NotFoundException('Channel not found');
    }
    if (channelRow.archived || (channelRow.expiresAt && channelRow.expiresAt.getTime() <= Date.now())) {
      throw new BadRequestException('Channel is archived');
    }

    const knownAgents = await this.dispatcher.listAgents(channelRow.organizationId);
    const rawBotRef = body.botId?.trim() || (botAuth.method === 'bot-key' ? botAuth.botUserId : undefined);
    if (!rawBotRef) {
      throw new BadRequestException('botId is required');
    }
    const matchedAgent = knownAgents.find(
      (a) => a.id === rawBotRef || a.externalId === rawBotRef,
    );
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

    const triggerRows = await this.prisma.message.findMany({
      where: {
        id: { in: triggerMessageIds },
        channelId: channelRow.id,
      },
      select: {
        id: true,
        threadId: true,
        senderAgentId: true,
        adapterMeta: true,
        createdAt: true,
        deletedAt: true,
      },
      orderBy: { createdAt: 'asc' },
    });
    if (triggerRows.length !== triggerMessageIds.length) {
      throw new BadRequestException('One or more triggerMessageIds do not belong to this channel');
    }
    if (threadId) {
      const invalidScope = triggerRows.some(
        (row) => row.threadId !== threadId && row.id !== threadId,
      );
      if (invalidScope) {
        throw new BadRequestException('One or more triggerMessageIds do not belong to this thread');
      }
    } else if (triggerRows.some((row) => row.threadId !== null)) {
      throw new BadRequestException('Top-level follow-up cannot reference threaded trigger messages');
    }

    const activeTriggerRows = triggerRows.filter((row) => row.deletedAt === null);
    if (activeTriggerRows.length === 0) {
      return {
        ok: true as const,
        skipped: true as const,
        reason: 'all_triggers_deleted',
        turnId: null,
        startedAt: Date.now(),
        history: [],
        activeTriggerMessageIds: [] as string[],
      };
    }

    let nextHop = 0;
    for (const row of activeTriggerRows) {
      if (row.senderAgentId) {
        const hop = this.mentionPolicy.getAgentMentionHop(
          row.adapterMeta as Record<string, unknown> | null,
        );
        nextHop = Math.max(nextHop, hop + 1);
      }
    }

    const latestTrigger = activeTriggerRows[activeTriggerRows.length - 1]!;
    const activeTriggerMessageIds = activeTriggerRows.map((row) => row.id);
    const turnId = randomUUID();
    const startedAt = Date.now();
    const initialAdapterMeta: Record<string, unknown> = {
      ...(nextHop > 0 ? { agentMentionHop: nextHop } : {}),
      ...(parentTurnId ? { coalescedParentTurnId: parentTurnId } : {}),
      ...(absorbedTurnIds.length > 0 ? { coalescedFromTurnIds: absorbedTurnIds } : {}),
      coalescedTriggerMessageIds: activeTriggerMessageIds,
    };
    const context: AsyncAgentTurnContext = {
      threadId,
      triggerMessageId: latestTrigger.id,
      agentRequestId: null,
      attachmentSourceId: latestTrigger.id,
      botId,
      botName: matchedAgent?.name || botId,
      startedAt,
      phase: 'thinking',
      initialAdapterMeta,
      nextHop,
    };

    await this.prisma.asyncAgentTurn.create({
      data: {
        id: turnId,
        channelId: channelRow.id,
        context: context as unknown as Prisma.InputJsonValue,
      },
    });
    const workingTurn = { ...context, turnId, channelId: channelRow.id };
    this.turnState.setActiveTurn(turnId, workingTurn);
    this.serverLogger?.logAgentTurnStarted({
      turnId,
      cliId: matchedAgent?.cliId,
      adapterType: matchedAgent?.adapterType ?? 'gateway',
      triggerMode: 'coalesced_followup',
      botId,
      channelId: channelRow.id,
    });

    await this.broadcast.broadcastChannel(
      { type: 'agent.working', payload: this.turnState.toPublicWorkingTurn(workingTurn) },
      channelRow,
    );
    await this.turnReactions.markTurnWorking({
      messageId: latestTrigger.id,
      channel: channelRow,
      botId,
      useAsyncPush: true,
    });

    const history = await this.contextBuilder.buildHistoryForTurn({
      channelId: channelRow.id,
      threadId,
      excludeMessageId: latestTrigger.id,
      excludeTurnId: turnId,
      knownAgents,
    });
    const coalescedTriggerIdSet = new Set(activeTriggerMessageIds);
    const filteredHistory = history.filter((item) => !(item.id && coalescedTriggerIdSet.has(item.id)));

    return {
      ok: true as const,
      turnId,
      startedAt,
      history: filteredHistory,
      activeTriggerMessageIds,
    };
  }
}
