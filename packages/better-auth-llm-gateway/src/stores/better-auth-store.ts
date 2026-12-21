import { randomUUID } from 'node:crypto';
import type { DBTransactionAdapter } from 'better-auth';
import type {
  QuotaStore,
  QuotaViolation,
  QuotaWindowRule,
  RefundInput,
  ReserveInput,
  ReserveResult,
  SettleInput,
  WindowUsageSnapshot,
} from '../types.js';
import {
  buildQuotaViolation,
  DEFAULT_STALE_RESERVATION_TTL_MS,
  isReservationStale,
  resolveReserveWindows,
  sortReserveWindows,
} from '../window.js';

export type BetterAuthAdapterSource =
  | DBTransactionAdapter
  | { adapter: DBTransactionAdapter }
  | (() => DBTransactionAdapter | Promise<DBTransactionAdapter>);

export interface BetterAuthAdapterStoreOptions {
  staleReservationTtlMs?: number;
}

interface LlmUsageBucketRecord {
  id: string;
  scopeId: string;
  windowKind: string;
  windowStart: Date | string;
  promptTokens: number | bigint;
  completionTokens: number | bigint;
  totalTokens: number | bigint;
  reservedTokens: number | bigint;
  requestCount: number;
  reservedAt: Date | string | null;
  updatedAt: Date | string;
}

const MODEL_NAME = 'llmUsageBucket';

