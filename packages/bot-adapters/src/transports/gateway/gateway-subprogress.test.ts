import { describe, expect, it } from 'bun:test';
import type { AgentProgressSnapshot } from '../../core/progress/index.js';
import {
  composeDelegatedProgressSnapshot,
  type ExplicitProgressEntry,
  type SubProgressEntry,
} from './gateway.js';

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
    // Preserves parent narrative and appends 1 high-level milestone with structured v2 children & currentAction
    expect(composed!.narrative).toHaveLength(2);
    expect(composed!.narrative?.[0]).toEqual({
      id: 'pt1',
      kind: 'thought',
      text: '拆解任务并委派给 Dev Bot',
      status: 'done',
    });
    expect(composed!.narrative?.[1]).toMatchObject({
      id: 'sub:sub-dev',
      kind: 'phase',
      actor: 'Dev Bot',
      text: '修复构建错误并补齐测试',
      status: 'running',
      currentAction: '子命令 20',
    });
    // Children cap at 8 and keep high-signal child narrative plus latest meaningful steps
    expect(composed!.narrative?.[1]?.children).toHaveLength(8);
    expect(composed!.narrative?.[1]?.children?.[0]).toEqual({
      id: 'nar:cn-1',
      kind: 'thought',
      label: '定位 TS 编译失败文件',
      status: 'done',
    });
    expect(composed!.narrative?.[1]?.children?.[7]).toEqual({
      id: 'step:cs-20',
      kind: 'shell',
      label: '子命令 20',
      status: 'running',
    });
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
      {
        id: 'sub:sub-qa',
        kind: 'phase',
        actor: 'QA Bot',
        text: '完成端到端截图验收',
        status: 'done',
        children: [
          { id: 'nar:n1', kind: 'thought', label: '检查首屏渲染结果', status: 'done' },
          { id: 'nar:n2', kind: 'phase', label: '完成端到端截图验收', status: 'done' },
        ],
      },
      {
        id: 'sub:sub-ops',
        kind: 'phase',
        actor: 'Ops Bot',
        text: '部署 Preview 环境',
        status: 'failed',
        children: [
          { id: 'step:o1', kind: 'shell', label: '构建 Docker 镜像', status: 'failed' },
        ],
      },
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

  it('uses 已取消 fallback for cancelled sub-tasks without setting activeLabel, and coexists with same-role retries', () => {
    const parentSnapshot: AgentProgressSnapshot = {
      activeLabel: '协调子任务',
      toolCount: 1,
      steps: [{ id: 'p1', kind: 'thought', label: '规划委托参数', status: 'done' }],
      narrative: [{ id: 'pt1', kind: 'thought', text: '规划委托参数', status: 'done' }],
      updatedAt: 1000,
    };

    // 1) Cancelled sub-task with no milestone/narrative/activeLabel falls back to '已取消'
    const onlyCancelled = new Map<string, SubProgressEntry>([
      [
        'sub-dev-1',
        {
          sourceLabel: 'Dev Bot',
          steps: [],
          outcome: 'cancelled',
        },
      ],
    ]);
    const cancelledOnlySnapshot = composeDelegatedProgressSnapshot(undefined, onlyCancelled, 7000);
    expect(cancelledOnlySnapshot).toBeDefined();
    expect(cancelledOnlySnapshot!.activeLabel).toBeUndefined();
    expect(cancelledOnlySnapshot!.narrative).toEqual([
      { id: 'sub:sub-dev-1', kind: 'phase', actor: 'Dev Bot', text: '已取消', status: 'cancelled' },
    ]);
    expect(cancelledOnlySnapshot!.steps).toEqual([
      { id: 'sub:sub-dev-1', kind: 'task', label: '[Dev Bot] 已取消', status: 'cancelled' },
    ]);

    // 2) Cancelled attempt + active retry by the same role coexist in subProgress map
    const withRunningRetry = new Map<string, SubProgressEntry>([
      [
        'sub-dev-1',
        {
          sourceLabel: 'Dev Bot',
          milestoneLabel: '初次尝试修复协议',
          steps: [{ id: 's1', kind: 'read', label: '读取 gateway.ts', status: 'cancelled' }],
          outcome: 'cancelled',
        },
      ],
      [
        'sub-dev-2',
        {
          sourceLabel: 'Dev Bot',
          milestoneLabel: '调整参数后重新修复协议',
          steps: [{ id: 's2', kind: 'edit', label: '编辑 daemon.ts', status: 'running' }],
          activeLabel: '编辑 daemon.ts',
        },
      ],
    ]);
    const retryRunningSnapshot = composeDelegatedProgressSnapshot(parentSnapshot, withRunningRetry, 8000);
    expect(retryRunningSnapshot).toBeDefined();
    expect(retryRunningSnapshot!.toolCount).toBe(3);
    expect(retryRunningSnapshot!.activeLabel).toBe('[Dev Bot] 调整参数后重新修复协议');
    expect(retryRunningSnapshot!.narrative).toEqual([
      { id: 'pt1', kind: 'thought', text: '规划委托参数', status: 'done' },
      {
        id: 'sub:sub-dev-1',
        kind: 'phase',
        actor: 'Dev Bot',
        text: '初次尝试修复协议',
        status: 'cancelled',
        children: [{ id: 'step:s1', kind: 'read', label: '读取 gateway.ts', status: 'cancelled' }],
      },
      {
        id: 'sub:sub-dev-2',
        kind: 'phase',
        actor: 'Dev Bot',
        text: '调整参数后重新修复协议',
        status: 'running',
        currentAction: '编辑 daemon.ts',
        children: [{ id: 'step:s2', kind: 'edit', label: '编辑 daemon.ts', status: 'running' }],
      },
    ]);
    expect(retryRunningSnapshot!.steps.slice(1)).toEqual([
      {
        id: 'sub:sub-dev-1',
        kind: 'task',
        label: '[Dev Bot] 初次尝试修复协议',
        detail: '读取 gateway.ts',
        status: 'cancelled',
      },
      {
        id: 'sub:sub-dev-2',
        kind: 'task',
        label: '[Dev Bot] 调整参数后重新修复协议',
        detail: '编辑 daemon.ts',
        status: 'running',
      },
    ]);

    // 3) Once the retry completes, the earlier cancelled attempt stays 'cancelled' (not 'failed') and retry is 'done'
    const withCompletedRetry = new Map<string, SubProgressEntry>([
      [
        'sub-dev-1',
        {
          sourceLabel: 'Dev Bot',
          milestoneLabel: '初次尝试修复协议',
          steps: [{ id: 's1', kind: 'read', label: '读取 gateway.ts', status: 'cancelled' }],
          outcome: 'cancelled',
        },
      ],
      [
        'sub-dev-2',
        {
          sourceLabel: 'Dev Bot',
          milestoneLabel: '调整参数后重新修复协议',
          steps: [{ id: 's2', kind: 'edit', label: '编辑 daemon.ts', status: 'done' }],
          outcome: 'done',
        },
      ],
    ]);
    const retryDoneSnapshot = composeDelegatedProgressSnapshot(parentSnapshot, withCompletedRetry, 9000);
    expect(retryDoneSnapshot).toBeDefined();
    expect(retryDoneSnapshot!.activeLabel).toBe('协调子任务');
    expect(retryDoneSnapshot!.steps.slice(1).map((s) => ({ id: s.id, status: s.status }))).toEqual([
      { id: 'sub:sub-dev-1', status: 'cancelled' },
      { id: 'sub:sub-dev-2', status: 'done' },
    ]);
    expect(retryDoneSnapshot!.narrative?.slice(1).map((n) => ({ id: n.id, status: n.status }))).toEqual([
      { id: 'sub:sub-dev-1', status: 'cancelled' },
      { id: 'sub:sub-dev-2', status: 'done' },
    ]);
  });

  it('merges explicit --kind progress milestones as phase narrative+steps and preserves them across later CLI snapshots', () => {
    const explicit: ExplicitProgressEntry[] = [
      { id: 'explicit:1', text: '正在拉取并分析日志', status: 'done' },
      { id: 'explicit:2', text: '正在执行回归验证', status: 'running' },
    ];
    const cliSnapshot: AgentProgressSnapshot = {
      activeLabel: '运行 shell 命令',
      toolCount: 1,
      steps: [{ id: 'tool-1', kind: 'shell', label: '运行测试脚本', status: 'running' }],
      narrative: [{ id: 'n-1', kind: 'thought', text: '检查测试输出', status: 'done' }],
      updatedAt: 7000,
    };

    const composed = composeDelegatedProgressSnapshot(cliSnapshot, new Map(), 7500, explicit);
    expect(composed).toBeDefined();
    expect(composed!.activeLabel).toBe('正在执行回归验证');
    expect(composed!.narrative).toEqual([
      { id: 'n-1', kind: 'thought', text: '检查测试输出', status: 'done' },
      { id: 'explicit:1', kind: 'phase', text: '正在拉取并分析日志', status: 'done' },
      { id: 'explicit:2', kind: 'phase', text: '正在执行回归验证', status: 'running' },
    ]);
    expect(composed!.steps).toEqual([
      { id: 'tool-1', kind: 'shell', label: '运行测试脚本', status: 'running' },
      { id: 'explicit:1', kind: 'phase', label: '正在拉取并分析日志', status: 'done' },
      { id: 'explicit:2', kind: 'phase', label: '正在执行回归验证', status: 'running' },
    ]);
  });

  it('sanitizes raw shell wrappers and internal meta tools while propagating startedAt, finishedAt, currentAction, children, and resultSummary', () => {
    const runningMap = new Map<string, SubProgressEntry>([
      [
        'sub-shell',
        {
          sourceLabel: 'Dev Bot',
          milestoneLabel: '落地进度协议 v2 并完成验证',
          startedAt: 1700000001000,
          steps: [
            { id: 'queued', kind: 'task', label: '排队中', status: 'done' },
            { id: 'm1', kind: 'tool', label: 'default_api:update_steps', status: 'done' },
            { id: 'b1', kind: 'read', label: 'read_file', status: 'done' },
            { id: 's1', kind: 'shell', label: '/bin/zsh -lc "pnpm --filter @bubx/cli test"', status: 'done' },
            { id: 's2', kind: 'shell', label: '/bin/zsh -lc "custom-verify-bin --strict"', status: 'running' },
          ],
          narrative: [
            { id: 'n1', kind: 'thought', text: '开始修改进度协议类型', status: 'done' },
          ],
          activeLabel: '/bin/zsh -lc "custom-verify-bin --strict"',
        },
      ],
    ]);

    const runningSnap = composeDelegatedProgressSnapshot(undefined, runningMap, 1700000005000);
    expect(runningSnap).toBeDefined();
    const runningItem = runningSnap!.narrative?.[0];
    expect(runningItem).toMatchObject({
      id: 'sub:sub-shell',
      kind: 'phase',
      actor: 'Dev Bot',
      text: '落地进度协议 v2 并完成验证',
      status: 'running',
      startedAt: 1700000001000,
      currentAction: 'custom-verify-bin --strict',
    });
    expect(runningItem?.finishedAt).toBeUndefined();
    expect(runningItem?.currentAction).not.toContain('/bin/zsh');
    expect(runningItem?.children).toEqual([
      { id: 'nar:n1', kind: 'thought', label: '开始修改进度协议类型', status: 'done' },
      {
        id: 'step:s1',
        kind: 'shell',
        label: '运行测试 (@bubx/cli)',
        detail: '/bin/zsh -lc "pnpm --filter @bubx/cli test"',
        status: 'done',
      },
      {
        id: 'step:s2',
        kind: 'shell',
        label: 'custom-verify-bin --strict',
        detail: '/bin/zsh -lc "custom-verify-bin --strict"',
        status: 'running',
      },
    ]);
    // Step detail must not expose raw /bin/zsh -lc wrapper
    expect(runningSnap!.steps[0]?.detail).toBe('custom-verify-bin --strict');

    // When settled, currentAction is cleared, running children settle, and finishedAt + resultSummary are preserved
    const doneMap = new Map<string, SubProgressEntry>([
      [
        'sub-shell',
        {
          ...runningMap.get('sub-shell')!,
          outcome: 'done',
          finishedAt: 1700000012000,
          resultSummary: '已完成底层协议升级并通过全部 42 个单测。',
        },
      ],
    ]);
    const doneSnap = composeDelegatedProgressSnapshot(undefined, doneMap, 1700000012000);
    const doneItem = doneSnap!.narrative?.[0];
    expect(doneItem).toMatchObject({
      id: 'sub:sub-shell',
      status: 'done',
      startedAt: 1700000001000,
      finishedAt: 1700000012000,
      resultSummary: '已完成底层协议升级并通过全部 42 个单测。',
    });
    expect(doneItem?.currentAction).toBeUndefined();
    expect(doneItem?.children?.[2]?.status).toBe('done');
    expect(doneSnap!.steps[0]?.detail).toBe('已完成底层协议升级并通过全部 42 个单测。');
  });
});
