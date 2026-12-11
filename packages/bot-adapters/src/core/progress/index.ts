export { extractThoughtHeadline, summarizeShellCommand } from './narrative.js';

export type AgentProgressStepKind =
  | 'read'
  | 'shell'
  | 'task'
  | 'search'
  | 'edit'
  | 'web'
  | 'tool'
  | 'thought'
  | 'phase';

export type AgentProgressStepStatus = 'running' | 'done' | 'failed' | 'cancelled';

export interface AgentProgressStep {
  id: string;
  kind: AgentProgressStepKind;
  label: string;
  status: AgentProgressStepStatus;
  detail?: string;
}

export type AgentProgressNarrativeKind = 'thought' | 'phase' | 'action';

export interface AgentProgressNarrativeItem {
  id: string;
  kind: AgentProgressNarrativeKind;
  text: string;
  actor?: string;
  status: AgentProgressStepStatus;
}

export interface AgentProgressSnapshot {
  activeLabel?: string;
  toolCount: number;
  steps: AgentProgressStep[];
  narrative?: AgentProgressNarrativeItem[];
  updatedAt?: number;
}

const VALID_KINDS = new Set<AgentProgressStepKind>([
  'read',
  'shell',
  'task',
  'search',
  'edit',
  'web',
  'tool',
  'thought',
  'phase',
]);

const VALID_NARRATIVE_KINDS = new Set<AgentProgressNarrativeKind>([
  'thought',
  'phase',
  'action',
]);

const VALID_STATUSES = new Set<AgentProgressStepStatus>(['running', 'done', 'failed', 'cancelled']);

const MAX_STEPS = 40;
const MAX_NARRATIVE_ITEMS = 12;
const MAX_LABEL_LEN = 140;
const MAX_DETAIL_LEN = 240;
const MAX_NARRATIVE_TEXT_LEN = 140;
const MAX_NARRATIVE_ACTOR_LEN = 48;

