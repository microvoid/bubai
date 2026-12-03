import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, type ChatPrismaClient } from '@buzz-botmux/db';
import { PRISMA_CLIENT } from '../../../common/constants/injection-tokens.js';
import { AppConfigService } from '../../../config/app-config.service.js';
import { BroadcastService } from '../../../realtime/broadcast.service.js';
import { ChannelAccessPolicy } from '../../channels/policies/channel-access.policy.js';
import { CronSchedulePolicy } from '../policies/cron-schedule.policy.js';
import { ScheduleSpecPolicy } from '../policies/schedule-spec.policy.js';
import { AgentScheduleRunnerService } from './agent-schedule-runner.service.js';

export type AgentScheduleRow = NonNullable<
  Awaited<ReturnType<ChatPrismaClient['agentSchedule']['findUnique']>>
>;

export type AgentScheduleRunRow = NonNullable<
  Awaited<ReturnType<ChatPrismaClient['agentScheduleRun']['findUnique']>>
>;

export type ScheduleKind = 'interval' | 'cron' | 'once';

export interface CreateAgentScheduleInput {
  channelId: string;
  threadId?: string | null;
  botId: string;
  createdByUserId?: string | null;
  title?: string | null;
  prompt: string;
  scheduleKind?: ScheduleKind;
  kind?: ScheduleKind;
  intervalSec?: number | null;
  cronExpr?: string | null;
  timezone?: string | null;
  timeZone?: string | null;
  runAt?: string | Date | null;
  delaySec?: number | null;
  expiresAt?: string | Date | null;
  silent?: boolean;
  maxRuns?: number | null;
}

export interface UpdateAgentScheduleInput {
  enabled?: boolean;
  title?: string | null;
  prompt?: string;
  scheduleKind?: ScheduleKind;
  kind?: ScheduleKind;
  intervalSec?: number | null;
  cronExpr?: string | null;
  timezone?: string | null;
  timeZone?: string | null;
  runAt?: string | Date | null;
  delaySec?: number | null;
  expiresAt?: string | Date | null;
  silent?: boolean;
  maxRuns?: number | null;
}

const MAX_SCHEDULES_PER_CHANNEL = 20;

function parseOptionalDate(value: string | Date | null | undefined, label: string): Date | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) throw new BadRequestException(`Invalid ${label}`);
  return date;
}

