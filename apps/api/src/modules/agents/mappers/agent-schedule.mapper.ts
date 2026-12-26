import { Injectable } from '@nestjs/common';
import type { AsyncAgentTurnContext, ChatPrismaClient } from '@bubai/db';
import { UUID_REGEX } from '../../../common/constants/patterns.js';
import type { TurnStateService } from '../services/turn-state.service.js';

export type AgentScheduleRow = NonNullable<
  Awaited<ReturnType<ChatPrismaClient['agentSchedule']['findUnique']>>
>;

@Injectable()
export class AgentScheduleMapper {
  static async resolveRunningProgress(
    prisma: ChatPrismaClient,
    turnState: Pick<TurnStateService, 'getActiveTurn'> | undefined,
    rows: readonly AgentScheduleRow[],
  ): Promise<Map<string, unknown>> {
    const result = new Map<string, unknown>();
    const runningTurnIds = [
      ...new Set(
        rows
          .filter((row) => row.lastRunStatus === 'running' && typeof row.lastTurnId === 'string' && row.lastTurnId.trim())
          .map((row) => row.lastTurnId!.trim()),
      ),
    ];
    if (runningTurnIds.length === 0) return result;

    const missingIds: string[] = [];
    for (const turnId of runningTurnIds) {
      const active = turnState?.getActiveTurn?.(turnId);
      if (active?.progress) {
        result.set(turnId, active.progress);
      } else if (UUID_REGEX.test(turnId)) {
        missingIds.push(turnId);
      }
    }
    if (missingIds.length === 0) return result;

    const persisted =
      (await prisma.asyncAgentTurn?.findMany?.({
        where: { id: { in: missingIds }, settledSilently: false },
        select: { id: true, context: true },
      })) ?? [];
    for (const item of persisted) {
      const ctx = item.context as Partial<AsyncAgentTurnContext> | null;
      if (ctx?.progress) result.set(item.id, ctx.progress);
    }

    const stillMissing = missingIds.filter((id) => !result.has(id));
    if (stillMissing.length > 0) {
      const messages =
        (await prisma.message?.findMany?.({
          where: { id: { in: stillMissing }, deletedAt: null },
          select: { id: true, card: true },
        })) ?? [];
      for (const msg of messages) {
        const card = msg.card as { status?: string; progress?: unknown } | null;
        if (card?.status === 'running' && card.progress) {
          result.set(msg.id, card.progress);
        }
      }
    }
    return result;
  }

  static format(row: AgentScheduleRow, defaultTimeZone = 'Asia/Shanghai', runningProgress?: unknown) {
    return {
      id: row.id,
      channelId: row.channelId,
      threadId: row.threadId ?? null,
      botId: row.botId,
      createdByUserId: row.createdByUserId ?? null,
      title: row.title ?? null,
      prompt: row.prompt,
      scheduleKind: (row.scheduleKind || 'interval') as 'interval' | 'cron' | 'once',
      intervalSec: row.intervalSec,
      cronExpr: row.cronExpr ?? null,
      timezone: row.timezone || defaultTimeZone,
      runAt: row.runAt?.toISOString() ?? null,
      expiresAt: row.expiresAt?.toISOString() ?? null,
      silent: row.silent,
      enabled: row.enabled,
      nextRunAt: row.nextRunAt?.toISOString() ?? null,
      lastRunAt: row.lastRunAt?.toISOString() ?? null,
      lastRunStatus: row.lastRunStatus ?? null,
      lastTurnId: row.lastTurnId ?? null,
      runningProgress: row.lastRunStatus === 'running' ? (runningProgress ?? null) : null,
      consecutiveFailures: row.consecutiveFailures,
      runCount: row.runCount,
      maxRuns: row.maxRuns ?? null,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }
}