export function truncateLabel(input: string, maxLen = MAX_LABEL_LEN): string {
  const cleaned = input.replace(/\s+/g, ' ').trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxLen - 1))}…`;
}

export function basenameOf(pathLike: string): string {
  const normalized = pathLike.replace(/\\/g, '/').replace(/\/+$/, '');
  const idx = normalized.lastIndexOf('/');
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

/**
 * Validates and normalizes an external or adapter-produced progress payload
 * into the fixed server contract.
 */
export function normalizeProgressSnapshot(input: unknown): AgentProgressSnapshot | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const raw = input as Record<string, unknown>;
  const rawSteps = Array.isArray(raw.steps) ? raw.steps : [];

  const windowedSteps = rawSteps.length > MAX_STEPS ? rawSteps.slice(-MAX_STEPS) : rawSteps;
  const steps: AgentProgressStep[] = [];
  for (let i = 0; i < windowedSteps.length; i += 1) {
    const item = windowedSteps[i];
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const label = typeof rec.label === 'string' ? truncateLabel(rec.label) : '';
    if (!label) continue;

    const kind: AgentProgressStepKind =
      typeof rec.kind === 'string' && VALID_KINDS.has(rec.kind as AgentProgressStepKind)
        ? (rec.kind as AgentProgressStepKind)
        : 'tool';
    const status: AgentProgressStepStatus =
      typeof rec.status === 'string' && VALID_STATUSES.has(rec.status as AgentProgressStepStatus)
        ? (rec.status as AgentProgressStepStatus)
        : 'done';
    const id =
      typeof rec.id === 'string' && rec.id.trim()
        ? rec.id.trim().slice(0, 80)
        : `step-${i + 1}`;
    const detail =
      typeof rec.detail === 'string' && rec.detail.trim()
        ? truncateLabel(rec.detail, MAX_DETAIL_LEN)
        : undefined;

    steps.push(detail ? { id, kind, label, status, detail } : { id, kind, label, status });
  }

  const rawNarrative = Array.isArray(raw.narrative) ? raw.narrative : [];
  const validNarrative: AgentProgressNarrativeItem[] = [];
  for (let i = 0; i < rawNarrative.length; i += 1) {
    const item = rawNarrative[i];
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const text =
      typeof rec.text === 'string' ? truncateLabel(rec.text, MAX_NARRATIVE_TEXT_LEN) : '';
    if (!text) continue;

    const kind: AgentProgressNarrativeKind =
      typeof rec.kind === 'string' && VALID_NARRATIVE_KINDS.has(rec.kind as AgentProgressNarrativeKind)
        ? (rec.kind as AgentProgressNarrativeKind)
        : 'thought';
    const status: AgentProgressStepStatus =
      typeof rec.status === 'string' && VALID_STATUSES.has(rec.status as AgentProgressStepStatus)
        ? (rec.status as AgentProgressStepStatus)
        : 'done';
    const id =
      typeof rec.id === 'string' && rec.id.trim()
        ? rec.id.trim().slice(0, 80)
        : `nar-${i + 1}`;
    const actor =
      typeof rec.actor === 'string' && rec.actor.trim()
        ? truncateLabel(rec.actor, MAX_NARRATIVE_ACTOR_LEN)
        : undefined;

    validNarrative.push(actor ? { id, kind, text, actor, status } : { id, kind, text, status });
  }
  const narrative =
    validNarrative.length > MAX_NARRATIVE_ITEMS
      ? validNarrative.slice(-MAX_NARRATIVE_ITEMS)
      : validNarrative;

  const rawCount = typeof raw.toolCount === 'number' && Number.isFinite(raw.toolCount)
    ? Math.max(0, Math.floor(raw.toolCount))
    : steps.length;
  const toolCount = Math.max(rawCount, steps.length);

  const activeLabel =
    typeof raw.activeLabel === 'string' && raw.activeLabel.trim()
      ? truncateLabel(raw.activeLabel, 96)
      : undefined;

  if (!activeLabel && toolCount === 0 && steps.length === 0 && narrative.length === 0) {
    return undefined;
  }

  return {
    ...(activeLabel ? { activeLabel } : {}),
    toolCount,
    steps,
    ...(narrative.length > 0 ? { narrative } : {}),
    updatedAt:
      typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt)
        ? raw.updatedAt
        : Date.now(),
  };
}

/**
 * Merges an incoming incremental progress update (such as an explicit milestone phase)
 * into an existing progress snapshot without wiping active running tool steps.
 */
export function mergeProgressSnapshots(
  existing: AgentProgressSnapshot | undefined,
  incoming: AgentProgressSnapshot,
): AgentProgressSnapshot {
  if (!existing) return incoming;

  const hasNewRunningExplicitStep = incoming.steps.some(
    (s) => s.kind === 'phase' && s.id.startsWith('explicit:') && s.status === 'running',
  );
  const mergedSteps: AgentProgressStep[] = existing.steps.map((step) =>
    hasNewRunningExplicitStep &&
    step.kind === 'phase' &&
    step.id.startsWith('explicit:') &&
    step.status === 'running'
      ? { ...step, status: 'done' as const }
      : { ...step },
  );
  let addedSteps = 0;
  for (const step of incoming.steps) {
    const idx = mergedSteps.findIndex((s) => s.id === step.id);
    if (idx >= 0) {
      mergedSteps[idx] = { ...step };
    } else {
      mergedSteps.push({ ...step });
      addedSteps += 1;
    }
  }

  const hasNewRunningExplicitNarrative = (incoming.narrative ?? []).some(
    (n) => n.kind === 'phase' && n.id.startsWith('explicit:') && n.status === 'running',
  );
  const mergedNarrative: AgentProgressNarrativeItem[] = (existing.narrative ?? []).map((item) =>
    hasNewRunningExplicitNarrative &&
    item.kind === 'phase' &&
    item.id.startsWith('explicit:') &&
    item.status === 'running'
      ? { ...item, status: 'done' as const }
      : { ...item },
  );
  for (const item of incoming.narrative ?? []) {
    const idx = mergedNarrative.findIndex((n) => n.id === item.id);
    if (idx >= 0) {
      mergedNarrative[idx] = { ...item };
    } else {
      mergedNarrative.push({ ...item });
    }
  }

  return (
    normalizeProgressSnapshot({
      activeLabel: incoming.activeLabel ?? existing.activeLabel,
      toolCount: Math.max(existing.toolCount + addedSteps, mergedSteps.length),
      steps: mergedSteps,
      narrative: mergedNarrative,
      updatedAt: Math.max(existing.updatedAt ?? 0, incoming.updatedAt ?? Date.now()),
    }) ?? incoming
  );
}

/**
 * Transitions a live progress snapshot into a settled state while keeping
 * its collapsible tool-call trace intact on the completed/failed/cancelled message.
 */
export function finalizeProgressSnapshot(
  progress: AgentProgressSnapshot | undefined,
  outcome: 'completed' | 'failed' | 'cancelled',
): AgentProgressSnapshot | undefined {
  if (!progress) return undefined;
  const settledStatus: AgentProgressStepStatus =
    outcome === 'completed' ? 'done' : outcome === 'cancelled' ? 'cancelled' : 'failed';
  const narrative = progress.narrative?.length
    ? progress.narrative.map((item) =>
        item.status === 'running' ? { ...item, status: settledStatus } : item,
      )
    : undefined;
  return {
    toolCount: Math.max(progress.toolCount, progress.steps.length),
    steps: progress.steps.map((step) =>
      step.status === 'running' ? { ...step, status: settledStatus } : step,
    ),
    ...(narrative ? { narrative } : {}),
    updatedAt: Date.now(),
  };
}

/**
 * Structural equality ignoring `updatedAt` so callers skip redundant DB writes
 * and WebSocket broadcasts.
 */
export function progressSnapshotEquals(
  a: AgentProgressSnapshot | undefined,
  b: AgentProgressSnapshot | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.activeLabel !== b.activeLabel || a.toolCount !== b.toolCount) return false;
  if (a.steps.length !== b.steps.length) return false;
  for (let i = 0; i < a.steps.length; i += 1) {
    const sa = a.steps[i]!;
    const sb = b.steps[i]!;
    if (
      sa.id !== sb.id ||
      sa.kind !== sb.kind ||
      sa.label !== sb.label ||
      sa.status !== sb.status ||
      sa.detail !== sb.detail
    ) {
      return false;
    }
  }
  const na = a.narrative ?? [];
  const nb = b.narrative ?? [];
  if (na.length !== nb.length) return false;
  for (let i = 0; i < na.length; i += 1) {
    const ia = na[i]!;
    const ib = nb[i]!;
    if (
      ia.id !== ib.id ||
      ia.kind !== ib.kind ||
      ia.text !== ib.text ||
      ia.actor !== ib.actor ||
      ia.status !== ib.status
    ) {
      return false;
    }
  }
  return true;
}
