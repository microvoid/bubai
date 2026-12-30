export {
  extractThoughtFullText,
  extractThoughtHeadline,
  isShellWrapperCommand,
  summarizeShellCommand,
  unwrapShellCommand,
} from './narrative.js';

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

export interface AgentProgressSubStep {
  id: string;
  kind: AgentProgressStepKind;
  label: string;
  detail?: string;
  status: AgentProgressStepStatus;
}

export interface AgentProgressNarrativeItem {
  id: string;
  kind: AgentProgressNarrativeKind;
  text: string;
  fullText?: string;
  actor?: string;
  status: AgentProgressStepStatus;
  startedAt?: number;
  finishedAt?: number;
  currentAction?: string;
  children?: AgentProgressSubStep[];
  resultSummary?: string;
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
const MAX_LABEL_LEN = 1000;
const MAX_DETAIL_LEN = 4000;
const MAX_ACTIVE_LABEL_LEN = 1000;
const MAX_NARRATIVE_TEXT_LEN = 1000;
const MAX_NARRATIVE_FULL_TEXT_LEN = 4000;
const MAX_NARRATIVE_ACTOR_LEN = 120;
const MAX_NARRATIVE_CURRENT_ACTION_LEN = 1000;
const MAX_NARRATIVE_RESULT_SUMMARY_LEN = 4000;
const MAX_NARRATIVE_CHILDREN = 8;
const MAX_CHILD_LABEL_LEN = 1000;
const MAX_CHILD_DETAIL_LEN = 4000;

const INTERNAL_META_TOOLS = new Set([
  'update_steps',
  'manage_task',
  'manage_subagents',
  'todo_write',
  'todowrite',
]);

const BARE_TOOL_NAMES = new Set([
  'run_command',
  'read_file',
  'edit_file',
  'write_file',
  'view_file',
  'grep_search',
  'find_by_name',
  'list_dir',
  'search_web',
  'read_url_content',
  'command_status',
  'update_steps',
  'manage_task',
  'manage_subagents',
  'todo_write',
  'todowrite',
  'bash',
  'read',
  'edit',
  'write',
  'grep',
  'glob',
  'tool',
  'shell',
  'command_execution',
  'file_change',
  'toolcall',
  'mcptoolcall',
  'websearch',
]);

const BARE_SNAKE_IDENT_RE = /^[a-z]+(?:_[a-z0-9]+)+$/;

function normalizeToolIdentifier(name?: string): string {
  if (typeof name !== 'string') return '';
  return name.trim().replace(/^default_api:/i, '').trim().toLowerCase();
}

export function isInternalMetaTool(name?: string): boolean {
  const normalized = normalizeToolIdentifier(name);
  if (!normalized) return false;
  return INTERNAL_META_TOOLS.has(normalized);
}

export function isBareToolName(text?: string): boolean {
  const normalized = normalizeToolIdentifier(text);
  if (!normalized) return false;
  return BARE_TOOL_NAMES.has(normalized) || BARE_SNAKE_IDENT_RE.test(normalized);
}

export function hasMeaningfulStepInfo(step: AgentProgressStep): boolean {
  if (step.id === 'queued') return false;
  if (step.status === 'failed') return true;
  const detail = step.detail?.trim() ?? '';
  const hasMeaningfulDetail = detail.length > 0 && !isBareToolName(detail);
  const label = step.label?.trim() ?? '';
  if (!hasMeaningfulDetail && isInternalMetaTool(label)) return false;
  if (hasMeaningfulDetail) return true;
  if (label.length > 0 && !isBareToolName(label) && label.toLowerCase() !== 'tool') {
    return true;
  }
  return false;
}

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
    const rawFullText =
      typeof rec.fullText === 'string' && rec.fullText.trim()
        ? truncateLabel(rec.fullText, MAX_NARRATIVE_FULL_TEXT_LEN)
        : undefined;
    const fullText = rawFullText && rawFullText !== text ? rawFullText : undefined;
    const startedAt =
      typeof rec.startedAt === 'number' && Number.isFinite(rec.startedAt) && rec.startedAt > 0
        ? rec.startedAt
        : undefined;
    const finishedAt =
      typeof rec.finishedAt === 'number' && Number.isFinite(rec.finishedAt) && rec.finishedAt > 0
        ? rec.finishedAt
        : undefined;
    const currentAction =
      typeof rec.currentAction === 'string' && rec.currentAction.trim()
        ? truncateLabel(rec.currentAction, MAX_NARRATIVE_CURRENT_ACTION_LEN)
        : undefined;
    const resultSummary =
      typeof rec.resultSummary === 'string' && rec.resultSummary.trim()
        ? truncateLabel(rec.resultSummary, MAX_NARRATIVE_RESULT_SUMMARY_LEN)
        : undefined;

