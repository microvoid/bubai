import { translate } from '../../shared/i18n';
import type {
  AgentProgressNarrativeItem,
  AgentProgressSnapshot,
  AgentProgressStep,
  AgentProgressStepStatus,
} from './types';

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

function isMirroredNarrativeStep(step: Pick<AgentProgressStep, 'id'>): boolean {
  return step.id.startsWith('sub:') || step.id.startsWith('explicit:');
}

export function hasMeaningfulStepInfo(step: AgentProgressStep): boolean {
  if (step.id === 'queued') return false;
  if (step.status === 'failed') return true;
  const detail = step.detail?.trim() ?? '';
  const hasMeaningfulDetail = detail.length > 0 && !isBareToolName(detail);
  const label = step.label?.trim() ?? '';
  if (isInternalMetaTool(label) || isInternalMetaTool(detail)) return false;
  if (hasMeaningfulDetail) return true;
  if (label.length > 0 && !isBareToolName(label) && label.toLowerCase() !== 'tool') {
    return true;
  }
  return false;
}

/**
 * Filters raw steps down to high-signal technical trace items, removing
 * synthetic placeholders (`queued`), internal meta tools, bare tool names
 * without details, and `sub:*` / `explicit:*` entries already promoted to the
 * narrative / delegation layer.
 */
export function filterMeaningfulSteps(
  steps?: readonly AgentProgressStep[],
): AgentProgressStep[] {
  if (!steps || steps.length === 0) return [];
  return steps.filter((step) => {
    if (isMirroredNarrativeStep(step)) return false;
    return hasMeaningfulStepInfo(step);
  });
}

export function isDelegationNarrativeItem(
  item: AgentProgressNarrativeItem,
): boolean {
  return item.kind === 'phase' && Boolean(item.actor && item.actor.trim());
}

function extractShortTarget(step: AgentProgressStep): string | null {
  const raw = (step.detail || step.label || '').trim();
  if (!raw || isBareToolName(raw)) return null;
  const stripped = raw
    .replace(/^(?:\u8bfb\u53d6|\u67e5\u770b|\u67e5\u9605|\u7f16\u8f91|\u4fee\u6539|\u641c\u7d22|\u68c0\u7d22|\u8c03\u7528|\u8fd0\u884c|\u6267\u884c|read|view|edit|write|search|grep|find)\s+/iu, '')
    .trim();
  if (!stripped || isBareToolName(stripped)) return null;
  // Extract basename when it looks like a file path.
  if (/[\\/]/.test(stripped) && !/\s/.test(stripped)) {
    const parts = stripped.split(/[\\/]/).filter(Boolean);
    const base = parts[parts.length - 1];
    if (base && base.length <= 42) return base;
  }
  if (stripped.length <= 36 && !/[|;&`$\n]/.test(stripped)) {
    return stripped;
  }
  return null;
}

function classifyShellIntent(step: AgentProgressStep): {
  key: string;
  i18nKey: string;
  defaultValue: string;
} {
  const text = `${step.label} ${step.detail ?? ''}`.toLowerCase();
  if (
    /\b(test|vitest|jest|pytest|playwright|maestro|spec)\b/.test(text) ||
    text.includes('\u6d4b\u8bd5')
  ) {
    return {
      key: 'shell:test',
      i18nKey: 'agents:progress.actions.shellTest',
      defaultValue: '{count, plural, one {Running tests} other {Running tests (#)}}',
    };
  }
  if (
    /\b(tsc|typecheck|build|vite|webpack|esbuild|lint|eslint|biome|prettier|check)\b/.test(text) ||
    text.includes('\u6784\u5efa') ||
    text.includes('\u7c7b\u578b')
  ) {
    return {
      key: 'shell:build',
      i18nKey: 'agents:progress.actions.shellBuild',
      defaultValue: '{count, plural, one {Checking types and build} other {Checking types and build (#)}}',
    };
  }
  if (
    /\bgit\b/.test(text) ||
    text.includes('diff') ||
    text.includes('commit')
  ) {
    return {
      key: 'shell:git',
      i18nKey: 'agents:progress.actions.shellGit',
      defaultValue: '{count, plural, one {Checking code changes} other {Checking code changes (#)}}',
    };
  }
  return {
    key: 'shell:exec',
    i18nKey: 'agents:progress.actions.shellExec',
    defaultValue: '{count, plural, one {Running terminal command} other {Running terminal commands (#)}}',
  };
}

interface SemanticGroup {
  id: string;
  groupKey: string;
  kind: 'thought' | 'phase' | 'action';
  steps: AgentProgressStep[];
  status: AgentProgressStepStatus;
}

function resolveGroupKey(step: AgentProgressStep): {
  groupKey: string;
  kind: 'thought' | 'phase' | 'action';
} {
  if (step.kind === 'thought') {
    return { groupKey: `thought:${step.id}`, kind: 'thought' };
  }
  if (step.kind === 'phase') {
    return { groupKey: `phase:${step.id}`, kind: 'phase' };
  }
  if (step.kind === 'read' || step.kind === 'search') {
    return { groupKey: 'read_search', kind: 'action' };
  }
  if (step.kind === 'edit') {
    return { groupKey: 'edit', kind: 'action' };
  }
  if (step.kind === 'shell') {
    const intent = classifyShellIntent(step);
    return { groupKey: intent.key, kind: 'action' };
  }
  if (step.kind === 'web') {
    return { groupKey: 'web', kind: 'action' };
  }
  if (step.kind === 'task') {
    return { groupKey: 'task', kind: 'action' };
  }
  return { groupKey: 'tool', kind: 'action' };
}

function formatGroupText(group: SemanticGroup): string {
  const count = group.steps.length;
  const first = group.steps[0];
  if (group.kind === 'thought' || group.kind === 'phase') {
    return (first.label || first.detail || '').trim();
  }
  if (group.groupKey === 'read_search') {
    if (count === 1) {
      const target = extractShortTarget(first);
      if (target) {
        return translate('agents:progress.actions.readTarget', 'Inspecting {target}', { target });
      }
    }
    return translate(
      'agents:progress.actions.read',
      '{count, plural, one {Inspecting code and files} other {Inspecting code and files (#)}}',
      { count },
    );
  }
  if (group.groupKey === 'edit') {
    if (count === 1) {
      const target = extractShortTarget(first);
      if (target) {
        return translate('agents:progress.actions.editTarget', 'Editing {target}', { target });
      }
    }
    return translate(
      'agents:progress.actions.edit',
      '{count, plural, one {Editing code files} other {Editing code files (#)}}',
      { count },
    );
  }
  if (group.groupKey.startsWith('shell:')) {
    const { i18nKey, defaultValue } = classifyShellIntent(first);
    return translate(i18nKey, defaultValue, { count });
  }
  if (group.groupKey === 'web') {
    return translate(
      'agents:progress.actions.web',
      '{count, plural, one {Searching web pages} other {Searching web pages (#)}}',
      { count },
    );
  }
  if (group.groupKey === 'task') {
    return translate(
      'agents:progress.actions.task',
      '{count, plural, one {Running subtask} other {Running subtasks (#)}}',
      { count },
    );
  }
  return translate(
    'agents:progress.actions.tool',
    '{count, plural, one {Calling tool} other {Calling tools (#)}}',
    { count },
  );
}

/**
 * Returns whether an activeLabel looks like a verbose raw shell command
 * rather than a concise human-readable intent label.
 */
export function isVerboseRawCommand(label?: string): boolean {
  if (!label) return false;
  const trimmed = label.trim();
  if (trimmed.length > 48) return true;
  if (/[|;&`$\n]/.test(trimmed)) return true;
  if (/^(?:bash|sh|zsh|cd|ls|cat|rg|grep|sed|awk|find|pnpm|npm|bun|yarn|git|python|node)\s+/i.test(trimmed)) {
    return true;
  }
  return false;
}

