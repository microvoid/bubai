import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  Prisma,
  type AgentProgressSnapshot,
  type ChatPrismaClient,
  type MessageCardData,
} from '@bubai/db';
import type { BotmuxSession } from '@bubx/bot-adapters/runtimes/botmux/client';
import { finalizeProgressSnapshot } from '@bubx/bot-adapters/progress';
import { PRISMA_CLIENT } from '../../../common/constants/injection-tokens.js';
import {
  BOTMUX_RESULT_GRACE_MS,
  BOTMUX_TRIGGER_SUMMARY_PREFIX,
  SETTLEMENT_TX_OPTIONS,
} from '../../../common/constants/patterns.js';
import {
  EFFECTIVE_TURN_LAST_ACTIVITY_SQL,
  EFFECTIVE_TURN_STARTED_AT_SQL,
  SERVER_TIMEOUT_CONTENT,
  TurnTimeoutPolicy,
} from '../../../common/constants/turn-timeout.util.js';
import {
  MessageCreatedEvent,
  SessionsChangedEvent,
  type ChannelRow,
  type MessageRow,
} from '../../../common/events/domain-events.js';
import { EventNames } from '../../../common/events/event-names.js';
import { AppConfigService } from '../../../config/app-config.service.js';
import { BroadcastService } from '../../../realtime/broadcast.service.js';
import { MessageMapper } from '../../messages/mappers/message.mapper.js';
import { BotGatewayAdapter } from '../adapters/bot-gateway.adapter.js';
import { BotmuxAgentAdapter } from '../adapters/botmux-agent.adapter.js';
import { AntigravityResultService } from './antigravity-result.service.js';
import { AgentScheduleSettlementService } from './agent-schedule-settlement.service.js';
import { TurnReactionsService } from './turn-reactions.service.js';
import { TurnSettlementService } from './turn-settlement.service.js';
import { TurnStateService } from './turn-state.service.js';

const MESSAGE_COLS = Prisma.sql`
  id, channel_id AS "channelId", thread_id AS "threadId", reply_to_id AS "replyToId",
  agent_request_id AS "agentRequestId", sender_user_id AS "senderUserId",
  sender_agent_id AS "senderAgentId", content, card, attachments,
  botmux_session_id AS "botmuxSessionId", adapter_meta AS "adapterMeta",
  created_at AS "createdAt", updated_at AS "updatedAt", deleted_at AS "deletedAt"
`;

