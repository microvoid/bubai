import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { Prisma, type ChatPrismaClient } from '@bubai/db';
import { PRISMA_CLIENT } from '../../../common/constants/injection-tokens.js';
import type { ChannelRow } from '../../../common/events/domain-events.js';
import { AppConfigService } from '../../../config/app-config.service.js';
import { BroadcastService } from '../../../realtime/broadcast.service.js';
import { ChannelAccessPolicy } from '../../channels/policies/channel-access.policy.js';
import { AgentScheduleMapper } from '../mappers/agent-schedule.mapper.js';
import { ScheduleSpecPolicy, type ScheduleKind, type ScheduleSpecInput } from '../policies/schedule-spec.policy.js';
import { WorkspaceQuotaService } from '../../quotas/workspace-quota.service.js';
import { AgentScheduleRunnerService } from './agent-schedule-runner.service.js';
import { TurnStateService } from './turn-state.service.js';

export type AgentScheduleRow = NonNullable<
  Awaited<ReturnType<ChatPrismaClient['agentSchedule']['findUnique']>>
>;

export type AgentScheduleRunRow = NonNullable<
  Awaited<ReturnType<ChatPrismaClient['agentScheduleRun']['findUnique']>>
>;

export type { ScheduleKind } from '../policies/schedule-spec.policy.js';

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
  threadId?: string | null;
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

