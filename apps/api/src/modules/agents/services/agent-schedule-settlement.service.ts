import { Inject, Injectable, Logger } from '@nestjs/common';
import { type ChatPrismaClient, type Prisma } from '@bubai/db';
import { PRISMA_CLIENT } from '../../../common/constants/injection-tokens.js';
import { SETTLEMENT_TX_OPTIONS } from '../../../common/constants/patterns.js';
import { BroadcastService } from '../../../realtime/broadcast.service.js';
import { AgentScheduleMapper, type AgentScheduleRow } from '../mappers/agent-schedule.mapper.js';

export interface AgentScheduleRunCompletion {
  turnId: string;
  status: 'completed' | 'failed' | 'interrupted' | 'timeout' | 'dispatch_failed';
  messageId: string | null;
  error?: string;
  finishedAt?: Date;
}

@Injectable()
export class AgentScheduleSettlementService {
  private readonly logger = new Logger(AgentScheduleSettlementService.name);

  constructor(
    @Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient,
    private readonly broadcast: BroadcastService,
  ) {}

  async settleRun(input: AgentScheduleRunCompletion): Promise<void> {
    const schedule = await this.prisma.$transaction(
      (tx) => this.settleRunInTransaction(tx, input),
      SETTLEMENT_TX_OPTIONS,
    );
    await this.emitUpdated(schedule);
  }

  // The caller can commit the visible turn result and the schedule result together.
  async settleRunInTransaction(
    tx: Prisma.TransactionClient,
    input: AgentScheduleRunCompletion,
  ): Promise<AgentScheduleRow | null> {
    const run = await tx.agentScheduleRun.findFirst({
      where: { turnId: input.turnId, status: 'running' },
      select: { id: true, scheduleId: true },
    });
    if (!run) return null;

    const finishedAt = input.finishedAt ?? new Date();
    const completed = input.status === 'completed';
    const claimed = await tx.agentScheduleRun.updateMany({
      where: { id: run.id, status: 'running' },
      data: {
        status: completed ? 'completed' : 'failed',
        messageId: input.messageId,
        error: completed ? null : input.error || `Agent turn ${input.status}`,
        finishedAt,
      },
    });
    if (!claimed.count) return null;

    // An older turn may finish after an operator has started a newer run. Its
    // history is still settled, but it must not overwrite the current counters.
    const updated = await tx.agentSchedule.updateManyAndReturn({
      where: { id: run.scheduleId, lastTurnId: input.turnId },
      data: {
        lastRunStatus: completed ? 'completed' : 'failed',
        consecutiveFailures: completed ? 0 : { increment: 1 },
        updatedAt: finishedAt,
      },
    });
    let schedule = updated[0] ?? null;
    if (schedule && !completed && schedule.consecutiveFailures >= 3) {
      schedule = await tx.agentSchedule.update({
        where: { id: schedule.id },
        data: { enabled: false, nextRunAt: null },
      });
    }
    // Also refresh expanded history when the settled run was no longer latest.
    return schedule ?? tx.agentSchedule.findUnique({ where: { id: run.scheduleId } });
  }

  async emitUpdated(schedule: AgentScheduleRow | null): Promise<void> {
    if (!schedule) return;
    try {
      await this.broadcast.broadcastChannel(
        { type: 'schedule.updated', payload: { schedule: AgentScheduleMapper.format(schedule) } },
        schedule.channelId,
      );
    } catch (error) {
      // Persistence has committed; a failed websocket fanout must not make an
      // accepted terminal callback appear to have failed and get replayed.
      this.logger.warn(`Failed to broadcast schedule settlement ${schedule.id}: ${String(error)}`);
    }
  }
}
