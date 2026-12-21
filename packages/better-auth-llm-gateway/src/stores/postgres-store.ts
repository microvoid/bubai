import { randomUUID } from 'node:crypto';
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

export interface PostgresQueryResult<R = Record<string, unknown>> {
  rows: R[];
}

export interface PgQueryableLike {
  query<R = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ): Promise<PostgresQueryResult<R>>;
}

export interface PGliteLike extends PgQueryableLike {
  transaction<T>(callback: (tx: PgQueryableLike) => Promise<T>): Promise<T>;
}

export interface PgPoolClientLike extends PgQueryableLike {
  release(): void;
}

export interface PgPoolLike extends PgQueryableLike {
  connect(): Promise<PgPoolClientLike>;
}

export interface PrismaRawQueryableLike {
  $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): Promise<T>;
}

export interface PrismaClientLike extends PrismaRawQueryableLike {
  $transaction<T>(callback: (tx: PrismaRawQueryableLike) => Promise<T>): Promise<T>;
}

export type PostgresQuotaDatabase = PrismaClientLike | PGliteLike | PgPoolLike;

export interface PostgresQuotaStoreOptions {
  staleReservationTtlMs?: number;
  tableName?: string;
}

interface SqlTxExecutor {
  queryRows<R = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<R[]>;
}

interface SqlExecutor extends SqlTxExecutor {
  transaction<T>(callback: (tx: SqlTxExecutor) => Promise<T>): Promise<T>;
}

class QuotaExceededRollbackError extends Error {
  readonly violation: QuotaViolation;
  constructor(violation: QuotaViolation) {
    super(violation.message);
    this.name = 'QuotaExceededRollbackError';
    this.violation = violation;
  }
}

const VALID_TABLE_NAME = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

function toSafeNumber(value: unknown): number {
  if (typeof value === 'bigint') return Number(value);
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

function isPrismaClient(db: PostgresQuotaDatabase): db is PrismaClientLike {
  return (
    typeof (db as PrismaClientLike).$transaction === 'function' &&
    typeof (db as PrismaClientLike).$queryRawUnsafe === 'function'
  );
}

function isPGliteClient(db: PostgresQuotaDatabase): db is PGliteLike {
  return (
    typeof (db as PGliteLike).transaction === 'function' &&
    typeof (db as PGliteLike).query === 'function'
  );
}

function wrapDatabase(db: PostgresQuotaDatabase): SqlExecutor {
  if (isPrismaClient(db)) {
    return {
      async queryRows<R = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<R[]> {
        return await db.$queryRawUnsafe<R[]>(sql, ...params);
      },
      async transaction<T>(callback: (tx: SqlTxExecutor) => Promise<T>): Promise<T> {
        return await db.$transaction(async (prismaTx) => {
          const txExec: SqlTxExecutor = {
            queryRows: <R = Record<string, unknown>>(sql: string, params: unknown[] = []) =>
              prismaTx.$queryRawUnsafe<R[]>(sql, ...params),
          };
          return await callback(txExec);
        });
      },
    };
  }

  if (isPGliteClient(db)) {
    return {
      async queryRows<R = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<R[]> {
        const res = await db.query<R>(sql, params);
        return res.rows;
      },
      async transaction<T>(callback: (tx: SqlTxExecutor) => Promise<T>): Promise<T> {
        return await db.transaction(async (pgTx) => {
          const txExec: SqlTxExecutor = {
            async queryRows<R = Record<string, unknown>>(sql: string, params: unknown[] = []) {
              const res = await pgTx.query<R>(sql, params);
              return res.rows;
            },
          };
          return await callback(txExec);
        });
      },
    };
  }

  const pool = db as PgPoolLike;
  return {
    async queryRows<R = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<R[]> {
      const res = await pool.query<R>(sql, params);
      return res.rows;
    },
    async transaction<T>(callback: (tx: SqlTxExecutor) => Promise<T>): Promise<T> {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const txExec: SqlTxExecutor = {
          async queryRows<R = Record<string, unknown>>(sql: string, params: unknown[] = []) {
            const res = await client.query<R>(sql, params);
            return res.rows;
          },
        };
        const result = await callback(txExec);
        await client.query('COMMIT');
        return result;
      } catch (err) {
        try {
          await client.query('ROLLBACK');
        } catch {
          // Ignore rollback failure when propagating original error.
        }
        throw err;
      } finally {
        client.release();
      }
    },
  };
}

interface BucketReserveRow {
  total_tokens: string | number | bigint;
  reserved_tokens: string | number | bigint;
}