const MAX_SCHEDULES_PER_CHANNEL = 200;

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
    @Optional() private readonly workspaceQuota?: WorkspaceQuotaService,
    @Optional() private readonly turnState?: TurnStateService,
  ) {}

  formatSchedule(row: AgentScheduleRow, runningProgress?: unknown) {
    return AgentScheduleMapper.format(row, this.config.defaultScheduleTimeZone, runningProgress);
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

  private resolveScheduleSpec(input: ScheduleSpecInput) {
    try {
      return ScheduleSpecPolicy.resolveScheduleSpec(input, {
        minIntervalSec: this.config.scheduleMinIntervalSec,
        defaultTimeZone: this.config.defaultScheduleTimeZone,
      });
    } catch (err) {
      throw new BadRequestException(err instanceof Error ? err.message : 'Invalid schedule');
    }
  }

  private async emitScheduleEvent(type: 'schedule.updated' | 'schedule.deleted', channelId: string, payload: unknown) {
    const channelRow = await this.prisma.channel.findUnique({ where: { id: channelId } });
    if (!channelRow) return;
    await this.broadcast.broadcastChannel({ type, payload }, channelRow);
  }

  async createSchedule(input: CreateAgentScheduleInput) {
    const prompt = input.prompt?.trim();
    if (!prompt) throw new BadRequestException('prompt is required');
    const expiresAt = parseOptionalDate(input.expiresAt, 'expiresAt') ?? null;
    if (expiresAt && expiresAt.getTime() <= Date.now()) {
      throw new BadRequestException('expiresAt must be in the future');
    }
    const timing = this.resolveScheduleSpec(input);
    if (expiresAt && timing.nextRunAt.getTime() > expiresAt.getTime()) {
      throw new BadRequestException('First scheduled run is after expiresAt');
    }

    const channelRow = await this.prisma.channel.findUnique({ where: { id: input.channelId } });
    if (!channelRow) throw new NotFoundException('Channel not found');
    if (channelRow.archived) throw new BadRequestException('Channel is archived');
    if (!(await this.channelAccess.isBotChannelMember(channelRow.id, input.botId))) {
      throw new ForbiddenException('Agent is not a member of this channel');
    }

    if (channelRow.organizationId) {
      await this.workspaceQuota?.assertCanActivateSchedule(channelRow.organizationId, {
        checkCount: true,
        checkInterval: timing.scheduleKind !== 'once',
        scheduleKind: timing.scheduleKind,
        intervalSec: timing.intervalSec,
        cronExpr: timing.cronExpr,
        timezone: timing.timezone,
      });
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
        maxRuns: timing.maxRuns,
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
    const progressByTurnId = await AgentScheduleMapper.resolveRunningProgress(this.prisma, this.turnState, rows);
    return rows.map((row) =>
      this.formatSchedule(row, row.lastTurnId ? progressByTurnId.get(row.lastTurnId) : null),
    );
  }

  async listAgentSchedules(
    botId: string,
    organizationId?: string | null,
    viewerUserId?: string | null,
  ) {
    if (this.config.authRequired && !organizationId) {
      return [];
    }
    const rows = await this.prisma.agentSchedule.findMany({
      where: {
        botId,
        ...(organizationId ? { organizationId } : {}),
      },
      orderBy: [{ enabled: 'desc' }, { createdAt: 'desc' }],
    });
    if (rows.length === 0) return [];

    const channelIds = [...new Set(rows.map((row) => row.channelId))];
    const channels = await this.prisma.channel.findMany({
      where: { id: { in: channelIds } },
    });
    const visibleChannelIds = new Set<string>();
    for (const ch of channels) {
      const channelRow = ch as unknown as ChannelRow;
      if (
        this.channelAccess.channelBelongsToOrg(channelRow, organizationId) &&
        (await this.channelAccess.canReadChannel(channelRow, viewerUserId ?? null))
      ) {
        visibleChannelIds.add(ch.id);
      }
    }
    const visibleRows = rows.filter((row) => visibleChannelIds.has(row.channelId));
    const progressByTurnId = await AgentScheduleMapper.resolveRunningProgress(this.prisma, this.turnState, visibleRows);
    return visibleRows.map((row) =>
      this.formatSchedule(row, row.lastTurnId ? progressByTurnId.get(row.lastTurnId) : null),
    );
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
    if (patch.threadId !== undefined) updates.threadId = patch.threadId?.trim() || null;
    if (patch.title !== undefined) updates.title = patch.title?.trim() || null;
    if (patch.prompt !== undefined) {
      const trimmed = patch.prompt.trim();
      if (!trimmed) throw new BadRequestException('prompt cannot be empty');
      updates.prompt = trimmed;
    }
    const expiresAt = parseOptionalDate(patch.expiresAt, 'expiresAt');
    if (expiresAt !== undefined) updates.expiresAt = expiresAt;
    if (patch.silent !== undefined) updates.silent = Boolean(patch.silent);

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
    const effectiveExpiresAt = expiresAt !== undefined ? expiresAt : existing.expiresAt;
    if (nextEnabled && effectiveExpiresAt && effectiveExpiresAt.getTime() <= Date.now()) {
      throw new BadRequestException('Cannot enable an expired schedule');
    }
    if (patch.maxRuns !== undefined) {
      try {
        updates.maxRuns = ScheduleSpecPolicy.resolveMaxRuns(nextKind, patch.maxRuns);
      } catch (err) {
        throw new BadRequestException(err instanceof Error ? err.message : 'Invalid maxRuns');
      }
    }

    if (timingChanged || patch.enabled === true) {
      const targetRunAt = patch.runAt !== undefined
        ? patch.runAt
        : nextKind === 'once'
          ? (existing.runAt ?? existing.nextRunAt)
          : null;
      const timing = this.resolveScheduleSpec({
        scheduleKind: nextKind,
        timezone: patchTz ?? existing.timezone,
        maxRuns: patch.maxRuns !== undefined ? patch.maxRuns : nextKind === 'once' ? 1 : existing.maxRuns,
        // Stored rows retain empty fields for inactive modes; only resolve the selected mode.
        ...(nextKind === 'interval'
          ? { intervalSec: patch.intervalSec !== undefined ? patch.intervalSec : existing.intervalSec }
          : nextKind === 'cron'
            ? { cronExpr: patch.cronExpr !== undefined ? patch.cronExpr : existing.cronExpr }
            : patch.delaySec !== undefined && patch.delaySec !== null
              ? { delaySec: patch.delaySec, runAt: patch.runAt }
              : { runAt: targetRunAt }),
      });
      updates.scheduleKind = timing.scheduleKind;
      updates.intervalSec = timing.intervalSec;
      updates.cronExpr = timing.cronExpr;
      updates.timezone = timing.timezone;
      updates.runAt = timing.runAt;
      updates.maxRuns = timing.maxRuns;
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

    const isEnabling = !existing.enabled && nextEnabled;
    const shouldCheckInterval = (timingChanged || isEnabling) && nextKind !== 'once';
    if (isEnabling || shouldCheckInterval) {
      const orgId =
        existing.organizationId ??
        (await this.prisma.channel.findUnique({ where: { id: existing.channelId }, select: { organizationId: true } }))?.organizationId ??
        null;
      if (orgId) {
        const effectiveIntervalSec =
          typeof updates.intervalSec === 'number' ? updates.intervalSec : existing.intervalSec;
        const effectiveCronExpr =
          updates.cronExpr !== undefined ? (updates.cronExpr as string | null) : existing.cronExpr;
        const effectiveTimezone =
          typeof updates.timezone === 'string' ? updates.timezone : existing.timezone;
        await this.workspaceQuota?.assertCanActivateSchedule(orgId, {
          checkCount: isEnabling,
          checkInterval: shouldCheckInterval,
          scheduleKind: nextKind,
          intervalSec: effectiveIntervalSec,
          cronExpr: effectiveCronExpr,
          timezone: effectiveTimezone,
        });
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
      where: { enabled: true, nextRunAt: { lte: new Date() }, runs: { none: { status: 'running' } } },
      orderBy: { nextRunAt: 'asc' },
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
