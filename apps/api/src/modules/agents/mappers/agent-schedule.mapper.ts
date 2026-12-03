import { Injectable } from '@nestjs/common';
import type { ChatPrismaClient } from '@buzz-botmux/db';

export type AgentScheduleRow = NonNullable<
  Awaited<ReturnType<ChatPrismaClient['agentSchedule']['findUnique']>>
>;

@Injectable()
export class AgentScheduleMapper {
  static format(row: AgentScheduleRow, defaultTimeZone = 'Asia/Shanghai') {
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
      consecutiveFailures: row.consecutiveFailures,
      runCount: row.runCount,
      maxRuns: row.maxRuns ?? null,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }
}
