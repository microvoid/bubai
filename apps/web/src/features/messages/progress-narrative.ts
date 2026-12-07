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
    .replace(/^(?:读取|查看|查阅|编辑|修改|搜索|检索|调用|运行|执行|read|view|edit|write|search|grep|find)\s+/iu, '')
    .trim();
  if (!stripped) return null;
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

function classifyShellIntent(step: AgentProgressStep): { key: string; label: string } {
  const text = `${step.label} ${step.detail ?? ''}`.toLowerCase();
  if (
    /\b(test|vitest|jest|pytest|playwright|maestro|spec)\b/.test(text) ||
    text.includes('测试')
  ) {
    return { key: 'shell:test', label: '运行测试验证' };
  }
  if (
    /\b(tsc|typecheck|build|vite|webpack|esbuild|lint|eslint|biome|prettier|check)\b/.test(text) ||
    text.includes('构建') ||
    text.includes('类型')
  ) {
    return { key: 'shell:build', label: '检查类型与构建' };
  }
  if (
    /\bgit\b/.test(text) ||
    text.includes('diff') ||
    text.includes('commit')
  ) {
    return { key: 'shell:git', label: '检查代码变更' };
  }
  return { key: 'shell:exec', label: '执行终端命令' };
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
      if (target) return `查阅 ${target}`;
      return '查阅相关代码与文件';
    }
    return `查阅相关代码与文件 (${count})`;
  }
  if (group.groupKey === 'edit') {
    if (count === 1) {
      const target = extractShortTarget(first);
      if (target) return `修改 ${target}`;
      return '修改代码文件';
    }
    return `修改代码文件 (${count})`;
  }
  if (group.groupKey.startsWith('shell:')) {
    const { label } = classifyShellIntent(first);
    return count > 1 ? `${label} (${count})` : label;
  }
  if (group.groupKey === 'web') {
    return count > 1 ? `检索网页与页面 (${count})` : '检索网页与页面';
  }
  if (group.groupKey === 'task') {
    return count > 1 ? `执行子任务 (${count})` : '执行子任务';
  }
  return count > 1 ? `调用工具 (${count})` : '调用工具';
}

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

export function getSlidingNarrativeWindow(
  items: readonly AgentProgressNarrativeItem[],
  maxVisible = 4,
): AgentProgressNarrativeItem[] {
  if (maxVisible <= 0 || items.length === 0) return [];
  if (items.length <= maxVisible) return [...items];
  return items.slice(items.length - maxVisible);
}

export function getActiveNarrativeText(
  progress?: AgentProgressSnapshot,
): string | undefined {
  const items = deriveVisibleNarrative(progress);
  if (items.length === 0) return undefined;
  const running = [...items].reverse().find((item) => item.status === 'running');
  return (running ?? items[items.length - 1])?.text;
}
