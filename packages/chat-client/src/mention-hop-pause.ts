export type MentionHopPauseReason = 'hop_limit' | 'loop_detected';

export interface MentionHopPauseTarget {
  id: string;
  name: string;
}

export interface MentionHopPauseMeta {
  status: 'paused' | 'resumed';
  reason: MentionHopPauseReason;
  limit: number;
  hop: number;
  blockedTargets: MentionHopPauseTarget[];
  pausedAt: number;
  resumedAt?: number;
  resumedByUserId?: string;
}

export function parseMentionHopPause(
  adapterMeta?: Record<string, unknown> | null,
): MentionHopPauseMeta | null {
  const raw = adapterMeta?.mentionHopPause;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const status = rec.status === 'paused' || rec.status === 'resumed' ? rec.status : null;
  const reason: MentionHopPauseReason =
    rec.reason === 'loop_detected' ? 'loop_detected' : 'hop_limit';
  const limit =
    typeof rec.limit === 'number' && Number.isFinite(rec.limit) && rec.limit >= 0
      ? Math.floor(rec.limit)
      : null;
  const hop =
    typeof rec.hop === 'number' && Number.isFinite(rec.hop) && rec.hop >= 0
      ? Math.floor(rec.hop)
      : null;
  const pausedAt =
    typeof rec.pausedAt === 'number' && Number.isFinite(rec.pausedAt) && rec.pausedAt > 0
      ? rec.pausedAt
      : null;
  if (!status || limit === null || hop === null || pausedAt === null) return null;

  const rawTargets = Array.isArray(rec.blockedTargets) ? rec.blockedTargets : [];
  const blockedTargets: MentionHopPauseTarget[] = [];
  const seen = new Set<string>();
  for (const item of rawTargets) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const t = item as Record<string, unknown>;
    const id = typeof t.id === 'string' ? t.id.trim() : '';
    const name = typeof t.name === 'string' ? t.name.trim() : '';
    if (!id || !name || seen.has(id)) continue;
    seen.add(id);
    blockedTargets.push({ id, name });
  }
  if (blockedTargets.length === 0) return null;

  const resumedAt =
    typeof rec.resumedAt === 'number' && Number.isFinite(rec.resumedAt) && rec.resumedAt > 0
      ? rec.resumedAt
      : undefined;
  const resumedByUserId =
    typeof rec.resumedByUserId === 'string' && rec.resumedByUserId.trim()
      ? rec.resumedByUserId.trim()
      : undefined;

  return {
    status,
    reason,
    limit,
    hop,
    blockedTargets,
    pausedAt,
    ...(resumedAt !== undefined ? { resumedAt } : {}),
    ...(resumedByUserId ? { resumedByUserId } : {}),
  };
}

export function parseActiveMentionHopPause(
  adapterMeta?: Record<string, unknown> | null,
): MentionHopPauseMeta | null {
  const parsed = parseMentionHopPause(adapterMeta);
  if (!parsed || parsed.status !== 'paused') return null;
  return parsed;
}

export function getMentionHopPauseVersionMs(
  adapterMeta?: Record<string, unknown> | null,
): number {
  const parsed = parseMentionHopPause(adapterMeta);
  if (!parsed) return 0;
  return Math.max(parsed.pausedAt, parsed.resumedAt ?? 0);
}