function toSafeNumber(value: unknown): number {
  if (typeof value === 'bigint') return Number(value);
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

async function resolveAdapter(source: BetterAuthAdapterSource): Promise<DBTransactionAdapter> {
  if (typeof source === 'function') {
    return await source();
  }
  if ('adapter' in source) {
    return source.adapter;
  }
  return source;
}

/**
 * Default zero-external-dependency QuotaStore backed by Better Auth's adapter
 * (`memoryAdapter`, Prisma adapter, Kysely adapter, etc.).
 * Uses a per-scope in-process mutex so concurrent calls stay serialized.
 */
export function createBetterAuthAdapterStore(
  source: BetterAuthAdapterSource,
  options: BetterAuthAdapterStoreOptions = {},
): QuotaStore {
  const defaultStaleTtlMs = options.staleReservationTtlMs ?? DEFAULT_STALE_RESERVATION_TTL_MS;
  const scopeLocks = new Map<string, Promise<void>>();

  async function withScopeLock<T>(scopeId: string, fn: () => Promise<T>): Promise<T> {
    const prev = scopeLocks.get(scopeId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => current);
    scopeLocks.set(scopeId, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (scopeLocks.get(scopeId) === tail) {
        scopeLocks.delete(scopeId);
      }
    }
  }

  return {
    async reserve(input: ReserveInput): Promise<ReserveResult> {
      const sortedWindows = sortReserveWindows(input.windows);
      const staleTtlMs = input.staleReservationTtlMs ?? defaultStaleTtlMs;
      const estimated = Math.max(0, Math.round(input.estimatedTokens));

      return withScopeLock(input.scopeId, async () => {
        const adapter = await resolveAdapter(source);
        const existingRows = new Map<string, LlmUsageBucketRecord | null>();

        for (const w of sortedWindows) {
          const row = await adapter.findOne<LlmUsageBucketRecord>({
            model: MODEL_NAME,
            where: [{ field: 'id', value: w.bucketId }],
          });
          existingRows.set(w.bucketId, row ?? null);
        }

        let shadowViolation: QuotaViolation | undefined;

        for (const w of sortedWindows) {
          const row = existingRows.get(w.bucketId);
          const total = toSafeNumber(row?.totalTokens);
          const rawReserved = toSafeNumber(row?.reservedTokens);
          const effectiveReserved =
            row && isReservationStale(row.reservedAt, input.now, staleTtlMs) ? 0 : rawReserved;
          const used = total + effectiveReserved;

          if (used + estimated > w.maxTokens) {
            const violation = buildQuotaViolation(w, input.plan, used, input.now);
            if (input.mode === 'enforce') {
              return {
                allowed: false,
                reservationId: '',
                estimatedTokens: estimated,
                windows: sortedWindows,
                violation,
              };
            }
            if (input.mode === 'shadow' && !shadowViolation) {
              shadowViolation = violation;
            }
          }
        }

        for (const w of sortedWindows) {
          const row = existingRows.get(w.bucketId);
          if (!row) {
            await adapter.create<Record<string, unknown>, LlmUsageBucketRecord>({
              model: MODEL_NAME,
              forceAllowId: true,
              data: {
                id: w.bucketId,
                scopeId: input.scopeId,
                windowKind: w.kind,
                windowStart: w.windowStart,
                promptTokens: 0,
                completionTokens: 0,
                totalTokens: 0,
                reservedTokens: estimated,
                requestCount: 0,
                reservedAt: input.now,
                updatedAt: input.now,
              },
            });
          } else {
            const rawReserved = toSafeNumber(row.reservedTokens);
            const effectiveReserved = isReservationStale(row.reservedAt, input.now, staleTtlMs)
              ? 0
              : rawReserved;
            await adapter.update<LlmUsageBucketRecord>({
              model: MODEL_NAME,
              where: [{ field: 'id', value: w.bucketId }],
              update: {
                reservedTokens: effectiveReserved + estimated,
                reservedAt: input.now,
                updatedAt: input.now,
              },
            });
          }
        }

        return {
          allowed: true,
          reservationId: randomUUID(),
          estimatedTokens: estimated,
          windows: sortedWindows,
          ...(shadowViolation ? { shadowViolation } : {}),
        };
      });
    },

    async settle(input: SettleInput): Promise<void> {
      const sortedWindows = sortReserveWindows(input.windows);
      const estimated = Math.max(0, Math.round(input.estimatedTokens));
      const promptTokens = Math.max(0, Math.round(input.promptTokens));
      const completionTokens = Math.max(0, Math.round(input.completionTokens));
      const billedTokens = Math.max(0, Math.round(input.billedTokens));

      await withScopeLock(input.scopeId, async () => {
        const adapter = await resolveAdapter(source);
        for (const w of sortedWindows) {
          const row = await adapter.findOne<LlmUsageBucketRecord>({
            model: MODEL_NAME,
            where: [{ field: 'id', value: w.bucketId }],
          });
          if (!row) {
            await adapter.create<Record<string, unknown>, LlmUsageBucketRecord>({
              model: MODEL_NAME,
              forceAllowId: true,
              data: {
                id: w.bucketId,
                scopeId: input.scopeId,
                windowKind: w.kind,
                windowStart: w.windowStart,
                promptTokens,
                completionTokens,
                totalTokens: billedTokens,
                reservedTokens: 0,
                requestCount: 1,
                reservedAt: null,
                updatedAt: input.now,
              },
            });
            continue;
          }
          const nextReserved = Math.max(0, toSafeNumber(row.reservedTokens) - estimated);
          await adapter.update<LlmUsageBucketRecord>({
            model: MODEL_NAME,
            where: [{ field: 'id', value: w.bucketId }],
            update: {
              promptTokens: toSafeNumber(row.promptTokens) + promptTokens,
              completionTokens: toSafeNumber(row.completionTokens) + completionTokens,
              totalTokens: toSafeNumber(row.totalTokens) + billedTokens,
              reservedTokens: nextReserved,
              reservedAt: nextReserved === 0 ? null : row.reservedAt,
              requestCount: toSafeNumber(row.requestCount) + 1,
              updatedAt: input.now,
            },
          });
        }
      });
    },

    async refund(input: RefundInput): Promise<void> {
      const sortedWindows = sortReserveWindows(input.windows);
      const estimated = Math.max(0, Math.round(input.estimatedTokens));

      await withScopeLock(input.scopeId, async () => {
        const adapter = await resolveAdapter(source);
        for (const w of sortedWindows) {
          const row = await adapter.findOne<LlmUsageBucketRecord>({
            model: MODEL_NAME,
            where: [{ field: 'id', value: w.bucketId }],
          });
          if (!row) continue;
          const nextReserved = Math.max(0, toSafeNumber(row.reservedTokens) - estimated);
          await adapter.update<LlmUsageBucketRecord>({
            model: MODEL_NAME,
            where: [{ field: 'id', value: w.bucketId }],
            update: {
              reservedTokens: nextReserved,
              reservedAt: nextReserved === 0 ? null : row.reservedAt,
              updatedAt: input.now,
            },
          });
        }
      });
    },

    async getUsage(
      scopeId: string,
      windows: QuotaWindowRule[],
      now = new Date(),
    ): Promise<WindowUsageSnapshot[]> {
      const adapter = await resolveAdapter(source);
      const resolved = resolveReserveWindows(scopeId, windows, now);
      const snapshots: WindowUsageSnapshot[] = [];

      for (const w of resolved) {
        const row = await adapter.findOne<LlmUsageBucketRecord>({
          model: MODEL_NAME,
          where: [{ field: 'id', value: w.bucketId }],
        });
        const rawReserved = toSafeNumber(row?.reservedTokens);
        const effectiveReserved =
          row && isReservationStale(row.reservedAt, now, defaultStaleTtlMs) ? 0 : rawReserved;
        snapshots.push({
          kind: w.kind,
          windowStart: w.windowStart.toISOString(),
          resetAt: w.resetAt.toISOString(),
          promptTokens: toSafeNumber(row?.promptTokens),
          completionTokens: toSafeNumber(row?.completionTokens),
          totalTokens: toSafeNumber(row?.totalTokens),
          reservedTokens: effectiveReserved,
          limitTokens: w.maxTokens,
          requestCount: toSafeNumber(row?.requestCount),
        });
      }

      return snapshots;
    },
  };
}
