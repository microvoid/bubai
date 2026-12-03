import { randomUUID } from 'node:crypto';
import { BadRequestException, ForbiddenException, Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Prisma, type AsyncAgentTurnContext, type ChatPrismaClient } from '@buzz-botmux/db';
import type { BuzzTurnContext } from '@bubx/bot-adapters/runtimes/botmux/client';
import { PRISMA_CLIENT } from '../../../common/constants/injection-tokens.js';
import type { MessageRow } from '../../../common/events/domain-events.js';
import { AppConfigService } from '../../../config/app-config.service.js';
import { BroadcastService } from '../../../realtime/broadcast.service.js';
import { ChannelAccessPolicy } from '../../channels/policies/channel-access.policy.js';
import { MessageMapper } from '../../messages/mappers/message.mapper.js';
import { AgentDispatcherService } from '../adapters/agent-dispatcher.service.js';
import { TurnSettlementService } from './turn-settlement.service.js';
import { TurnStateService } from './turn-state.service.js';

export type AgentScheduleRow = NonNullable<
  Awaited<ReturnType<ChatPrismaClient['agentSchedule']['findUnique']>>
>;

export interface CreateAgentScheduleInput {
  channelId: string;
  threadId?: string | null;
  botId: string;
  createdByUserId?: string | null;
  prompt: string;
  intervalSec: number;
  silent?: boolean;
  maxRuns?: number | null;
}

export interface UpdateAgentScheduleInput {
  enabled?: boolean;
  prompt?: string;
  intervalSec?: number;
  silent?: boolean;
  maxRuns?: number | null;
}

const MAX_SCHEDULES_PER_CHANNEL = 20;
const CONSECUTIVE_FAILURE_LIMIT = 3;

