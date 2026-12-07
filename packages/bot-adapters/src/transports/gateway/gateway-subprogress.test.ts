import { describe, expect, it } from 'bun:test';
import type { AgentProgressSnapshot } from '../../core/progress/index.js';
import { composeDelegatedProgressSnapshot, type SubProgressEntry } from './gateway.js';

describe('composeDelegatedProgressSnapshot (milestone aggregation)', () => {
  it('aggregates many child tool steps into one narrative milestone and one summary step without flattening', () => {
    const parentSnapshot: AgentProgressSnapshot = {
      activeLabel: '协调子任务',
      toolCount: 2,
      steps: [
        { id: 'p1', kind: 'read', label: '读取需求文档', status: 'done' },
        { id: 'p2', kind: 'shell', label: '委派 Dev Bot：修复构建错误', status: 'running' },
      ],
      narrative: [
        { id: 'pt1', kind: 'thought', text: '拆解任务并委派给 Dev Bot', status: 'done' },
      ],
      updatedAt: 1000,
    };

    const childSteps = Array.from({ length: 20 }, (_, i) => ({
      id: `cs-${i + 1}`,
      kind: 'shell' as const,
      label: `子命令 ${i + 1}`,
      status: i === 19 ? ('running' as const) : ('done' as const),
    }));

    const subProgress = new Map<string, SubProgressEntry>([
      [
        'sub-dev',
        {
          sourceLabel: 'Dev Bot',
          milestoneLabel: '修复构建错误并补齐测试',
          steps: childSteps,
          narrative: [
            { id: 'cn-1', kind: 'thought', text: '定位 TS 编译失败文件', status: 'done' },
          ],
          activeLabel: '子命令 20',
        },
      ],
    ]);

    const composed = composeDelegatedProgressSnapshot(parentSnapshot, subProgress, 5000);
    expect(composed).toBeDefined();
    // Tool count must NOT be inflated by 20 child commands: parentCount (2) + subProgress.size (1) = 3
    expect(composed!.toolCount).toBe(3);
    // Parent steps (2) + 1 aggregated summary step = 3 (no 20 raw child steps flattened)
    expect(composed!.steps).toHaveLength(3);
    expect(composed!.steps[2]).toEqual({
      id: 'sub:sub-dev',
      kind: 'task',
      label: '[Dev Bot] 修复构建错误并补齐测试',
      detail: '子命令 20',
      status: 'running',
    });
    // Preserves parent narrative and appends 1 high-level milestone
    expect(composed!.narrative).toEqual([
      { id: 'pt1', kind: 'thought', text: '拆解任务并委派给 Dev Bot', status: 'done' },
      {
        id: 'sub:sub-dev',
        kind: 'phase',
        actor: 'Dev Bot',
        text: '修复构建错误并补齐测试',
        status: 'running',
      },
    ]);
    expect(composed!.activeLabel).toBe('[Dev Bot] 修复构建错误并补齐测试');
  });

  it('falls back to child narrative text when milestoneLabel is absent and settles status on outcome', () => {
    const subProgress = new Map<string, SubProgressEntry>([
      [
        'sub-qa',
        {
          sourceLabel: 'QA Bot',
          steps: [],
          narrative: [
            { id: 'n1', kind: 'thought', text: '检查首屏渲染结果', status: 'done' },
            { id: 'n2', kind: 'phase', text: '完成端到端截图验收', status: 'done' },
          ],
          outcome: 'done',
        },
      ],
      [
        'sub-ops',
        {
          sourceLabel: 'Ops Bot',
          milestoneLabel: '部署 Preview 环境',
          steps: [{ id: 'o1', kind: 'shell', label: '构建 Docker 镜像', status: 'failed' }],
          outcome: 'failed',
        },
      ],
    ]);

    const composed = composeDelegatedProgressSnapshot(undefined, subProgress, 6000);
    expect(composed).toBeDefined();
    expect(composed!.toolCount).toBe(2);
    expect(composed!.activeLabel).toBeUndefined();
    expect(composed!.narrative).toEqual([
      { id: 'sub:sub-qa', kind: 'phase', actor: 'QA Bot', text: '完成端到端截图验收', status: 'done' },
      { id: 'sub:sub-ops', kind: 'phase', actor: 'Ops Bot', text: '部署 Preview 环境', status: 'failed' },
    ]);
    expect(composed!.steps).toEqual([
      {
        id: 'sub:sub-qa',
        kind: 'task',
        label: '[QA Bot] 完成端到端截图验收',
        detail: '完成端到端截图验收',
        status: 'done',
      },
      {
        id: 'sub:sub-ops',
        kind: 'task',
        label: '[Ops Bot] 部署 Preview 环境',
        detail: '构建 Docker 镜像',
        status: 'failed',
      },
    ]);
  });
});
