import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { Prisma, type AsyncAgentTurnContext, type ChatPrismaClient } from '@buzz-botmux/db';
import type { BuzzTurnContext } from '@bubx/bot-adapters/runtimes/botmux/client';
import { PRISMA_CLIENT } from '../../../common/constants/injection-tokens.js';
import type { MessageRow } from '../../../common/events/domain-events.js';
import { AppConfigService } from '../../../config/app-config.service.js';
import { BroadcastService } from '../../../realtime/broadcast.service.js';
import { MessageMapper } from '../../messages/mappers/message.mapper.js';
import { AgentDispatcherService } from '../adapters/agent-dispatcher.service.js';
import { CronSchedulePolicy } from '../policies/cron-schedule.policy.js';
import { TurnSettlementService } from './turn-settlement.service.js';
import { TurnStateService } from './turn-state.service.js';

type AgentScheduleRow = NonNullable<
  Awaited<ReturnType<ChatPrismaClient['agentSchedule']['findUnique']>>
>;

const CONSECUTIVE_FAILURE_LIMIT = 3;

@Injectable()
export class AgentScheduleRunnerService {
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
    if (schedule.scheduleKind === 'cron' && schedule.cronExpr) {
      const next = CronSchedulePolicy.nextCronDate(
        schedule.cronExpr,
        schedule.timezone || this.config.defaultScheduleTimeZone,
        now,
      );
      if (schedule.expiresAt && next.getTime() > schedule.expiresAt.getTime()) return null;
      return next;
    }
    const next = new Date(now.getTime() + Math.max(1, schedule.intervalSec) * 1000);
    if (schedule.expiresAt && next.getTime() > schedule.expiresAt.getTime()) return null;
    return next;
  }

  async runSchedule(
    schedule: AgentScheduleRow,
    claimDue: boolean,
    emitUpdated: (row: AgentScheduleRow) => Promise<void>,
  ): Promise<{ status: string; turnId?: string; runId?: string }> {
    const now = new Date();
    if (claimDue && schedule.expiresAt && now.getTime() > schedule.expiresAt.getTime()) {
      const expired = await this.prisma.agentSchedule.update({
        where: { id: schedule.id },
        data: { enabled: false, nextRunAt: null, lastRunStatus: 'expired', updatedAt: now },
      });
      await emitUpdated(expired);
      return { status: 'expired' };
    }

    const nextRunCount = schedule.runCount + 1;
    const hitMaxRuns = (schedule.maxRuns !== null && nextRunCount >= schedule.maxRuns) || schedule.scheduleKind === 'once';
    const nextRunAt = hitMaxRuns ? null : this.computeNextAfterRun(schedule, now);
    const shouldDisableAfter = hitMaxRuns || nextRunAt === null;

    if (schedule.lastTurnId && this.turnState.hasActiveTurn(schedule.lastTurnId)) {
      if (claimDue) {
        const skipped = await this.prisma.agentSchedule.update({
          where: { id: schedule.id },
          data: { lastRunStatus: 'skipped', nextRunAt: this.computeNextAfterRun(schedule, now), updatedAt: now },
        });
        await emitUpdated(skipped);
      }
      return { status: 'skipped' };
    }

    if (claimDue) {
      const claimed = await this.prisma.agentSchedule.updateMany({
        where: { id: schedule.id, enabled: true, nextRunAt: { lte: now } },
        data: {
          lastRunAt: now,
          lastRunStatus: 'running',
          runCount: nextRunCount,
          enabled: shouldDisableAfter ? false : schedule.enabled,
          nextRunAt,
          updatedAt: now,
        },
      });
      if (claimed.count === 0) return { status: 'skipped' };
    } else {
      await this.prisma.agentSchedule.update({
        where: { id: schedule.id },
        data: {
          lastRunAt: now,
          lastRunStatus: 'running',
          runCount: nextRunCount,
          enabled: shouldDisableAfter ? false : schedule.enabled,
          ...(shouldDisableAfter ? { nextRunAt: null } : {}),
          updatedAt: now,
        },
      });
    }

    const channelRow = await this.prisma.channel.findUnique({ where: { id: schedule.channelId } });
    if (!channelRow || channelRow.archived) {
      await this.prisma.agentSchedule.update({
        where: { id: schedule.id },
        data: { enabled: false, lastRunStatus: 'skipped', updatedAt: new Date() },
      });
      return { status: 'skipped' };
    }

    const knownAgents = await this.dispatcher.listAgents();
    const agent = knownAgents.find((a) => a.id === schedule.botId);
    if (!agent || !agent.online) {
      await this.prisma.agentSchedule.update({
        where: { id: schedule.id },
        data: { lastRunStatus: 'skipped', updatedAt: new Date() },
      });
      return { status: 'skipped' };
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

    const turnStartedAt = Date.now();
    const triggerMessageId = randomUUID();
    const replyThreadId = schedule.threadId ?? null;
    const channelReplyMode = (channelRow.replyMode === 'channel' || channelRow.replyMode === 'thread' || channelRow.replyMode === 'auto')
      ? channelRow.replyMode
      : this.config.defaultReplyMode;
    const baseOutboundUrl = this.config.publicUrl;
    const scheduleLabel =
      schedule.scheduleKind === 'cron' && schedule.cronExpr
        ? `cron "${schedule.cronExpr}" (${schedule.timezone || this.config.defaultScheduleTimeZone})`
        : schedule.scheduleKind === 'once'
          ? `一次性提醒${schedule.runAt ? ` · ${schedule.runAt.toISOString()}` : ''}`
          : `每 ${schedule.intervalSec}s`;
    const prompt = `[定时任务 #${nextRunCount} · ${scheduleLabel}${schedule.title ? ` · ${schedule.title}` : ''}]\n${schedule.prompt}`;
    const useAsyncPush = Boolean(agent.capabilities?.includes('async_push')) || this.config.asyncPushEnabled;

    let turnId: string;
    let workingTurn: (AsyncAgentTurnContext & { turnId: string; channelId: string }) | undefined;

    const runRecord = await this.prisma.agentScheduleRun.create({
      data: { scheduleId: schedule.id, status: 'running', startedAt: now },
    });

    if (useAsyncPush) {
      turnId = randomUUID();
      const context: AsyncAgentTurnContext = {
        threadId: replyThreadId,
        triggerMessageId,
        agentRequestId: null,
        botId: agent.id,
        botName: agent.name,
        startedAt: turnStartedAt,
        phase: 'connecting',
        initialAdapterMeta: { scheduleId: schedule.id, scheduleRun: nextRunCount, scheduleRunId: runRecord.id },
        nextHop: 0,
      };
      await this.prisma.asyncAgentTurn.create({
        data: { id: turnId, channelId: channelRow.id, context: context as unknown as Prisma.InputJsonValue },
      });
      workingTurn = { ...context, turnId, channelId: channelRow.id };
      this.turnState.setActiveTurn(turnId, workingTurn);
      if (!schedule.silent) {
        await this.broadcast.broadcastChannel(
          { type: 'agent.working', payload: this.turnState.toPublicWorkingTurn(workingTurn) },
          channelRow,
        );
      }
    } else {
      const placeholder = await this.prisma.message.create({
        data: {
          channelId: channelRow.id,
          threadId: replyThreadId,
          senderAgentId: agent.id,
          content: '',
          adapterMeta: { scheduleId: schedule.id, scheduleRun: nextRunCount, scheduleRunId: runRecord.id } as unknown as Prisma.InputJsonValue,
          card: {
            title: agent.name,
            status: 'running',
            phase: 'connecting',
            triggerMessageId,
            startedAt: turnStartedAt,
          } as unknown as Prisma.InputJsonValue,
        },
      });
      turnId = placeholder.id;
      if (!schedule.silent) {
        await this.broadcast.broadcastChannel(
          {
            type: 'message.created',
            payload: this.messageMapper.formatMessageRow(placeholder as unknown as MessageRow),
          },
          channelRow,
        );
      }
    }

    await Promise.all([
      this.prisma.agentSchedule.update({
        where: { id: schedule.id },
        data: { lastTurnId: turnId, updatedAt: new Date() },
      }),
      this.prisma.agentScheduleRun.update({
        where: { id: runRecord.id },
        data: { turnId, messageId: useAsyncPush ? null : turnId },
      }),
    ]);

    const dispatched = await this.dispatcher.dispatchTurn({
      agent,
      turnId,
      channel: {
        id: channelRow.id,
        name: channelRow.name || channelRow.id,
        kind: channelRow.kind || 'channel',
        topic: channelRow.topic || '',
        replyMode: channelReplyMode,
      },
      ...(replyThreadId ? { threadId: replyThreadId } : {}),
      replyThreadId,
      triggerMessage: {
        id: triggerMessageId,
        senderId: schedule.createdByUserId || 'system:schedule',
        senderName: 'Schedule',
        content: prompt,
        attachments: [],
      },
      promptWithAttachments: prompt,
      history,
      outboundApi: {
        endpoint: `${baseOutboundUrl}/api/bot/messages`,
        progressEndpoint: `${baseOutboundUrl}/api/bot/messages/${turnId}/progress`,
        cliScriptPath: this.config.buzzSendCliPath,
        botId: agent.id,
        channelId: channelRow.id,
        ...(replyThreadId ? { threadId: replyThreadId } : {}),
        placeholderMessageId: turnId,
        ...(useAsyncPush ? { asyncPush: true } : {}),
      },
      turnStartedAt,
    });

    if (!dispatched.ok) {
      const failures = schedule.consecutiveFailures + 1;
      const shouldDisable = failures >= CONSECUTIVE_FAILURE_LIMIT;
      const failedRow = await this.prisma.agentSchedule.update({
        where: { id: schedule.id },
        data: {
          lastRunStatus: 'failed',
          consecutiveFailures: failures,
          ...(shouldDisable ? { enabled: false, nextRunAt: null } : {}),
          updatedAt: new Date(),
        },
      });
      await this.prisma.agentScheduleRun.update({
        where: { id: runRecord.id },
        data: { status: 'failed', error: dispatched.error || 'Scheduled turn dispatch failed', finishedAt: new Date() },
      });
      await emitUpdated(failedRow);

      if (workingTurn) {
        await this.turnSettlement.completeActiveWorkingTurn(workingTurn, {
          content: schedule.silent ? '' : (dispatched.error || 'Scheduled turn dispatch failed'),
          status: schedule.silent ? 'completed' : 'dispatch_failed',
        });
      } else {
        await this.prisma.message.updateMany({
          where: { id: turnId, card: { path: ['status'], equals: 'running' } },
          data: {
            content: dispatched.error || 'Scheduled turn dispatch failed',
            card: {
              title: agent.name,
              status: 'dispatch_failed',
              triggerMessageId,
              startedAt: turnStartedAt,
              finishedAt: Date.now(),
              summary: dispatched.error || 'Scheduled turn dispatch failed',
            } as unknown as Prisma.InputJsonValue,
          },
        });
      }
      return { status: 'failed', turnId, runId: runRecord.id };
    }

    const updated = await this.prisma.agentSchedule.update({
      where: { id: schedule.id },
      data: { lastRunStatus: 'completed', consecutiveFailures: 0, updatedAt: new Date() },
    });
    await this.prisma.agentScheduleRun.update({
      where: { id: runRecord.id },
      data: { status: 'completed', messageId: turnId, finishedAt: new Date() },
    });
    await emitUpdated(updated);

    return { status: 'dispatched', turnId, runId: runRecord.id };
  }
}
