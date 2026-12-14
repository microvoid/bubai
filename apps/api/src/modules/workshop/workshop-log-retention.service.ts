import { Prisma, type ChatPrismaClient } from '@bubai/db';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { PRISMA_CLIENT } from '../../common/constants/injection-tokens.js';

const RETENTION_INTERVAL_MS = 6 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_DEDUP_RETENTION_DAYS = 7;
const DEFAULT_DELIVERY_LOG_RETENTION_DAYS = 30;
const DEFAULT_BATCH_SIZE = 2000;
const DEFAULT_MAX_BATCHES = 10;

export interface WorkshopLogPruneOptions {
  now?: Date;
  dedupRetentionDays?: number;
  deliveryLogRetentionDays?: number;
  batchSize?: number;
  maxBatches?: number;
}

export interface WorkshopLogPruneResult {
  skipped: boolean;
  deletedDedupRows: number;
  deletedDeliveryLogRows: number;
  dedupBatches: number;
  deliveryLogBatches: number;
}

function resolvePositiveNumber(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

function resolvePositiveInt(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 1 ? Math.floor(value) : fallback;
}

@Injectable()
export class WorkshopLogRetentionService {
  private readonly logger = new Logger(WorkshopLogRetentionService.name);
  private pruning = false;

  constructor(@Inject(PRISMA_CLIENT) private readonly prisma: ChatPrismaClient) {}

  @Interval(RETENTION_INTERVAL_MS)
  async handleScheduledPrune(): Promise<void> {
    try {
      const result = await this.pruneExpiredLogs();
      if (!result.skipped && (result.deletedDedupRows > 0 || result.deletedDeliveryLogRows > 0)) {
        this.logger.log(
          `Pruned workshop logs: dedup=${result.deletedDedupRows} (${result.dedupBatches} batch(es)), ` +
            `delivery_logs=${result.deletedDeliveryLogRows} (${result.deliveryLogBatches} batch(es))`,
        );
      }
    } catch (err) {
      this.logger.warn(
        `Workshop log retention prune failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async pruneExpiredLogs(options: WorkshopLogPruneOptions = {}): Promise<WorkshopLogPruneResult> {
    if (this.pruning) {
      return {
        skipped: true,
        deletedDedupRows: 0,
        deletedDeliveryLogRows: 0,
        dedupBatches: 0,
        deliveryLogBatches: 0,
      };
    }

    this.pruning = true;
    try {
      const now = options.now ?? new Date();
      const dedupRetentionDays = resolvePositiveNumber(
        options.dedupRetentionDays,
        DEFAULT_DEDUP_RETENTION_DAYS,
      );
      const deliveryLogRetentionDays = resolvePositiveNumber(
        options.deliveryLogRetentionDays,
        DEFAULT_DELIVERY_LOG_RETENTION_DAYS,
      );
      const batchSize = resolvePositiveInt(options.batchSize, DEFAULT_BATCH_SIZE);
      const maxBatches = resolvePositiveInt(options.maxBatches, DEFAULT_MAX_BATCHES);

      const dedupCutoff = new Date(now.getTime() - dedupRetentionDays * DAY_MS);
      const deliveryLogCutoff = new Date(now.getTime() - deliveryLogRetentionDays * DAY_MS);

      const dedup = await this.pruneDedupBatches(dedupCutoff, batchSize, maxBatches);
      const delivery = await this.pruneDeliveryLogBatches(deliveryLogCutoff, batchSize, maxBatches);

      return {
        skipped: false,
        deletedDedupRows: dedup.deleted,
        deletedDeliveryLogRows: delivery.deleted,
        dedupBatches: dedup.batches,
        deliveryLogBatches: delivery.batches,
      };
    } finally {
      this.pruning = false;
    }
  }

  private async pruneDedupBatches(
    cutoff: Date,
    batchSize: number,
    maxBatches: number,
  ): Promise<{ deleted: number; batches: number }> {
    let deleted = 0;
    let batches = 0;
    for (let i = 0; i < maxBatches; i += 1) {
      const count = await this.prisma.$executeRaw(Prisma.sql`
        DELETE FROM workshop_inbound_dedup
        WHERE ctid IN (
          SELECT ctid
          FROM workshop_inbound_dedup
          WHERE created_at < ${cutoff}
          ORDER BY created_at ASC
          LIMIT ${batchSize}
        )
      `);
      if (count <= 0) break;
      deleted += count;
      batches += 1;
      if (count < batchSize) break;
    }
    return { deleted, batches };
  }

  private async pruneDeliveryLogBatches(
    cutoff: Date,
    batchSize: number,
    maxBatches: number,
  ): Promise<{ deleted: number; batches: number }> {
    let deleted = 0;
    let batches = 0;
    for (let i = 0; i < maxBatches; i += 1) {
      const count = await this.prisma.$executeRaw(Prisma.sql`
        DELETE FROM workshop_delivery_logs
        WHERE ctid IN (
          SELECT ctid
          FROM workshop_delivery_logs
          WHERE created_at < ${cutoff}
          ORDER BY created_at ASC
          LIMIT ${batchSize}
        )
      `);
      if (count <= 0) break;
      deleted += count;
      batches += 1;
      if (count < batchSize) break;
    }
    return { deleted, batches };
  }
}