function filterNarrativeSourceSteps(
  steps?: readonly AgentProgressStep[],
): AgentProgressStep[] {
  if (!steps || steps.length === 0) return [];
  return steps.filter((step) => {
    if (step.id === 'queued') return false;
    if (
      step.status !== 'failed' &&
      (isInternalMetaTool(step.label) || isInternalMetaTool(step.detail))
    ) {
      return false;
    }
    return true;
  });
}

/**
 * Checks whether a progress snapshot carries any structured narrative or tool trace.
 */
export function hasStructuredProgress(progress?: AgentProgressSnapshot): boolean {
  if (!progress) return false;
  if (progress.narrative?.some((item) => item.text.trim().length > 0)) return true;
  if (filterMeaningfulSteps(progress.steps).length > 0) return true;
  if (filterNarrativeSourceSteps(progress.steps).length > 0) return true;
  return progress.steps.length === 0 && (progress.toolCount ?? 0) > 0;
}

/**
 * Derives a clean, human-readable Gemini-style narrative stream from a progress snapshot.
 * Prefers native `progress.narrative` (thoughts + Team Agent phases); falls back to
 * semantically coalescing consecutive non-meta tool steps (including legacy bare tools).
 */
export function deriveVisibleNarrative(
  progress?: AgentProgressSnapshot,
): AgentProgressNarrativeItem[] {
  if (!progress) return [];
  if (progress.narrative && progress.narrative.length > 0) {
    return progress.narrative.filter((item) => item.text.trim().length > 0);
  }

  const realSteps = filterNarrativeSourceSteps(progress.steps);
  if (realSteps.length === 0) return [];

  const groups: SemanticGroup[] = [];
  for (let i = 0; i < realSteps.length; i += 1) {
    const step = realSteps[i];
    const { groupKey, kind } = resolveGroupKey(step);
    const prev = groups[groups.length - 1];
    if (prev && kind === 'action' && prev.groupKey === groupKey) {
      prev.steps.push(step);
      prev.status = step.status;
    } else {
      if (prev && prev.status === 'running') {
        prev.status = 'done';
      }
      groups.push({
        id: `derived-${step.id}`,
        groupKey,
        kind,
        steps: [step],
        status: step.status,
      });
    }
  }

  return groups
    .map((group) => ({
      id: group.id,
      kind: group.kind,
      text: formatGroupText(group),
      status: group.status,
    }))
    .filter((item) => item.text.length > 0);
}

/**
 * Slices the narrative stream to a calm sliding window of the most recent items.
 */
export function getSlidingNarrativeWindow(
  items: readonly AgentProgressNarrativeItem[],
  maxVisible = 4,
): AgentProgressNarrativeItem[] {
  if (maxVisible <= 0 || items.length === 0) return [];
  if (items.length <= maxVisible) return [...items];
  return items.slice(items.length - maxVisible);
}

/**
 * Returns the most relevant active narrative text for compact previews (e.g. thread preview).
 */
export function getActiveNarrativeText(
  progress?: AgentProgressSnapshot,
): string | undefined {
  const items = deriveVisibleNarrative(progress);
  if (items.length === 0) return undefined;
  const running = [...items].reverse().find((item) => item.status === 'running');
  return (running ?? items[items.length - 1])?.text;
}
