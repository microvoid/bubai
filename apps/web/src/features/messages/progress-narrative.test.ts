import { describe, expect, test } from 'bun:test';
import { getLocalePreference, setLocalePreference } from '../../shared/i18n';
import {
  deriveVisibleNarrative,
  filterMeaningfulSteps,
  getActiveNarrativeText,
  getSlidingNarrativeWindow,
  hasMeaningfulStepInfo,
  hasStructuredProgress,
  isBareToolName,
  isDelegationNarrativeItem,
  isInternalMetaTool,
  isVerboseRawCommand,
} from './progress-narrative';
import type { AgentProgressSnapshot } from './types';

describe('progress-narrative', () => {
  test('prefers native progress.narrative over raw steps', () => {
    const snapshot: AgentProgressSnapshot = {
      toolCount: 3,
      steps: [
        { id: 's1', kind: 'read', label: 'a.ts', status: 'done' },
        { id: 's2', kind: 'shell', label: 'bun test', status: 'running' },
      ],
      narrative: [
        { id: 'n1', kind: 'thought', text: '正在定位消息渲染瓶颈', status: 'done' },
        { id: 'n2', kind: 'phase', text: '交由 UI 专家重排布局', actor: 'ui-bot', status: 'running' },
      ],
    };

    const visible = deriveVisibleNarrative(snapshot);
    expect(visible).toHaveLength(2);
    expect(visible[0].text).toBe('正在定位消息渲染瓶颈');
    expect(visible[1].actor).toBe('ui-bot');
    expect(visible[1].status).toBe('running');
  });

  test('coalesces consecutive read/search, edit, and shell intents into concise localized narrative', async () => {
    const prevPref = getLocalePreference();
    const snapshot: AgentProgressSnapshot = {
      toolCount: 8,
      steps: [
        { id: 'queued', kind: 'task', label: 'queued', status: 'done' },
        { id: '1', kind: 'read', label: '读取 apps/web/src/App.tsx', detail: 'apps/web/src/App.tsx', status: 'done' },
        { id: '2', kind: 'search', label: '搜索 AgentProgressCard', status: 'done' },
        { id: '3', kind: 'read', label: '读取 types.ts', status: 'done' },
        { id: '4', kind: 'edit', label: '修改 AgentProgressCard.tsx', detail: 'apps/web/src/features/messages/AgentProgressCard.tsx', status: 'done' },
        { id: '5', kind: 'shell', label: 'pnpm --filter @bubai/web typecheck', status: 'done' },
        { id: '6', kind: 'shell', label: 'pnpm --filter @bubai/web build', status: 'done' },
        { id: '7', kind: 'shell', label: 'bun test apps/web/src/', status: 'running' },
      ],
    };

    try {
      await setLocalePreference('zh-CN');
      const zhVisible = deriveVisibleNarrative(snapshot);
      expect(zhVisible.map((i) => ({ text: i.text, status: i.status }))).toEqual([
        { text: '查阅相关代码与文件 (3)', status: 'done' },
        { text: '修改 AgentProgressCard.tsx', status: 'done' },
        { text: '检查类型与构建 (2)', status: 'done' },
        { text: '运行测试验证', status: 'running' },
      ]);

      await setLocalePreference('en');
      const enVisible = deriveVisibleNarrative(snapshot);
      expect(enVisible.map((i) => ({ text: i.text, status: i.status }))).toEqual([
        { text: 'Inspecting code and files (3)', status: 'done' },
        { text: 'Editing AgentProgressCard.tsx', status: 'done' },
        { text: 'Checking types and build (2)', status: 'done' },
        { text: 'Running tests', status: 'running' },
      ]);
    } finally {
      await setLocalePreference(prevPref);
    }
  });

  test('getSlidingNarrativeWindow keeps only the most recent N items', () => {
    const items = [1, 2, 3, 4, 5, 6].map((n) => ({
      id: `n-${n}`,
      kind: 'thought' as const,
      text: `步骤 ${n}`,
      status: n === 6 ? ('running' as const) : ('done' as const),
    }));
    const win = getSlidingNarrativeWindow(items, 4);
    expect(win.map((i) => i.id)).toEqual(['n-3', 'n-4', 'n-5', 'n-6']);
  });

  test('hasStructuredProgress recognizes narrative-only snapshots and ignores queued placeholder', () => {
    expect(hasStructuredProgress(undefined)).toBe(false);
    expect(
      hasStructuredProgress({
        toolCount: 1,
        steps: [{ id: 'queued', kind: 'task', label: 'queued', status: 'running' }],
      }),
    ).toBe(false);
    expect(
      hasStructuredProgress({
        toolCount: 0,
        steps: [],
        narrative: [{ id: 'n1', kind: 'thought', text: '分析问题中', status: 'done' }],
      }),
    ).toBe(true);
  });

  test('detects verbose raw shell commands and extracts active narrative text', () => {
    expect(isVerboseRawCommand('pnpm --filter @bubai/web typecheck && pnpm build')).toBe(true);
    expect(isVerboseRawCommand('正在深入思考')).toBe(false);
    expect(
      getActiveNarrativeText({
        toolCount: 0,
        steps: [],
        narrative: [
          { id: '1', kind: 'thought', text: '先看下类型定义', status: 'done' },
          { id: '2', kind: 'thought', text: '准备更新进度卡片', status: 'running' },
        ],
      }),
    ).toBe('准备更新进度卡片');
  });

  test('classifies internal meta tools, bare tool names, and delegation narrative items', () => {
    expect(isInternalMetaTool('update_steps')).toBe(true);
    expect(isInternalMetaTool('default_api:update_steps')).toBe(true);
    expect(isInternalMetaTool('DEFAULT_API:Manage_Task')).toBe(true);
    expect(isInternalMetaTool('manage_subagents')).toBe(true);
    expect(isInternalMetaTool('todo_write')).toBe(true);
    expect(isInternalMetaTool('TodoWrite')).toBe(true);
    expect(isInternalMetaTool('read_file')).toBe(false);
    expect(isInternalMetaTool('run_command')).toBe(false);
    expect(isInternalMetaTool(undefined)).toBe(false);

    expect(isBareToolName('run_command')).toBe(true);
    expect(isBareToolName('default_api:read_file')).toBe(true);
    expect(isBareToolName('Tool')).toBe(true);
    expect(isBareToolName('ToolCall')).toBe(true);
    expect(isBareToolName('McpToolCall')).toBe(true);
    expect(isBareToolName('WebSearch')).toBe(true);
    expect(isBareToolName('custom_snake_tool')).toBe(true);
    expect(isBareToolName('package.json')).toBe(false);
    expect(isBareToolName('pnpm test')).toBe(false);
    expect(isBareToolName('/src/index.ts')).toBe(false);
    expect(isBareToolName('运行测试')).toBe(false);

    expect(
      isDelegationNarrativeItem({
        id: 'sub:ops',
        kind: 'phase',
        actor: 'bubai-team-运维',
        text: 'Stage B Release',
        status: 'running',
      }),
    ).toBe(true);
    expect(
      isDelegationNarrativeItem({
        id: 't1',
        kind: 'thought',
        actor: 'dev-bot',
        text: '思考中',
        status: 'done',
      }),
    ).toBe(false);
    expect(
      isDelegationNarrativeItem({
        id: 'p1',
        kind: 'phase',
        actor: '   ',
        text: '本地阶段',
        status: 'done',
      }),
    ).toBe(false);
  });

  test('filters queued, meta tools, bare tools, and sub:/explicit: duplicates from meaningful trace steps', () => {
    const steps = [
      { id: 'queued', kind: 'task' as const, label: 'queued', status: 'done' as const },
      { id: 'm1', kind: 'tool' as const, label: 'update_steps', status: 'done' as const },
      { id: 'm2', kind: 'tool' as const, label: 'default_api:manage_task', detail: 'manage_task', status: 'done' as const },
      { id: 'b1', kind: 'shell' as const, label: 'run_command', status: 'done' as const },
      { id: 'b2', kind: 'read' as const, label: 'read_file', status: 'done' as const },
      { id: 'sub:ops-1', kind: 'task' as const, label: '[bubai-team-运维] Stage B', status: 'done' as const },
      { id: 'explicit:1001', kind: 'phase' as const, label: '阶段一完成', status: 'done' as const },
      { id: 'ok1', kind: 'read' as const, label: 'read_file', detail: '/repo/package.json', status: 'done' as const },
      { id: 'ok2', kind: 'shell' as const, label: '运行测试', detail: 'bun test', status: 'done' as const },
      { id: 'err1', kind: 'tool' as const, label: 'update_steps', status: 'failed' as const },
    ];

    expect(hasMeaningfulStepInfo(steps[0])).toBe(false);
    expect(hasMeaningfulStepInfo(steps[1])).toBe(false);
    expect(hasMeaningfulStepInfo(steps[3])).toBe(false);
    expect(hasMeaningfulStepInfo(steps[7])).toBe(true);
    expect(hasMeaningfulStepInfo(steps[9])).toBe(true);

    const meaningful = filterMeaningfulSteps(steps);
    expect(meaningful.map((s) => s.id)).toEqual(['ok1', 'ok2', 'err1']);
  });

  test('pure-tool mode with only bare tools derives concise human-readable narrative without leaking tool names', async () => {
    const prevPref = getLocalePreference();
    const snapshot: AgentProgressSnapshot = {
      toolCount: 6,
      steps: [
        { id: '1', kind: 'read', label: 'read_file', status: 'done' },
        { id: '2', kind: 'read', label: 'read_file', status: 'done' },
        { id: '3', kind: 'read', label: 'read_file', status: 'done' },
        { id: '4', kind: 'shell', label: 'run_command', status: 'done' },
        { id: '5', kind: 'shell', label: 'run_command', status: 'done' },
        { id: '6', kind: 'tool', label: 'update_steps', status: 'done' },
      ],
    };

    try {
      await setLocalePreference('zh-CN');
      expect(filterMeaningfulSteps(snapshot.steps)).toEqual([]);
      expect(hasStructuredProgress(snapshot)).toBe(true);
      expect(deriveVisibleNarrative(snapshot).map((i) => i.text)).toEqual([
        '查阅相关代码与文件 (3)',
        '执行终端命令 (2)',
      ]);

      await setLocalePreference('en');
      expect(deriveVisibleNarrative(snapshot).map((i) => i.text)).toEqual([
        'Inspecting code and files (3)',
        'Running terminal commands (2)',
      ]);
    } finally {
      await setLocalePreference(prevPref);
    }

    expect(
      hasStructuredProgress({
        toolCount: 2,
        steps: [
          { id: 'queued', kind: 'task', label: 'queued', status: 'done' },
          { id: 'm1', kind: 'tool', label: 'update_steps', status: 'done' },
        ],
      }),
    ).toBe(false);
  });
});