    let children: AgentProgressSubStep[] | undefined;
    if (Array.isArray(rec.children) && rec.children.length > 0) {
      const validChildren: AgentProgressSubStep[] = [];
      for (let j = 0; j < rec.children.length; j += 1) {
        const rawChild = rec.children[j];
        if (!rawChild || typeof rawChild !== 'object') continue;
        const crec = rawChild as Record<string, unknown>;
        const childLabel =
          typeof crec.label === 'string' ? truncateLabel(crec.label, MAX_CHILD_LABEL_LEN) : '';
        if (!childLabel) continue;
        const childKind: AgentProgressStepKind =
          typeof crec.kind === 'string' && VALID_KINDS.has(crec.kind as AgentProgressStepKind)
            ? (crec.kind as AgentProgressStepKind)
            : 'tool';
        const childStatus: AgentProgressStepStatus =
          typeof crec.status === 'string' && VALID_STATUSES.has(crec.status as AgentProgressStepStatus)
            ? (crec.status as AgentProgressStepStatus)
            : 'done';
        const childId =
          typeof crec.id === 'string' && crec.id.trim()
            ? crec.id.trim().slice(0, 80)
            : `child-${j + 1}`;
        const childDetail =
          typeof crec.detail === 'string' && crec.detail.trim()
            ? truncateLabel(crec.detail, MAX_CHILD_DETAIL_LEN)
            : undefined;
        validChildren.push(
          childDetail
            ? { id: childId, kind: childKind, label: childLabel, detail: childDetail, status: childStatus }
            : { id: childId, kind: childKind, label: childLabel, status: childStatus },
        );
      }
      if (validChildren.length > 0) {
        children =
          validChildren.length > MAX_NARRATIVE_CHILDREN
            ? validChildren.slice(-MAX_NARRATIVE_CHILDREN)
            : validChildren;
      }
    }

    validNarrative.push({
      id,
      kind,
      text,
      ...(fullText ? { fullText } : {}),
      ...(actor ? { actor } : {}),
      status,
      ...(startedAt !== undefined ? { startedAt } : {}),
      ...(finishedAt !== undefined ? { finishedAt } : {}),
      ...(currentAction ? { currentAction } : {}),
      ...(children ? { children } : {}),
      ...(resultSummary ? { resultSummary } : {}),
    });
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
      ? truncateLabel(raw.activeLabel, MAX_ACTIVE_LABEL_LEN)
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
  const mergedNarrative: AgentProgressNarrativeItem[] = (existing.narrative ?? []).map((item) => {
    const clonedChildren = item.children?.map((child) => ({ ...child }));
    if (
      hasNewRunningExplicitNarrative &&
      item.kind === 'phase' &&
      item.id.startsWith('explicit:') &&
      item.status === 'running'
    ) {
      const { currentAction: _dropped, ...rest } = item;
      return {
        ...rest,
        status: 'done' as const,
        ...(clonedChildren ? { children: clonedChildren } : {}),
      };
    }
    return {
      ...item,
      ...(clonedChildren ? { children: clonedChildren } : {}),
    };
  });
  for (const item of incoming.narrative ?? []) {
    const cloned = {
      ...item,
      ...(item.children ? { children: item.children.map((child) => ({ ...child })) } : {}),
    };
    const idx = mergedNarrative.findIndex((n) => n.id === item.id);
    if (idx >= 0) {
      mergedNarrative[idx] = cloned;
    } else {
      mergedNarrative.push(cloned);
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
  const now = Date.now();
  const settledStatus: AgentProgressStepStatus =
    outcome === 'completed' ? 'done' : outcome === 'cancelled' ? 'cancelled' : 'failed';
  const narrative = progress.narrative?.length
    ? progress.narrative.map((item) => {
        const nextStatus = item.status === 'running' ? settledStatus : item.status;
        const nextChildren = item.children?.length
          ? item.children.map((child) =>
              child.status === 'running' ? { ...child, status: settledStatus } : { ...child },
            )
          : undefined;
        const nextFinishedAt =
          item.finishedAt !== undefined
            ? item.finishedAt
            : item.startedAt !== undefined
              ? now
              : undefined;
        const { currentAction: _droppedAction, children: _oldChildren, ...rest } = item;
        return {
          ...rest,
          status: nextStatus,
          ...(nextFinishedAt !== undefined ? { finishedAt: nextFinishedAt } : {}),
          ...(nextChildren ? { children: nextChildren } : {}),
        };
      })
    : undefined;
  return {
    toolCount: Math.max(progress.toolCount, progress.steps.length),
    steps: progress.steps.map((step) =>
      step.status === 'running' ? { ...step, status: settledStatus } : step,
    ),
    ...(narrative ? { narrative } : {}),
    updatedAt: Math.max(now, progress.updatedAt ?? 0),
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
      ia.fullText !== ib.fullText ||
      ia.actor !== ib.actor ||
      ia.status !== ib.status ||
      ia.startedAt !== ib.startedAt ||
      ia.finishedAt !== ib.finishedAt ||
      ia.currentAction !== ib.currentAction ||
      ia.resultSummary !== ib.resultSummary
    ) {
      return false;
    }
    const ca = ia.children ?? [];
    const cb = ib.children ?? [];
    if (ca.length !== cb.length) return false;
    for (let j = 0; j < ca.length; j += 1) {
      const cha = ca[j]!;
      const chb = cb[j]!;
      if (
        cha.id !== chb.id ||
        cha.kind !== chb.kind ||
        cha.label !== chb.label ||
        cha.detail !== chb.detail ||
        cha.status !== chb.status
      ) {
        return false;
      }
    }
  }
  return true;
}