@Injectable()
export class AgentSchedulesService {
  private readonly logger = new Logger(AgentSchedulesService.name);

  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    private readonly config: AppConfigService,
    private readonly channelAccess: ChannelAccessPolicy,
    private readonly broadcast: BroadcastService,
    private readonly runner: AgentScheduleRunnerService,
  ) {}

  formatSchedule(row: AgentScheduleRow) {
    return {
      id: row.id,
      channelId: row.channelId,
      threadId: row.threadId ?? null,
      botId: row.botId,
      createdByUserId: row.createdByUserId ?? null,
      title: row.title ?? null,
      prompt: row.prompt,
      scheduleKind: (row.scheduleKind || 'interval') as ScheduleKind,
      intervalSec: row.intervalSec,
      cronExpr: row.cronExpr ?? null,
      timezone: row.timezone || this.config.defaultScheduleTimeZone,
      runAt: row.runAt?.toISOString() ?? null,
      expiresAt: row.expiresAt?.toISOString() ?? null,
      silent: row.silent,
      enabled: row.enabled,
      nextRunAt: row.nextRunAt?.toISOString() ?? null,
      lastRunAt: row.lastRunAt?.toISOString() ?? null,
      lastRunStatus: row.lastRunStatus ?? null,
      lastTurnId: row.lastTurnId ?? null,
      consecutiveFailures: row.consecutiveFailures,
      runCount: row.runCount,
      maxRuns: row.maxRuns ?? null,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  formatRun(row: AgentScheduleRunRow) {
    return {
      id: row.id,
      scheduleId: row.scheduleId,
      turnId: row.turnId ?? null,
      messageId: row.messageId ?? null,
      status: row.status,
      error: row.error ?? null,
      startedAt: row.startedAt.toISOString(),
      finishedAt: row.finishedAt?.toISOString() ?? null,
    };
  }

  private resolveScheduleTiming(params: {
    scheduleKind: ScheduleKind;
    intervalSec?: number | null;
    cronExpr?: string | null;
    timezone?: string | null;
    runAt?: string | Date | null;
    delaySec?: number | null;
    now?: Date;
  }): {
    scheduleKind: ScheduleKind;
    intervalSec: number;
    cronExpr: string | null;
    timezone: string;
    runAt: Date | null;
    nextRunAt: Date;
  } {
    const now = params.now ?? new Date();
    const minSec = this.config.scheduleMinIntervalSec;
    let tz: string;
    try {
      tz = CronSchedulePolicy.assertValidTimeZone(params.timezone?.trim() || this.config.defaultScheduleTimeZone);
    } catch (err) {
      throw new BadRequestException(err instanceof Error ? err.message : 'Invalid timezone');
    }

    if (params.scheduleKind === 'cron') {
      const expr = params.cronExpr?.trim();
      if (!expr) throw new BadRequestException('cronExpr is required for cron schedules');
      try {
        CronSchedulePolicy.parseCronExpression(expr);
        const next = CronSchedulePolicy.nextCronDate(expr, tz, now);
        return { scheduleKind: 'cron', intervalSec: 0, cronExpr: expr, timezone: tz, runAt: null, nextRunAt: next };
      } catch (err) {
        throw new BadRequestException(err instanceof Error ? err.message : 'Invalid cron expression');
      }
    }

    if (params.scheduleKind === 'once') {
      let target: Date;
      if (params.delaySec !== undefined && params.delaySec !== null) {
        const delaySec = Math.floor(Number(params.delaySec));
        if (!Number.isFinite(delaySec) || delaySec < minSec) {
          throw new BadRequestException(`delaySec must be at least ${minSec}`);
        }
        target = new Date(now.getTime() + delaySec * 1000);
      } else {
        if (!params.runAt) throw new BadRequestException('runAt or delaySec is required for once schedules');
        try {
          target = ScheduleSpecPolicy.parseRunAtInput(params.runAt, tz);
        } catch (err) {
          throw new BadRequestException(err instanceof Error ? err.message : 'Invalid runAt');
        }
        if (target.getTime() <= now.getTime()) {
          throw new BadRequestException('runAt must be in the future');
        }
      }
      return { scheduleKind: 'once', intervalSec: 0, cronExpr: null, timezone: tz, runAt: target, nextRunAt: target };
    }

    const sec = Math.floor(Number(params.intervalSec));
    if (!Number.isFinite(sec) || sec < minSec) {
      throw new BadRequestException(`intervalSec must be at least ${minSec}`);
    }
    return {
      scheduleKind: 'interval',
      intervalSec: sec,
      cronExpr: null,
      timezone: tz,
      runAt: null,
      nextRunAt: new Date(now.getTime() + sec * 1000),
    };
  }

  private async emitScheduleEvent(type: 'schedule.updated' | 'schedule.deleted', channelId: string, payload: unknown) {
    const channelRow = await this.prisma.channel.findUnique({ where: { id: channelId } });
    if (!channelRow) return;
    await this.broadcast.broadcastChannel({ type, payload }, channelRow);
  }

  async createSchedule(input: CreateAgentScheduleInput) {
    const prompt = input.prompt?.trim();
    if (!prompt) throw new BadRequestException('prompt is required');
    const hasInterval = input.intervalSec !== undefined && input.intervalSec !== null;
    const hasCron = typeof input.cronExpr === 'string' && input.cronExpr.trim().length > 0;
    const hasRunAt = input.runAt !== undefined && input.runAt !== null && String(input.runAt).trim().length > 0;
    const hasDelay = input.delaySec !== undefined && input.delaySec !== null;
    const hasOnce = hasRunAt || hasDelay;
    const modeCount = Number(hasInterval) + Number(hasCron) + Number(hasOnce);
    if (modeCount > 1) {
      throw new BadRequestException('Specify only one schedule mode: intervalSec, cronExpr, or runAt/delaySec');
    }
    if (hasRunAt && hasDelay) {
      throw new BadRequestException('Specify either runAt or delaySec, not both');
    }

    const explicitKind = input.scheduleKind ?? input.kind;
    const inferredKind: ScheduleKind = explicitKind
      ?? (hasCron ? 'cron' : hasOnce ? 'once' : 'interval');
    if (inferredKind !== 'interval' && inferredKind !== 'cron' && inferredKind !== 'once') {
      throw new BadRequestException('scheduleKind must be interval, cron, or once');
    }
    const expiresAt = parseOptionalDate(input.expiresAt, 'expiresAt') ?? null;
    const timing = this.resolveScheduleTiming({
      scheduleKind: inferredKind,
      intervalSec: input.intervalSec,
      cronExpr: input.cronExpr,
      timezone: input.timezone ?? input.timeZone,
      runAt: input.runAt,
      delaySec: input.delaySec,
    });
    if (input.maxRuns !== undefined && input.maxRuns !== null && (!Number.isInteger(input.maxRuns) || input.maxRuns < 1)) {
      throw new BadRequestException('maxRuns must be a positive integer');
    }
    if (timing.scheduleKind === 'once' && input.maxRuns !== undefined && input.maxRuns !== null && input.maxRuns > 1) {
      throw new BadRequestException('One-shot schedules cannot have maxRuns > 1');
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
        title: input.title?.trim() || null,
        prompt,
        scheduleKind: timing.scheduleKind,
        intervalSec: timing.intervalSec,
        cronExpr: timing.cronExpr,
        timezone: timing.timezone,
        runAt: timing.runAt,
        expiresAt,
        silent: Boolean(input.silent),
        enabled: true,
        nextRunAt: timing.nextRunAt,
        maxRuns: timing.scheduleKind === 'once' ? 1 : (input.maxRuns ?? null),
      },
    });
    const formatted = this.formatSchedule(created);
    await this.emitScheduleEvent('schedule.updated', channelRow.id, { schedule: formatted });
    return formatted;
  }

  async getScheduleById(id: string) {
    const row = await this.prisma.agentSchedule.findUnique({ where: { id } });
    if (!row) throw new NotFoundException('Schedule not found');
    return row;
  }

  async listSchedules(channelId: string, botId?: string) {
    const rows = await this.prisma.agentSchedule.findMany({
      where: { channelId, ...(botId ? { botId } : {}) },
      orderBy: { createdAt: 'desc' },
    });
    return rows.map((row) => this.formatSchedule(row));
  }

  async listAgentSchedules(botId: string, organizationId?: string | null) {
    const rows = await this.prisma.agentSchedule.findMany({
      where: {
        botId,
        ...(organizationId ? { organizationId } : {}),
      },
      orderBy: [{ enabled: 'desc' }, { createdAt: 'desc' }],
    });
    return rows.map((row) => this.formatSchedule(row));
  }

  async listScheduleRuns(scheduleId: string, limit = 20) {
    const rows = await this.prisma.agentScheduleRun.findMany({
      where: { scheduleId },
      orderBy: { startedAt: 'desc' },
      take: Math.min(Math.max(limit, 1), 100),
    });
    return rows.map((row) => this.formatRun(row));
  }

  async updateSchedule(id: string, channelId: string, patch: UpdateAgentScheduleInput, botId?: string) {
    const existing = await this.prisma.agentSchedule.findFirst({ where: { id, channelId, ...(botId ? { botId } : {}) } });
    if (!existing) throw new NotFoundException('Schedule not found');

    const updates: Prisma.AgentScheduleUpdateInput = { updatedAt: new Date() };
    if (patch.title !== undefined) updates.title = patch.title?.trim() || null;
    if (patch.prompt !== undefined) {
      const trimmed = patch.prompt.trim();
      if (!trimmed) throw new BadRequestException('prompt cannot be empty');
      updates.prompt = trimmed;
    }
    const expiresAt = parseOptionalDate(patch.expiresAt, 'expiresAt');
    if (expiresAt !== undefined) updates.expiresAt = expiresAt;
    if (patch.silent !== undefined) updates.silent = Boolean(patch.silent);
    if (patch.maxRuns !== undefined) updates.maxRuns = patch.maxRuns;

    const explicitKind = patch.scheduleKind ?? patch.kind;
    const patchTz = patch.timezone ?? patch.timeZone;
    const timingChanged =
      explicitKind !== undefined ||
      patch.intervalSec !== undefined ||
      patch.cronExpr !== undefined ||
      patchTz !== undefined ||
      patch.runAt !== undefined ||
      patch.delaySec !== undefined;
    const inferredPatchKind: ScheduleKind | undefined = explicitKind
      ?? (patch.cronExpr !== undefined && patch.cronExpr !== null && patch.cronExpr.trim()
        ? 'cron'
        : patch.runAt !== undefined || patch.delaySec !== undefined
          ? 'once'
          : patch.intervalSec !== undefined
            ? 'interval'
            : undefined);
    const nextKind = (inferredPatchKind ?? existing.scheduleKind ?? 'interval') as ScheduleKind;
    const nextEnabled = patch.enabled ?? existing.enabled;

    if (timingChanged || patch.enabled === true) {
      const targetRunAt = patch.runAt !== undefined
        ? patch.runAt
        : nextKind === 'once'
          ? (existing.runAt ?? existing.nextRunAt)
          : null;
      const timing = this.resolveScheduleTiming({
        scheduleKind: nextKind,
        intervalSec: patch.intervalSec !== undefined ? patch.intervalSec : existing.intervalSec,
        cronExpr: patch.cronExpr !== undefined ? patch.cronExpr : existing.cronExpr,
        timezone: patchTz ?? existing.timezone,
        runAt: targetRunAt,
        delaySec: patch.delaySec,
      });
      updates.scheduleKind = timing.scheduleKind;
      updates.intervalSec = timing.intervalSec;
      updates.cronExpr = timing.cronExpr;
      updates.timezone = timing.timezone;
      updates.runAt = timing.runAt;
      if (timing.scheduleKind === 'once') {
        updates.maxRuns = 1;
      }
      if (nextEnabled) updates.nextRunAt = timing.nextRunAt;
    }

    if (patch.enabled !== undefined) {
      updates.enabled = Boolean(patch.enabled);
      if (patch.enabled) {
        updates.consecutiveFailures = 0;
      } else {
        updates.nextRunAt = null;
      }
    }

    const updated = await this.prisma.agentSchedule.update({ where: { id: existing.id }, data: updates });
    const formatted = this.formatSchedule(updated);
    await this.emitScheduleEvent('schedule.updated', existing.channelId, { schedule: formatted });
    return formatted;
  }

  async deleteSchedule(id: string, channelId: string, botId?: string) {
    const existing = await this.prisma.agentSchedule.findFirst({ where: { id, channelId, ...(botId ? { botId } : {}) } });
    if (!existing) throw new NotFoundException('Schedule not found');
    await this.prisma.agentSchedule.delete({ where: { id: existing.id } });
    await this.emitScheduleEvent('schedule.deleted', channelId, {
      scheduleId: id,
      channelId,
      botId: existing.botId,
    });
    return { ok: true, id };
  }

  async triggerNow(id: string, channelId: string, botId?: string) {
    const row = await this.prisma.agentSchedule.findFirst({ where: { id, channelId, ...(botId ? { botId } : {}) } });
    if (!row) throw new NotFoundException('Schedule not found');
    const result = await this.runner.runSchedule(row, false, (updated) =>
      this.emitScheduleEvent('schedule.updated', updated.channelId, { schedule: this.formatSchedule(updated) }),
    );
    return { ok: true, ...result };
  }

  async pollDueSchedules(): Promise<void> {
    const due = await this.prisma.agentSchedule.findMany({
      where: { enabled: true, nextRunAt: { lte: new Date() } },
      take: 10,
    });
    for (const schedule of due) {
      await this.runner
        .runSchedule(schedule, true, (updated) =>
          this.emitScheduleEvent('schedule.updated', updated.channelId, { schedule: this.formatSchedule(updated) }),
        )
        .catch((err) => {
          this.logger.warn(`Scheduled turn ${schedule.id} failed: ${err instanceof Error ? err.message : String(err)}`);
        });
    }
  }
}
