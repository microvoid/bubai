import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { Prisma, type AsyncAgentTurnContext, type ChatPrismaClient } from '@bubai/db';
import type { BuzzTurnContext } from '@bubx/bot-adapters/runtimes/botmux/client';
import { PRISMA_CLIENT } from '../../../common/constants/injection-tokens.js';
import {
  BOTMUX_TRIGGER_SUMMARY_PREFIX,
  SETTLEMENT_TX_OPTIONS,
} from '../../../common/constants/patterns.js';
import type { MessageRow } from '../../../common/events/domain-events.js';
import { AppConfigService } from '../../../config/app-config.service.js';
import { BroadcastService } from '../../../realtime/broadcast.service.js';
import { MessageMapper } from '../../messages/mappers/message.mapper.js';
import { AgentDispatcherService } from '../adapters/agent-dispatcher.service.js';
import type { AgentScheduleRow } from '../mappers/agent-schedule.mapper.js';
import { ScheduleSpecPolicy } from '../policies/schedule-spec.policy.js';
import { TurnSettlementService } from './turn-settlement.service.js';
import { TurnStateService } from './turn-state.service.js';

const OFFLINE_RETRY_MS = 30_000;

@Injectable()
export class AgentScheduleRunnerService {
  private readonly logger = new Logger(AgentScheduleRunnerService.name);

  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    private readonly config: AppConfigService,
    private readonly dispatcher: AgentDispatcherService,
    private readonly turnState: TurnStateService,
    private readonly turnSettlement: TurnSettlementService,
    private readonly broadcast: BroadcastService,
    private readonly messageMapper: MessageMapper,
  ) {}

  private computeNextAfterRun(schedule: AgentScheduleRow, now: Date): Date | null {
    if (schedule.scheduleKind === 'once') return null;
    const next = ScheduleSpecPolicy.computeNextRunAt(schedule, now);
    return next && (!schedule.expiresAt || next <= schedule.expiresAt) ? next : null;
  }

  private claimWhere(schedule: AgentScheduleRow, claimDue: boolean, now: Date): Prisma.AgentScheduleWhereInput {
    return {
      id: schedule.id,
      // Reject stale manual requests as well as competing scheduler workers.
      updatedAt: schedule.updatedAt,
      runCount: schedule.runCount,
      lastTurnId: schedule.lastTurnId,
      runs: { none: { status: 'running' } },
      ...(claimDue ? { enabled: true, nextRunAt: { lte: now } } : {}),
    };
  }

  private async emitUpdated(
    row: AgentScheduleRow,
    emit: (row: AgentScheduleRow) => Promise<void>,
  ): Promise<void> {
    try {
      await emit(row);
    } catch (error) {
      this.logger.warn(`Failed to broadcast schedule ${row.id}: ${String(error)}`);
    }
  }

  private async skipUnavailable(
    schedule: AgentScheduleRow,
    claimDue: boolean,
    now: Date,
    reason: string,
    terminalStatus: 'expired' | 'skipped' | null,
    emit: (row: AgentScheduleRow) => Promise<void>,
  ): Promise<{ status: string; runId?: string }> {
    const retryAt = new Date(Math.min(now.getTime() + OFFLINE_RETRY_MS, schedule.expiresAt?.getTime() ?? Infinity));
    const coalesceOfflineRetry = terminalStatus === null && claimDue && schedule.lastRunStatus === 'skipped';
    const result = await this.prisma.$transaction(async (tx) => {
      const rows = await tx.agentSchedule.updateManyAndReturn({
        where: this.claimWhere(schedule, claimDue, now),
        data: {
          lastRunStatus: terminalStatus ?? 'skipped',
          ...(terminalStatus ? { enabled: false, nextRunAt: null } : claimDue ? { nextRunAt: retryAt } : {}),
          updatedAt: now,
        },
      });
      if (!rows[0]) return null;
      if (coalesceOfflineRetry) {
        return { schedule: rows[0], run: null };
      }
      const run = await tx.agentScheduleRun.create({
        data: { scheduleId: schedule.id, status: 'skipped', error: reason, startedAt: now, finishedAt: now },
      });
      return { schedule: rows[0], run };
    }, SETTLEMENT_TX_OPTIONS);
    if (!result) return { status: 'skipped' };
    await this.emitUpdated(result.schedule, emit);
    return { status: terminalStatus ?? 'skipped', ...(result.run ? { runId: result.run.id } : {}) };
  }

  async runSchedule(
    schedule: AgentScheduleRow,
    claimDue: boolean,
    emitUpdated: (row: AgentScheduleRow) => Promise<void>,
  ): Promise<{ status: string; turnId?: string; runId?: string }> {
    const now = new Date();
    if (schedule.expiresAt && now >= schedule.expiresAt) {
      return this.skipUnavailable(schedule, claimDue, now, 'Schedule expired', 'expired', emitUpdated);
    }

    const channelRow = await this.prisma.channel.findUnique({ where: { id: schedule.channelId } });
    if (!channelRow || channelRow.archived) {
      return this.skipUnavailable(schedule, claimDue, now, 'Channel unavailable or archived', 'skipped', emitUpdated);
    }
    const agent = (
      await this.dispatcher.listAgents(channelRow.organizationId ?? schedule.organizationId)
    ).find((a) => a.id === schedule.botId);
    if (!agent?.online) {
      // An unavailable bot is not an execution. Keep once/maxRuns intact and
      // retry automatically; leave an observable history entry for the delay.
      return this.skipUnavailable(schedule, claimDue, now, 'Bot offline; waiting for retry', null, emitUpdated);
    }

    const recentRows = await this.prisma.message.findMany({
      where: { channelId: channelRow.id, threadId: schedule.threadId ?? null, deletedAt: null },
      orderBy: { createdAt: 'desc' },
      take: 10,
    });
    const history: BuzzTurnContext['messages'] = recentRows
      .reverse()
      .filter((r) => (r.card as { status?: string } | null)?.status !== 'running' && r.content.trim().length > 0)
      .map((r) => ({
        sender: r.senderAgentId || r.senderUserId || 'User',
        role: r.senderAgentId ? ('agent' as const) : ('human' as const),
        content: r.content,
      }));

    const turnId = randomUUID();
    const runId = randomUUID();
    const triggerMessageId = randomUUID();
    const turnStartedAt = now.getTime();
    const replyThreadId = schedule.threadId ?? null;
    const useAsyncPush = this.config.asyncPushEnabled && Boolean(agent.capabilities?.includes('async_push'));
    const nextRunCount = schedule.runCount + 1;
    const hitMaxRuns = (schedule.maxRuns !== null && nextRunCount >= schedule.maxRuns) || schedule.scheduleKind === 'once';
    const nextRunAt = hitMaxRuns ? null : this.computeNextAfterRun(schedule, now);
    const shouldDisableAfter = hitMaxRuns || nextRunAt === null;
    const adapterMeta = {
      scheduleId: schedule.id,
      scheduleRun: nextRunCount,
      scheduleRunId: runId,
      ...(schedule.silent ? { silent: true } : {}),
    };
    const context: AsyncAgentTurnContext = {
      threadId: replyThreadId,
      triggerMessageId,
      agentRequestId: null,
      botId: agent.id,
      botName: agent.name,
      startedAt: turnStartedAt,
      phase: 'connecting',
      initialAdapterMeta: adapterMeta,
      nextHop: 0,
      ...(schedule.silent ? { silent: true } : {}),
    };

    // The claim, durable running lock, and turn are one transaction. A restart
    // can recover the pending turn, and every entry point shares this lock.
    const claimed = await this.prisma.$transaction(async (tx) => {
      const rows = await tx.agentSchedule.updateManyAndReturn({
        where: this.claimWhere(schedule, claimDue, now),
        data: {
          lastRunAt: now,
          lastRunStatus: 'running',
          lastTurnId: turnId,
          runCount: { increment: 1 },
          enabled: shouldDisableAfter ? false : schedule.enabled,
          ...(shouldDisableAfter ? { nextRunAt: null } : claimDue ? { nextRunAt } : {}),
          updatedAt: now,
        },
      });
      if (!rows[0]) return null;
      await tx.agentScheduleRun.create({
        data: { id: runId, scheduleId: schedule.id, turnId, messageId: useAsyncPush ? null : turnId, status: 'running', startedAt: now },
      });
      if (useAsyncPush) {
        await tx.asyncAgentTurn.create({
          data: { id: turnId, channelId: channelRow.id, context: context as unknown as Prisma.InputJsonValue },
        });
        return { schedule: rows[0], placeholder: null };
      }
      const placeholder = await tx.message.create({
        data: {
          id: turnId,
          channelId: channelRow.id,
          threadId: replyThreadId,
          senderAgentId: agent.id,
          content: '',
          adapterMeta,
          card: { title: agent.name, status: 'running', phase: 'connecting', triggerMessageId, startedAt: turnStartedAt },
        },
      });
      return { schedule: rows[0], placeholder };
    }, SETTLEMENT_TX_OPTIONS);
    if (!claimed) return { status: 'skipped' };

    const workingTurn = { ...context, turnId, channelId: channelRow.id };
    if (useAsyncPush) this.turnState.setActiveTurn(turnId, workingTurn);
    await this.emitUpdated(claimed.schedule, emitUpdated);

    const channelReplyMode = (channelRow.replyMode === 'channel' || channelRow.replyMode === 'thread' || channelRow.replyMode === 'auto')
      ? channelRow.replyMode
      : this.config.defaultReplyMode;
    const scheduleHeader = ScheduleSpecPolicy.formatSchedulePromptHeader(schedule, nextRunCount, schedule.title);
    const silentNote = schedule.silent
      ? '\n[静默模式] 该定时任务运行在 silent 静默模式，常规最终回复文本会被自动静默抑制，仅在确需通知人类时调用 `bub chat post`。'
      : '';
    const prompt = `${scheduleHeader}${silentNote}\n${schedule.prompt}`;
    let dispatchError: string | undefined;
    try {
      if (!schedule.silent) {
        if (useAsyncPush) {
          await this.broadcast.broadcastChannel(
            { type: 'agent.working', payload: this.turnState.toPublicWorkingTurn(workingTurn) }, channelRow,
          );
        } else if (claimed.placeholder) {
          await this.broadcast.broadcastChannel({
            type: 'message.created',
            payload: this.messageMapper.formatMessageRow(claimed.placeholder as unknown as MessageRow),
          }, channelRow);
        }
      }
      const dispatched = await this.dispatcher.dispatchTurn({
        agent,
        turnId,
        channel: {
          id: channelRow.id, name: channelRow.name || channelRow.id, kind: channelRow.kind || 'channel',
          topic: channelRow.topic || '', replyMode: channelReplyMode,
        },
        ...(replyThreadId ? { threadId: replyThreadId } : {}),
        replyThreadId,
        triggerMessage: {
          id: triggerMessageId, senderId: schedule.createdByUserId || 'system:schedule',
          senderName: 'Schedule', content: prompt, attachments: [],
        },
        promptWithAttachments: prompt,
        history,
        outboundApi: {
          endpoint: `${this.config.publicUrl}/api/bot/messages`,
          progressEndpoint: `${this.config.publicUrl}/api/bot/messages/${turnId}/progress`,
          cliScriptPath: this.config.buzzSendCliPath, botId: agent.id, channelId: channelRow.id,
          ...(replyThreadId ? { threadId: replyThreadId } : {}),
          placeholderMessageId: turnId,
          ...(useAsyncPush ? { asyncPush: true } : {}),
        },
        turnStartedAt,
      });
      if (!dispatched.ok) dispatchError = dispatched.error || 'Scheduled turn dispatch failed';
      if (dispatched.ok && !useAsyncPush && dispatched.triggerId && dispatched.sessionId) {
        // Botmux reports its result through polling. Retain the lookup keys
        // without overwriting a completion that arrived during dispatch.
        const cardUpdate = JSON.stringify({
          phase: 'thinking',
          summary: `${BOTMUX_TRIGGER_SUMMARY_PREFIX}${dispatched.triggerId}`,
          ...(dispatched.parallel ? { parallel: true } : {}),
        });
        await this.prisma.$executeRaw(Prisma.sql`
          UPDATE messages
          SET botmux_session_id = ${dispatched.sessionId},
              card = card || ${cardUpdate}::jsonb
          WHERE id = ${turnId}::uuid
            AND deleted_at IS NULL
            AND card->>'status' = 'running'
        `);
      }
    } catch (error) {
      dispatchError = error instanceof Error ? error.message : String(error);
    }
    if (dispatchError) {
      const completion = { content: dispatchError, status: 'dispatch_failed' as const };
      if (useAsyncPush) {
        await this.turnSettlement.completeActiveWorkingTurn(workingTurn, completion);
      } else if (claimed.placeholder) {
        await this.turnSettlement.settleBotTurn(claimed.placeholder as unknown as MessageRow, completion);
      }
      return { status: 'failed', turnId, runId };
    }

    // Accepted by a transport is still running. Only real turn settlement can
    // finish the run, reset failures, or trip the consecutive-failure breaker.
    return { status: 'dispatched', turnId, runId };
  }
}