@Injectable()
export class BotmuxReconciliationService {
  private readonly logger = new Logger(BotmuxReconciliationService.name);

  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    private readonly config: AppConfigService,
    private readonly events: EventEmitter2,
    private readonly broadcast: BroadcastService,
    private readonly messageMapper: MessageMapper,
    private readonly turnReactions: TurnReactionsService,
    private readonly turnState: TurnStateService,
    private readonly turnSettlement: TurnSettlementService,
    private readonly botmuxAdapter: BotmuxAgentAdapter,
    private readonly antigravityResult: AntigravityResultService,
    private readonly scheduleSettlement: AgentScheduleSettlementService,
    @Optional() private readonly gatewayAdapter?: BotGatewayAdapter,
  ) {}

  async pollBotmuxTurns(): Promise<void> {
    if (!this.botmuxAdapter.isEnabled()) return;
    const prefixLike = `${BOTMUX_TRIGGER_SUMMARY_PREFIX}%`;
    const pending = await this.prisma.$queryRaw<MessageRow[]>(Prisma.sql`
      SELECT ${MESSAGE_COLS}
      FROM messages
      WHERE sender_agent_id IS NOT NULL
        AND deleted_at IS NULL
        AND card->>'status' = 'running'
        AND card->>'summary' LIKE ${prefixLike}
    `);
    let sessions: Promise<BotmuxSession[]> | undefined;
    const results = await Promise.allSettled(
      pending.map((row) =>
        this.reconcileBotmuxTurn(row, () => (sessions ??= this.botmuxAdapter.getSessions())),
      ),
    );
    for (const result of results) {
      if (result.status === 'rejected') {
        this.logger.error(`Botmux reply writeback failed: ${String(result.reason)}`);
      }
    }
    if (results.some((result) => result.status === 'fulfilled' && result.value)) {
      const latest = await (sessions ?? this.botmuxAdapter.getSessions());
      this.events.emit(EventNames.SessionsChanged, new SessionsChangedEvent(latest));
    }
  }

  async expireUntrackedBotTurns(): Promise<void> {
    const idleTimeoutMs = this.config.botTurnTimeoutMs;
    const maxDurationMs = this.config.botTurnMaxDurationMs;
    const hasIdleCap = typeof idleTimeoutMs === 'number' && idleTimeoutMs > 0;
    const hasMaxCap = typeof maxDurationMs === 'number' && maxDurationMs > 0;
    if (!hasIdleCap && !hasMaxCap) return;

    const now = Date.now();
    const idleCutoff = hasIdleCap ? new Date(now - idleTimeoutMs) : null;
    const maxCutoff = hasMaxCap ? new Date(now - maxDurationMs) : null;
    const timeoutCondition =
      idleCutoff && maxCutoff
        ? Prisma.sql`AND (${EFFECTIVE_TURN_LAST_ACTIVITY_SQL} < ${idleCutoff} OR ${EFFECTIVE_TURN_STARTED_AT_SQL} < ${maxCutoff})`
        : idleCutoff
          ? Prisma.sql`AND ${EFFECTIVE_TURN_LAST_ACTIVITY_SQL} < ${idleCutoff}`
          : Prisma.sql`AND ${EFFECTIVE_TURN_STARTED_AT_SQL} < ${maxCutoff}`;

    const prefixLike = `${BOTMUX_TRIGGER_SUMMARY_PREFIX}%`;
    const expired = await this.prisma.$queryRaw<MessageRow[]>(Prisma.sql`
      SELECT ${MESSAGE_COLS}
      FROM messages
      WHERE sender_agent_id IS NOT NULL
        AND deleted_at IS NULL
        ${timeoutCondition}
        AND card->>'status' = 'running'
        ${
          this.botmuxAdapter.isEnabled()
            ? Prisma.sql`AND (botmux_session_id IS NULL OR COALESCE(card->>'summary', '') NOT LIKE ${prefixLike})`
            : Prisma.empty
        }
    `);
    const results = await Promise.allSettled(
      expired.map(async (row) => {
        const startedAtMs = TurnTimeoutPolicy.resolveTurnStartedAtMs(row);
        const maxExpired = hasMaxCap && now - startedAtMs >= maxDurationMs;
        if (
          !maxExpired &&
          row.senderAgentId &&
          this.gatewayAdapter?.isTurnActiveOnConnectedBridge(row.senderAgentId, row.id)
        ) {
          await this.turnState.touchRunningTurn(row.id);
          return undefined;
        }
        return this.turnSettlement.settleBotTurn(row, {
          content: SERVER_TIMEOUT_CONTENT,
          status: 'timeout',
          timedOutBy: 'server',
        });
      }),
    );
    for (const result of results) {
      if (result.status === 'rejected') {
        this.logger.error(`Bot turn timeout writeback failed: ${String(result.reason)}`);
      }
    }

    const activeTurns = new Map(this.turnState.entries());
    const persistedTurns = await this.turnState.listPersistedAsyncTurns();
    for (const persisted of persistedTurns) {
      const local = activeTurns.get(persisted.turnId);
      activeTurns.set(persisted.turnId, {
        ...(local ?? persisted),
        lastActivityAt: Math.max(
          persisted.lastActivityAt ?? persisted.startedAt ?? 0,
          local?.lastActivityAt ?? local?.startedAt ?? 0,
        ),
      });
    }
    const scheduledRuns =
      (await this.prisma.agentScheduleRun?.findMany?.({
        where: { status: 'running', turnId: { not: null } },
        select: { turnId: true },
      })) ?? [];
    for (const run of scheduledRuns) {
      if (!run.turnId || activeTurns.has(run.turnId)) continue;
      const persisted = await this.turnState.loadPersistedAsyncTurn(run.turnId);
      if (!persisted) continue;
      activeTurns.set(run.turnId, persisted);
    }
    const expiredActiveTurns = [...activeTurns.values()].filter((turn) => {
      const startedAt = typeof turn.startedAt === 'number' ? turn.startedAt : 0;
      const lastActivity = typeof turn.lastActivityAt === 'number' ? turn.lastActivityAt : startedAt;
      const idleExpired = hasIdleCap && now - lastActivity >= idleTimeoutMs;
      const maxExpired = hasMaxCap && now - startedAt >= maxDurationMs;
      return idleExpired || maxExpired;
    });
    const activeResults = await Promise.allSettled(
      expiredActiveTurns.map(async (turn) => {
        const startedAt = typeof turn.startedAt === 'number' ? turn.startedAt : 0;
        const maxExpired = hasMaxCap && now - startedAt >= maxDurationMs;
        if (
          !maxExpired &&
          this.gatewayAdapter?.isTurnActiveOnConnectedBridge(turn.botId, turn.turnId)
        ) {
          await this.turnState.touchActiveTurn(turn);
          return undefined;
        }
        return this.turnSettlement.completeActiveWorkingTurn(turn, {
          content: SERVER_TIMEOUT_CONTENT,
          status: 'timeout',
          timedOutBy: 'server',
        });
      }),
    );
    for (const result of activeResults) {
      if (result.status === 'rejected') {
        this.logger.error(`Active working turn timeout writeback failed: ${String(result.reason)}`);
      }
    }
    await this.turnState.pruneStaleSettledAsyncTurns({ now, idleTimeoutMs, maxDurationMs });
  }

  private async reconcileBotmuxTurn(
    row: MessageRow,
    getSessions: () => Promise<BotmuxSession[]>,
  ): Promise<boolean> {
    const { botmuxSessionId: sessionId, senderAgentId: botId, channelId, card } = row;
    const triggerId = card?.summary?.slice(BOTMUX_TRIGGER_SUMMARY_PREFIX.length);
    if (!sessionId || !botId || !card || !triggerId) return false;

    const startedAtMs = TurnTimeoutPolicy.resolveTurnStartedAtMs(row);
    const lastActivityMs = TurnTimeoutPolicy.resolveTurnLastActivityMs(row);
    const age = Math.max(0, Date.now() - lastActivityMs);
    const result = await this.botmuxAdapter.pollTriggerResult(sessionId, triggerId).catch(() => undefined);
    const bot = this.botmuxAdapter.getCachedBots().find((item) => item.larkAppId === botId);
    const latestProgress: AgentProgressSnapshot | undefined = card.progress;
    let cachedSession: BotmuxSession | undefined;
    let sessionLoaded = false;
    const findSession = async (): Promise<BotmuxSession | undefined> => {
      if (!sessionLoaded) {
        sessionLoaded = true;
        cachedSession = (await getSessions().catch(() => [] as BotmuxSession[])).find(
          (item) => item.sessionId === sessionId,
        );
      }
      return cachedSession;
    };

    let content: string | undefined;
    let status: MessageCardData['status'] = 'failed';
    let settled = false;

    if (result?.state === 'completed') {
      const trimmedOutput = result.output?.content?.trim() || '';
      const hasTools = Boolean(latestProgress && (latestProgress.toolCount > 0 || latestProgress.steps.length > 0));
      content = trimmedOutput || (hasTools ? '' : '（任务已完成，无文本输出）');
      status = 'completed';
      settled = true;
    } else if (result?.state === 'interrupted') {
      content = result.output?.content?.trim() || '';
      status = 'interrupted';
      settled = true;
    } else if (result?.state === 'failed') {
      content = await this.antigravityResult.describeBotmuxTurnFailure(result);
      status = 'failed';
      settled = true;
    } else if (result?.state === 'not_found' && age >= BOTMUX_RESULT_GRACE_MS) {
      content = result.error || '未能获取本轮回复';
      status = 'failed';
      settled = true;
    } else if (
      result?.state === 'running' &&
      age >= BOTMUX_RESULT_GRACE_MS &&
      this.config.isLocalBotmux &&
      (!bot || bot.cliId === 'antigravity')
    ) {
      const session = await findSession();
      if (this.antigravityResult.isLocalAntigravitySession(session, botId)) {
        const sessionIdle = this.antigravityResult.isIdleLocalAntigravitySession(session, botId);
        const outcome = await this.antigravityResult.readAntigravityTurnOutcome({
          triggerId,
          botId,
          channelId,
          placeholderMessageId: row.id,
          createdAt: new Date(startedAtMs),
          requireSealedTurn: !sessionIdle,
        });
        if (outcome?.status === 'completed') {
          content = outcome.content;
          status = 'completed';
          settled = true;
        } else if (
          sessionIdle &&
          outcome?.status === 'no_reply' &&
          !session?.backgroundTaskCount &&
          !session?.busySinceAt
        ) {
          content = '会话已返回空闲，本轮未生成回复';
          status = 'failed';
          settled = true;
        }
      }
    }

    if (!settled) {
      const now = Date.now();
      const idleMs = now - lastActivityMs;
      const totalMs = now - startedAtMs;
      const idleTimeoutMs = this.config.botTurnTimeoutMs;
      const maxDurationMs = this.config.botTurnMaxDurationMs;

      if (typeof maxDurationMs === 'number' && maxDurationMs > 0 && totalMs >= maxDurationMs) {
        content = '等待回复超时';
        status = 'timeout';
        settled = true;
      } else if (typeof idleTimeoutMs === 'number' && idleTimeoutMs > 0 && idleMs >= idleTimeoutMs) {
        const liveSession = await findSession();
        const isSessionActive = Boolean(
          liveSession && (liveSession.busySinceAt || (liveSession.backgroundTaskCount ?? 0) > 0),
        );
        if (isSessionActive) {
          await this.turnState.touchRunningTurn(row.id);
        } else {
          content = '等待回复超时';
          status = 'timeout';
          settled = true;
        }
      }
    }
    if (!settled) {
      if (latestProgress) {
        await this.turnState.applyMessageProgress(row, latestProgress);
      }
      return false;
    }

    const settledProgress = finalizeProgressSnapshot(
      latestProgress,
      status === 'completed'
        ? 'completed'
        : status === 'interrupted'
          ? 'cancelled'
          : 'failed',
    );
    const finishedAt = Date.now();
    const startedAt = startedAtMs;
    const nextCard = {
      title: card.title,
      status,
      ...(card.parallel ? { parallel: true } : {}),
      ...(card.triggerMessageId ? { triggerMessageId: card.triggerMessageId } : {}),
      ...(card.attachmentSourceId ? { attachmentSourceId: card.attachmentSourceId } : {}),
      startedAt,
      finishedAt,
      summary: status === 'completed' ? `Botmux turn completed (${triggerId})` : content || status,
      ...(status === 'timeout' ? { timedOutBy: 'server' as const } : {}),
      ...(settledProgress ? { progress: settledProgress } : {}),
    };
    const outcome = await this.prisma.$transaction(async (tx) => {
      const [updated] = await tx.$queryRaw<MessageRow[]>(Prisma.sql`
        UPDATE messages
        SET content = ${content ?? ''}, card = ${JSON.stringify(nextCard)}::jsonb
        WHERE id = ${row.id}::uuid
          AND botmux_session_id = ${sessionId}
          AND deleted_at IS NULL
          AND card->>'status' = 'running'
          AND card->>'summary' = ${card.summary}
        RETURNING ${MESSAGE_COLS}
      `);
      if (!updated) return null;
      const schedule = await this.scheduleSettlement.settleRunInTransaction(tx, {
        turnId: row.id,
        status,
        messageId: row.id,
        error: status === 'completed' ? undefined : content,
        finishedAt: new Date(finishedAt),
      });
      return { updated, schedule };
    }, SETTLEMENT_TX_OPTIONS);
    if (!outcome) return false;
    const { updated } = outcome;
    await this.scheduleSettlement.emitUpdated(outcome.schedule);

    const reactions = (await this.messageMapper.getReactionsForMessages([updated.id])).get(updated.id) || [];
    const formatted = { ...this.messageMapper.formatMessageRow(updated, 0, reactions), justCompleted: true };
    await this.broadcast.broadcastChannel(
      {
        type: 'message.updated',
        payload: formatted,
      },
      updated.channelId,
    );
    await this.turnReactions.settleTurnReaction({
      messageId: card.triggerMessageId,
      channel: updated.channelId,
      botId,
      status,
      useAsyncPush: false,
    });
    if (status === 'completed' && updated.senderAgentId && updated.content.trim()) {
      const channelRow = (await this.prisma.channel.findUnique({
        where: { id: updated.channelId },
      })) as ChannelRow | null;
      if (channelRow && !channelRow.archived) {
        this.events.emit(
          EventNames.MessageCreated,
          new MessageCreatedEvent(channelRow, updated, formatted, {
            dispatchAgents: true,
            notifyMobile: false,
            broadcast: false,
          }),
        );
      }
    }
    return true;
  }
}