interface BucketUsageRow {
  id: string;
  prompt_tokens: string | number | bigint;
  completion_tokens: string | number | bigint;
  total_tokens: string | number | bigint;
  reserved_tokens: string | number | bigint;
  request_count: number | string;
  reserved_at: Date | string | null;
}

/**
 * Concurrency-safe PostgreSQL / PGlite QuotaStore.
 * Uses deterministic window ordering + atomic conditional UPDATE inside a single transaction,
 * with automatic 15-minute stale reservation recovery so server crashes never lock out a scope.
 */
export function createPostgresQuotaStore(
  db: PostgresQuotaDatabase,
  options: PostgresQuotaStoreOptions = {},
): QuotaStore {
  const tableName = options.tableName ?? 'llm_usage_bucket';
  if (!VALID_TABLE_NAME.test(tableName)) {
    throw new Error(`Invalid llm quota table name: ${tableName}`);
  }
  const quotedTable = `"${tableName}"`;
  const defaultStaleTtlMs = options.staleReservationTtlMs ?? DEFAULT_STALE_RESERVATION_TTL_MS;
  const executor = wrapDatabase(db);

  return {
    async reserve(input: ReserveInput): Promise<ReserveResult> {
      const sortedWindows = sortReserveWindows(input.windows);
      const staleTtlMs = input.staleReservationTtlMs ?? defaultStaleTtlMs;
      const estimated = Math.max(0, Math.round(input.estimatedTokens));
      const nowIso = input.now.toISOString();
      const staleCutoffIso = new Date(input.now.getTime() - staleTtlMs).toISOString();

      try {
        const result = await executor.transaction(async (tx) => {
          let shadowViolation: QuotaViolation | undefined;

          for (const w of sortedWindows) {
            await tx.queryRows(
              `INSERT INTO ${quotedTable} (
                id, scope_id, window_kind, window_start,
                prompt_tokens, completion_tokens, total_tokens,
                reserved_tokens, request_count, reserved_at, updated_at
              )
              VALUES ($1, $2, $3, $4::timestamptz, 0, 0, 0, 0, 0, NULL, $5::timestamptz)
              ON CONFLICT (id) DO NOTHING`,
              [w.bucketId, input.scopeId, w.kind, w.windowStart.toISOString(), nowIso],
            );

            if (input.mode === 'enforce') {
              const updated = await tx.queryRows<BucketReserveRow>(
                `UPDATE ${quotedTable}
                SET
                  reserved_tokens = (
                    CASE
                      WHEN reserved_at IS NOT NULL AND reserved_at <= $4::timestamptz THEN 0
                      ELSE reserved_tokens
                    END
                  ) + $2::bigint,
                  reserved_at = $3::timestamptz,
                  updated_at = $3::timestamptz
                WHERE id = $1
                  AND (
                    total_tokens + (
                      CASE
                        WHEN reserved_at IS NOT NULL AND reserved_at <= $4::timestamptz THEN 0
                        ELSE reserved_tokens
                      END
                    ) + $2::bigint <= $5::bigint
                  )
                RETURNING total_tokens::text AS total_tokens, reserved_tokens::text AS reserved_tokens`,
                [w.bucketId, String(estimated), nowIso, staleCutoffIso, String(w.maxTokens)],
              );

              if (updated.length === 0) {
                const currentRows = await tx.queryRows<BucketReserveRow>(
                  `SELECT
                    total_tokens::text AS total_tokens,
                    (
                      CASE
                        WHEN reserved_at IS NOT NULL AND reserved_at <= $2::timestamptz THEN 0
                        ELSE reserved_tokens
                      END
                    )::text AS reserved_tokens
                  FROM ${quotedTable}
                  WHERE id = $1`,
                  [w.bucketId, staleCutoffIso],
                );
                const current = currentRows[0];
                const used =
                  toSafeNumber(current?.total_tokens) + toSafeNumber(current?.reserved_tokens);
                throw new QuotaExceededRollbackError(
                  buildQuotaViolation(w, input.plan, used, input.now),
                );
              }
            } else {
              const updated = await tx.queryRows<BucketReserveRow>(
                `UPDATE ${quotedTable}
                SET
                  reserved_tokens = (
                    CASE
                      WHEN reserved_at IS NOT NULL AND reserved_at <= $4::timestamptz THEN 0
                      ELSE reserved_tokens
                    END
                  ) + $2::bigint,
                  reserved_at = $3::timestamptz,
                  updated_at = $3::timestamptz
                WHERE id = $1
                RETURNING total_tokens::text AS total_tokens, reserved_tokens::text AS reserved_tokens`,
                [w.bucketId, String(estimated), nowIso, staleCutoffIso],
              );
              const row = updated[0];
              if (input.mode === 'shadow' && !shadowViolation && row) {
                const afterTotal = toSafeNumber(row.total_tokens) + toSafeNumber(row.reserved_tokens);
                if (afterTotal > w.maxTokens) {
                  const usedBefore = Math.max(0, afterTotal - estimated);
                  shadowViolation = buildQuotaViolation(w, input.plan, usedBefore, input.now);
                }
              }
            }
          }

          return {
            allowed: true,
            reservationId: randomUUID(),
            estimatedTokens: estimated,
            windows: sortedWindows,
            ...(shadowViolation ? { shadowViolation } : {}),
          } satisfies ReserveResult;
        });

        return result;
      } catch (err) {
        if (err instanceof QuotaExceededRollbackError) {
          return {
            allowed: false,
            reservationId: '',
            estimatedTokens: estimated,
            windows: sortedWindows,
            violation: err.violation,
          };
        }
        throw err;
      }
    },

    async settle(input: SettleInput): Promise<void> {
      const sortedWindows = sortReserveWindows(input.windows);
      const estimated = Math.max(0, Math.round(input.estimatedTokens));
      const promptTokens = Math.max(0, Math.round(input.promptTokens));
      const completionTokens = Math.max(0, Math.round(input.completionTokens));
      const billedTokens = Math.max(0, Math.round(input.billedTokens));
      const nowIso = input.now.toISOString();

      await executor.transaction(async (tx) => {
        for (const w of sortedWindows) {
          await tx.queryRows(
            `UPDATE ${quotedTable}
            SET
              prompt_tokens = prompt_tokens + $2::bigint,
              completion_tokens = completion_tokens + $3::bigint,
              total_tokens = total_tokens + $4::bigint,
              reserved_tokens = GREATEST(0, reserved_tokens - $5::bigint),
              reserved_at = CASE
                WHEN GREATEST(0, reserved_tokens - $5::bigint) = 0 THEN NULL
                ELSE reserved_at
              END,
              request_count = request_count + 1,
              updated_at = $6::timestamptz
            WHERE id = $1`,
            [
              w.bucketId,
              String(promptTokens),
              String(completionTokens),
              String(billedTokens),
              String(estimated),
              nowIso,
            ],
          );
        }
      });
    },

    async refund(input: RefundInput): Promise<void> {
      const sortedWindows = sortReserveWindows(input.windows);
      const estimated = Math.max(0, Math.round(input.estimatedTokens));
      const nowIso = input.now.toISOString();

      await executor.transaction(async (tx) => {
        for (const w of sortedWindows) {
          await tx.queryRows(
            `UPDATE ${quotedTable}
            SET
              reserved_tokens = GREATEST(0, reserved_tokens - $2::bigint),
              reserved_at = CASE
                WHEN GREATEST(0, reserved_tokens - $2::bigint) = 0 THEN NULL
                ELSE reserved_at
              END,
              updated_at = $3::timestamptz
            WHERE id = $1`,
            [w.bucketId, String(estimated), nowIso],
          );
        }
      });
    },

    async getUsage(
      scopeId: string,
      windows: QuotaWindowRule[],
      now = new Date(),
    ): Promise<WindowUsageSnapshot[]> {
      const resolved = resolveReserveWindows(scopeId, windows, now);
      if (resolved.length === 0) return [];

      const placeholders = resolved.map((_, i) => `$${i + 1}`).join(', ');
      const ids = resolved.map((w) => w.bucketId);
      const rows = await executor.queryRows<BucketUsageRow>(
        `SELECT
          id,
          prompt_tokens::text AS prompt_tokens,
          completion_tokens::text AS completion_tokens,
          total_tokens::text AS total_tokens,
          reserved_tokens::text AS reserved_tokens,
          request_count,
          reserved_at
        FROM ${quotedTable}
        WHERE id IN (${placeholders})`,
        ids,
      );
      const byId = new Map(rows.map((r) => [r.id, r]));

      return resolved.map((w) => {
        const row = byId.get(w.bucketId);
        const rawReserved = toSafeNumber(row?.reserved_tokens);
        const effectiveReserved =
          row && isReservationStale(row.reserved_at, now, defaultStaleTtlMs) ? 0 : rawReserved;
        return {
          kind: w.kind,
          windowStart: w.windowStart.toISOString(),
          resetAt: w.resetAt.toISOString(),
          promptTokens: toSafeNumber(row?.prompt_tokens),
          completionTokens: toSafeNumber(row?.completion_tokens),
          totalTokens: toSafeNumber(row?.total_tokens),
          reservedTokens: effectiveReserved,
          limitTokens: w.maxTokens,
          requestCount: toSafeNumber(row?.request_count),
        };
      });
    },
  };
}