@Injectable()
export class AgentSchedulesService {
  private readonly logger = new Logger(AgentSchedulesService.name);

  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    private readonly config: AppConfigService,
    private readonly dispatcher: AgentDispatcherService,
    private readonly turnState: TurnStateService,
    private readonly turnSettlement: TurnSettlementService,
    private readonly channelAccess: ChannelAccessPolicy,
    private readonly broadcast: BroadcastService,
    private readonly messageMapper: MessageMapper,
  ) {}

  formatSchedule(row: AgentScheduleRow) {
    return {
      id: row.id, channelId: row.channelId, threadId: row.threadId ?? null,
      botId: row.botId, createdByUserId: row.createdByUserId ?? null,
      prompt: row.prompt, intervalSec: row.intervalSec, silent: row.silent, enabled: row.enabled,
      nextRunAt: row.nextRunAt?.toISOString() ?? null, lastRunAt: row.lastRunAt?.toISOString() ?? null,
      lastRunStatus: row.lastRunStatus ?? null, lastTurnId: row.lastTurnId ?? null,
      consecutiveFailures: row.consecutiveFailures, runCount: row.runCount, maxRuns: row.maxRuns ?? null,
      createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString(),
    };
  }

  async createSchedule(input: CreateAgentScheduleInput) {
    const prompt = input.prompt?.trim();
    if (!prompt) throw new BadRequestException('prompt is required');
    const minSec = this.config.scheduleMinIntervalSec;
    const intervalSec = Math.floor(Number(input.intervalSec));
    if (!Number.isFinite(intervalSec) || intervalSec < minSec) {
      throw new BadRequestException(`intervalSec must be at least ${minSec}`);
    }
    if (input.maxRuns !== undefined && input.maxRuns !== null && (!Number.isInteger(input.maxRuns) || input.maxRuns < 1)) {
      throw new BadRequestException('maxRuns must be a positive integer');
    }

    const channelRow = await this.prisma.channel.findUnique({ where: { id: input.channelId } });
    if (!channelRow) throw new NotFoundException('Channel not found');
    if (channelRow.archived) throw new BadRequestException('Channel is archived');
    if (!(await this.channelAccess.isBotChannelMember(channelRow.id, input.botId))) {
      throw new ForbiddenException('Agent is not a member of this channel');
    }

    const activeCount = await this.prisma.agentSchedule.count({ where: { channelId: channelRow.id, enabled: true } });
    if (activeCount >= MAX_SCHEDULES_PER_CHANNEL) {
      throw new BadRequestException(`Maximum ${MAX_SCHEDULES_PER_CHANNEL} active schedules per channel`);
    }

    const created = await this.prisma.agentSchedule.create({
      data: {
        organizationId: channelRow.organizationId,
        channelId: channelRow.id,
        threadId: input.threadId || null,
        botId: input.botId,
        createdByUserId: input.createdByUserId ?? null,
        prompt,
        intervalSec,
        silent: Boolean(input.silent),
        enabled: true,
        nextRunAt: new Date(Date.now() + intervalSec * 1000),
        maxRuns: input.maxRuns ?? null,
      },
    });
    return this.formatSchedule(created);
  }

  async listSchedules(channelId: string, botId?: string) {
    const rows = await this.prisma.agentSchedule.findMany({
      where: { channelId, ...(botId ? { botId } : {}) },
      orderBy: { createdAt: 'desc' },
    });
    return rows.map((row) => this.formatSchedule(row));
  }

  async updateSchedule(id: string, channelId: string, patch: UpdateAgentScheduleInput, botId?: string) {
    const existing = await this.prisma.agentSchedule.findFirst({ where: { id, channelId, ...(botId ? { botId } : {}) } });
    if (!existing) throw new NotFoundException('Schedule not found');

    const updates: Prisma.AgentScheduleUpdateInput = { updatedAt: new Date() };
    let nextIntervalSec = existing.intervalSec;
    if (patch.prompt !== undefined) {
      const trimmed = patch.prompt.trim();
      if (!trimmed) throw new BadRequestException('prompt cannot be empty');
      updates.prompt = trimmed;
    }
    if (patch.intervalSec !== undefined) {
      const minSec = this.config.scheduleMinIntervalSec;
      const nextSec = Math.floor(Number(patch.intervalSec));
      if (!Number.isFinite(nextSec) || nextSec < minSec) {
        throw new BadRequestException(`intervalSec must be at least ${minSec}`);
      }
      nextIntervalSec = nextSec;
      updates.intervalSec = nextSec;
      if (patch.enabled ?? existing.enabled) updates.nextRunAt = new Date(Date.now() + nextSec * 1000);
    }
    if (patch.silent !== undefined) updates.silent = Boolean(patch.silent);
    if (patch.maxRuns !== undefined) updates.maxRuns = patch.maxRuns;
    if (patch.enabled !== undefined) {
      updates.enabled = Boolean(patch.enabled);
      if (patch.enabled) {
        updates.consecutiveFailures = 0;
        updates.nextRunAt = new Date(Date.now() + nextIntervalSec * 1000);
      }
    }

    const updated = await this.prisma.agentSchedule.update({ where: { id: existing.id }, data: updates });
    return this.formatSchedule(updated);
  }

  async deleteSchedule(id: string, channelId: string, botId?: string) {
    const deleted = await this.prisma.agentSchedule.deleteMany({ where: { id, channelId, ...(botId ? { botId } : {}) } });
    if (deleted.count === 0) throw new NotFoundException('Schedule not found');
    return { ok: true, id };
  }

  async triggerNow(id: string, channelId: string, botId?: string) {
    const row = await this.prisma.agentSchedule.findFirst({ where: { id, channelId, ...(botId ? { botId } : {}) } });
    if (!row) throw new NotFoundException('Schedule not found');
    const result = await this.runSchedule(row, false);
    return { ok: true, ...result };
  }

  async pollDueSchedules(): Promise<void> {
    const due = await this.prisma.agentSchedule.findMany({
      where: { enabled: true, nextRunAt: { lte: new Date() } },
      take: 10,
    });
    for (const schedule of due) {
      await this.runSchedule(schedule, true).catch((err) => {
        this.logger.warn(`Scheduled turn ${schedule.id} failed: ${err instanceof Error ? err.message : String(err)}`);
      });
    }
  }

  private async runSchedule(schedule: AgentScheduleRow, claimDue: boolean): Promise<{ status: string; turnId?: string }> {
    const now = new Date();
    const nextRunCount = schedule.runCount + 1;
    const hitMaxRuns = schedule.maxRuns !== null && nextRunCount >= schedule.maxRuns;
    const nextRunAt = hitMaxRuns ? null : new Date(now.getTime() + schedule.intervalSec * 1000);

    // Overlap guard: skip if the previous scheduled turn is still actively running.
    if (schedule.lastTurnId && this.turnState.hasActiveTurn(schedule.lastTurnId)) {
      if (claimDue) {
        await this.prisma.agentSchedule.update({
          where: { id: schedule.id },
          data: {
            lastRunStatus: 'skipped',
            nextRunAt: new Date(now.getTime() + schedule.intervalSec * 1000),
            updatedAt: now,
          },
        });
      }
      return { status: 'skipped' };
    }

    // Atomically claim the due slot so concurrent ticks never double-fire.
    if (claimDue) {
      const claimed = await this.prisma.agentSchedule.updateMany({
        where: {
          id: schedule.id,
          enabled: true,
          nextRunAt: { lte: now },
        },
        data: {
          lastRunAt: now,
          lastRunStatus: 'running',
          runCount: nextRunCount,
          enabled: hitMaxRuns ? false : schedule.enabled,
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
          enabled: hitMaxRuns ? false : schedule.enabled,
          ...(hitMaxRuns ? { nextRunAt: null } : {}),
          updatedAt: now,
        },
      });
    }

    const channelRow = await this.prisma.channel.findUnique({
      where: { id: schedule.channelId },
    });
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

    // Load recent conversation history for progress context
    const recentRows = await this.prisma.message.findMany({
      where: {
        channelId: channelRow.id,
        threadId: schedule.threadId ?? null,
        deletedAt: null,
      },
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
    const prompt = `[定时任务 #${nextRunCount} · 每 ${schedule.intervalSec}s]\n${schedule.prompt}`;
    const useAsyncPush = Boolean(agent.capabilities?.includes('async_push')) || this.config.asyncPushEnabled;

    let turnId: string;
    let workingTurn: (AsyncAgentTurnContext & { turnId: string; channelId: string }) | undefined;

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
        initialAdapterMeta: { scheduleId: schedule.id, scheduleRun: nextRunCount },
        nextHop: 0,
      };
      await this.prisma.asyncAgentTurn.create({
        data: {
          id: turnId,
          channelId: channelRow.id,
          context: context as unknown as Prisma.InputJsonValue,
        },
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
          adapterMeta: { scheduleId: schedule.id, scheduleRun: nextRunCount } as unknown as Prisma.InputJsonValue,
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

    await this.prisma.agentSchedule.update({
      where: { id: schedule.id },
      data: { lastTurnId: turnId, updatedAt: new Date() },
    });

    const dispatched = await this.dispatcher.dispatchTurn({
      agent,
      turnId,
      channel: {
        id: channelRow.id,
        name: channelRow.soloTitle || channelRow.name || channelRow.id,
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
      await this.prisma.agentSchedule.update({
        where: { id: schedule.id },
        data: {
          lastRunStatus: 'failed',
          consecutiveFailures: failures,
          ...(shouldDisable ? { enabled: false, nextRunAt: null } : {}),
          updatedAt: new Date(),
        },
      });

      if (workingTurn) {
        await this.turnSettlement.completeActiveWorkingTurn(workingTurn, {
          content: schedule.silent ? '' : (dispatched.error || 'Scheduled turn dispatch failed'),
          status: schedule.silent ? 'completed' : 'dispatch_failed',
        });
      } else {
        await this.prisma.message.updateMany({
          where: {
            id: turnId,
            card: { path: ['status'], equals: 'running' },
          },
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
      return { status: 'failed', turnId };
    }

    await this.prisma.agentSchedule.update({
      where: { id: schedule.id },
      data: { lastRunStatus: 'completed', consecutiveFailures: 0, updatedAt: new Date() },
    });

    return { status: 'dispatched', turnId };
  }
}
