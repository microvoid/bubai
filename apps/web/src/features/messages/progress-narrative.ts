import { translate } from '../../shared/i18n';
import type {
  AgentProgressNarrativeItem,
  AgentProgressSnapshot,
  AgentProgressStep,
  AgentProgressStepStatus,
} from './types';

function extractShortTarget(step: AgentProgressStep): string | null {
  const raw = (step.detail || step.label || '').trim();
  if (!raw) return null;
  const stripped = raw
    .replace(/^(?:\u8bfb\u53d6|\u67e5\u770b|\u67e5\u9605|\u7f16\u8f91|\u4fee\u6539|\u641c\u7d22|\u68c0\u7d22|\u8c03\u7528|\u8fd0\u884c|\u6267\u884c|read|view|edit|write|search|grep|find)\s+/iu, '')
    .trim();
  if (!stripped) return null;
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

/**
 * Checks whether a progress snapshot carries any structured narrative or tool trace.
 */
export function hasStructuredProgress(progress?: AgentProgressSnapshot): boolean {
  if (!progress) return false;
  if ((progress.narrative?.length ?? 0) > 0) return true;
  const realSteps = progress.steps.filter((s) => s.id !== 'queued');
  const removedQueued = progress.steps.length - realSteps.length;
  const effectiveTools = Math.max(
    0,
    (progress.toolCount ?? progress.steps.length) - removedQueued,
    realSteps.length,
  );
  return effectiveTools > 0;
}

/**
 * Derives a clean, human-readable Gemini-style narrative stream from a progress snapshot.
 * Prefers native `progress.narrative` (thoughts + Team Agent phases); falls back to
 * semantically coalescing consecutive raw tool steps.
 */
export function deriveVisibleNarrative(
  progress?: AgentProgressSnapshot,
): AgentProgressNarrativeItem[] {
  if (!progress) return [];
  if (progress.narrative && progress.narrative.length > 0) {
    return progress.narrative.filter((item) => item.text.trim().length > 0);
  }

  const realSteps = progress.steps.filter((s) => s.id !== 'queued');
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
