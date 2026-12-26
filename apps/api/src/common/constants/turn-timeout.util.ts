import { Prisma, type MessageCardData } from '@bubai/db';

export const SERVER_TIMEOUT_CONTENT = '等待回复超时';

const MAX_VALID_EPOCH_MS = 8_640_000_000_000_000;

export const EFFECTIVE_TURN_STARTED_AT_SQL = Prisma.sql`CASE
  WHEN (card->>'startedAt') ~ '^[0-9]+(\\.[0-9]+)?$'
    AND ((card->>'startedAt')::double precision) BETWEEN 1 AND 8640000000000000
  THEN to_timestamp(((card->>'startedAt')::double precision) / 1000.0)
  ELSE created_at
END`;

export const EFFECTIVE_TURN_LAST_ACTIVITY_SQL = Prisma.sql`GREATEST(
  COALESCE(updated_at, created_at),
  ${EFFECTIVE_TURN_STARTED_AT_SQL}
)`;

export class TurnTimeoutPolicy {
  static resolveTurnStartedAtMs(row: {
    card?: MessageCardData | null;
    createdAt: Date;
  }): number {
    const startedAt = row.card?.startedAt;
    if (
      typeof startedAt === 'number' &&
      Number.isFinite(startedAt) &&
      startedAt >= 1 &&
      startedAt <= MAX_VALID_EPOCH_MS
    ) {
      return startedAt;
    }
    return row.createdAt.getTime();
  }

  static resolveTurnLastActivityMs(row: {
    card?: MessageCardData | null;
    createdAt: Date;
    updatedAt?: Date | null;
  }): number {
    const startedAtMs = TurnTimeoutPolicy.resolveTurnStartedAtMs(row);
    const updatedAtMs = row.updatedAt ? row.updatedAt.getTime() : row.createdAt.getTime();
    return Math.max(startedAtMs, updatedAtMs);
  }

  /**
   * Returns true iff a settled timeout message was unilaterally reaped by the
   * server reconciliation sweep (rather than explicitly settled as a timeout by
   * the agent itself), so a late authentic `completed` reply can still recover it.
   * Scheduled turns are excluded because their `AgentScheduleRun` row has already
   * been settled to a terminal `failed` state with failure counters updated.
   */
  static isRecoverableServerTimeoutMessage(
    row:
      | {
          content?: string | null;
          card?: MessageCardData | null;
          attachments?: unknown;
          adapterMeta?: unknown;
        }
      | null
      | undefined,
  ): boolean {
    const card = row?.card;
    if (!card || card.status !== 'timeout') return false;
    const meta =
      row?.adapterMeta && typeof row.adapterMeta === 'object' && !Array.isArray(row.adapterMeta)
        ? (row.adapterMeta as Record<string, unknown>)
        : null;
    if (
      (typeof meta?.scheduleId === 'string' && meta.scheduleId.trim().length > 0) ||
      (typeof meta?.scheduleRunId === 'string' && meta.scheduleRunId.trim().length > 0)
    ) {
      return false;
    }
    if (card.timedOutBy === 'server') return true;
    if (card.timedOutBy === 'agent') return false;
    const hasAttachments = Array.isArray(row?.attachments) && row.attachments.length > 0;
    return (
      row?.content === SERVER_TIMEOUT_CONTENT &&
      card.summary === SERVER_TIMEOUT_CONTENT &&
      !hasAttachments
    );
  }
}
