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

interface VerifiedSyntheticScheduleTrigger {
  id: string;
  threadId: string | null;
  silent: boolean;
  scheduleIds: string[];
  startedAt: number;
}

function extractScheduleIdsFromMeta(meta: Record<string, unknown> | null | undefined): string[] {
  if (!meta) return [];
  const out: string[] = [];
  if (typeof meta.scheduleId === 'string' && meta.scheduleId.trim()) {
    out.push(meta.scheduleId.trim());
  }
  if (Array.isArray(meta.coalescedScheduleIds)) {
    for (const raw of meta.coalescedScheduleIds) {
      if (typeof raw === 'string' && raw.trim() && !out.includes(raw.trim())) {
        out.push(raw.trim());
      }
    }
  }
  return out;
}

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

  private async resolveAbsorbedScheduleTriggers(params: {
    channelId: string;
    botId: string;
    botExternalId?: string;
    missingTriggerIds: string[];
    absorbedTurnIds: string[];
  }): Promise<VerifiedSyntheticScheduleTrigger[]> {
    const { channelId, botId, botExternalId, missingTriggerIds, absorbedTurnIds } = params;
    if (missingTriggerIds.length === 0 || absorbedTurnIds.length === 0) return [];

    const remaining = new Set(missingTriggerIds);
    const matched = new Map<string, VerifiedSyntheticScheduleTrigger>();
    const matchesBot = (candidate: unknown): boolean =>
      typeof candidate === 'string' &&
      (candidate === botId || (Boolean(botExternalId) && candidate === botExternalId));

    const asyncRows = await this.prisma.asyncAgentTurn.findMany({
      where: { id: { in: absorbedTurnIds }, channelId },
      select: { id: true, context: true },
    });
    for (const row of asyncRows) {
      const ctx = row.context as Partial<AsyncAgentTurnContext> | null;
      if (!ctx || !matchesBot(ctx.botId)) continue;
      const trigId = typeof ctx.triggerMessageId === 'string' ? ctx.triggerMessageId.trim() : '';
      if (!trigId || !remaining.has(trigId)) continue;
      const meta =
        ctx.initialAdapterMeta && typeof ctx.initialAdapterMeta === 'object'
          ? (ctx.initialAdapterMeta as Record<string, unknown>)
          : null;
      const scheduleIds = extractScheduleIdsFromMeta(meta);
      if (scheduleIds.length === 0) continue;
      remaining.delete(trigId);
      matched.set(trigId, {
        id: trigId,
        threadId: typeof ctx.threadId === 'string' && ctx.threadId.trim() ? ctx.threadId.trim() : null,
        silent: Boolean(ctx.silent || meta?.silent),
        scheduleIds,
        startedAt: typeof ctx.startedAt === 'number' && Number.isFinite(ctx.startedAt) ? ctx.startedAt : 0,
      });
    }

    if (remaining.size > 0) {
      const legacyRows = await this.prisma.message.findMany({
        where: { id: { in: absorbedTurnIds }, channelId, senderAgentId: botId },
        select: { id: true, threadId: true, adapterMeta: true, card: true, createdAt: true },
      });
      for (const row of legacyRows) {
        const card = row.card as { triggerMessageId?: unknown; startedAt?: unknown } | null;
        const trigId = typeof card?.triggerMessageId === 'string' ? card.triggerMessageId.trim() : '';
        if (!trigId || !remaining.has(trigId)) continue;
        const meta =
          row.adapterMeta && typeof row.adapterMeta === 'object'
            ? (row.adapterMeta as Record<string, unknown>)
            : null;
        const scheduleIds = extractScheduleIdsFromMeta(meta);
        if (scheduleIds.length === 0) continue;
        remaining.delete(trigId);
        matched.set(trigId, {
          id: trigId,
          threadId: row.threadId ?? null,
          silent: Boolean(meta?.silent),
          scheduleIds,
          startedAt:
            typeof card?.startedAt === 'number' && Number.isFinite(card.startedAt)
              ? card.startedAt
              : row.createdAt.getTime(),
        });
      }
    }

    return [...matched.values()].sort((a, b) => a.startedAt - b.startedAt);
  }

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
    const foundMessageIds = new Set(triggerRows.map((row) => row.id));
    const missingTriggerIds = triggerMessageIds.filter((id) => !foundMessageIds.has(id));
    const syntheticTriggers =
      missingTriggerIds.length > 0
        ? await this.resolveAbsorbedScheduleTriggers({
            channelId: channelRow.id,
            botId,
            botExternalId: matchedAgent?.externalId ?? undefined,
            missingTriggerIds,
            absorbedTurnIds,
          })
        : [];
    if (triggerRows.length + syntheticTriggers.length !== triggerMessageIds.length) {
      throw new BadRequestException('One or more triggerMessageIds do not belong to this channel');
    }
    if (threadId) {
      const invalidScope =
        triggerRows.some((row) => row.threadId !== threadId && row.id !== threadId) ||
        syntheticTriggers.some((item) => item.threadId !== threadId);
      if (invalidScope) {
        throw new BadRequestException('One or more triggerMessageIds do not belong to this thread');
      }
    } else if (
      triggerRows.some((row) => row.threadId !== null) ||
      syntheticTriggers.some((item) => item.threadId !== null)
    ) {
      throw new BadRequestException('Top-level follow-up cannot reference threaded trigger messages');
    }

    const activeTriggerRows = triggerRows.filter((row) => row.deletedAt === null);
    if (activeTriggerRows.length === 0 && syntheticTriggers.length === 0) {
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

    const latestRealTrigger = activeTriggerRows[activeTriggerRows.length - 1];
    const latestSyntheticTrigger = syntheticTriggers[syntheticTriggers.length - 1];
    const latestTriggerId = latestRealTrigger?.id ?? latestSyntheticTrigger!.id;
    const activeIdSet = new Set([
      ...activeTriggerRows.map((row) => row.id),
      ...syntheticTriggers.map((item) => item.id),
    ]);
    const activeTriggerMessageIds = triggerMessageIds.filter((id) => activeIdSet.has(id));
    const coalescedScheduleIds = [...new Set(syntheticTriggers.flatMap((item) => item.scheduleIds))];
    const allSilent =
      activeTriggerRows.length === 0 &&
      syntheticTriggers.length > 0 &&
      syntheticTriggers.every((item) => item.silent);
    const turnId = randomUUID();
    const startedAt = Date.now();
    const initialAdapterMeta: Record<string, unknown> = {
      ...(nextHop > 0 ? { agentMentionHop: nextHop } : {}),
      ...(parentTurnId ? { coalescedParentTurnId: parentTurnId } : {}),
      ...(absorbedTurnIds.length > 0 ? { coalescedFromTurnIds: absorbedTurnIds } : {}),
      ...(coalescedScheduleIds.length > 0 ? { coalescedScheduleIds } : {}),
      ...(allSilent ? { silent: true } : {}),
      coalescedTriggerMessageIds: activeTriggerMessageIds,
    };
    const context: AsyncAgentTurnContext = {
      threadId,
      triggerMessageId: latestTriggerId,
      agentRequestId: null,
      attachmentSourceId: latestRealTrigger?.id ?? null,
      botId,
      botName: matchedAgent?.name || botId,
      startedAt,
      phase: 'thinking',
      initialAdapterMeta,
      nextHop,
      ...(allSilent ? { silent: true } : {}),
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

    if (!allSilent) {
      await this.broadcast.broadcastChannel(
        { type: 'agent.working', payload: this.turnState.toPublicWorkingTurn(workingTurn) },
        channelRow,
      );
    }
    if (latestRealTrigger) {
      await this.turnReactions.markTurnWorking({
        messageId: latestRealTrigger.id,
        channel: channelRow,
        botId,
        useAsyncPush: true,
      });
    }

    const history = await this.contextBuilder.buildHistoryForTurn({
      channelId: channelRow.id,
      threadId,
      ...(latestRealTrigger ? { excludeMessageId: latestRealTrigger.id } : {}),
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
