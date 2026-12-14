import { Prisma, type ChatPrismaClient } from '@bubai/db';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { PRISMA_CLIENT } from '../../../common/constants/injection-tokens.js';

const RETENTION_INTERVAL_MS = 6 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_RETENTION_DAYS = 30;
const DEFAULT_BATCH_SIZE = 2000;
const DEFAULT_MAX_BATCHES = 10;

export interface AgentScheduleRunPruneOptions {
  now?: Date;
  retentionDays?: number;
  batchSize?: number;
  maxBatches?: number;
}

export interface AgentScheduleRunPruneResult {
  skipped: boolean;
  deletedRuns: number;
  batches: number;
}

function resolvePositiveNumber(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

function resolvePositiveInt(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 1 ? Math.floor(value) : fallback;
}

@Injectable()
export class AgentScheduleRetentionService {
  private readonly logger = new Logger(AgentScheduleRetentionService.name);
  private pruning = false;

  constructor(@Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient) {}

  @Interval(RETENTION_INTERVAL_MS)
  async handleScheduledPrune(): Promise<void> {
    try {
      const result = await this.pruneExpiredRuns();
      if (!result.skipped && result.deletedRuns > 0) {
        this.logger.log(
          `Pruned agent_schedule_runs: deleted=${result.deletedRuns} (${result.batches} batch(es))`,
        );
      }
    } catch (err) {
      this.logger.warn(
        `Agent schedule run retention prune failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async pruneExpiredRuns(
    options: AgentScheduleRunPruneOptions = {},
  ): Promise<AgentScheduleRunPruneResult> {
    if (this.pruning) {
      return { skipped: true, deletedRuns: 0, batches: 0 };
    }

    this.pruning = true;
    try {
      const now = options.now ?? new Date();
      const retentionDays = resolvePositiveNumber(options.retentionDays, DEFAULT_RETENTION_DAYS);
      const batchSize = resolvePositiveInt(options.batchSize, DEFAULT_BATCH_SIZE);
      const maxBatches = resolvePositiveInt(options.maxBatches, DEFAULT_MAX_BATCHES);
      const cutoff = new Date(now.getTime() - retentionDays * DAY_MS);

      let deletedRuns = 0;
      let batches = 0;
      for (let i = 0; i < maxBatches; i += 1) {
        const count = await this.prisma.$executeRaw(Prisma.sql`
          DELETE FROM agent_schedule_runs
          WHERE ctid IN (
            SELECT ctid
            FROM agent_schedule_runs
            WHERE status NOT IN ('running', 'pending')
              AND COALESCE(finished_at, started_at) < ${cutoff}
            ORDER BY started_at ASC
            LIMIT ${batchSize}
          )
        `);
        if (count <= 0) break;
        deletedRuns += count;
        batches += 1;
        if (count < batchSize) break;
      }

      return { skipped: false, deletedRuns, batches };
    } finally {
      this.pruning = false;
    }
  }
}
