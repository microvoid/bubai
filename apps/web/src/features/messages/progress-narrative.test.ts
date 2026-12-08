import { describe, expect, test } from 'bun:test';
import { getLocalePreference, setLocalePreference } from '../../shared/i18n';
import {
  deriveVisibleNarrative,
  getActiveNarrativeText,
  getSlidingNarrativeWindow,
  hasStructuredProgress,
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
});
