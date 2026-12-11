import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  extractThoughtHeadline,
  finalizeProgressSnapshot,
  mergeProgressSnapshots,
  normalizeProgressSnapshot,
  progressSnapshotEquals,
  summarizeShellCommand,
} from './index.js';

describe('AgentProgressSnapshot contract', () => {
  it('normalizes external payloads into the fixed server contract', () => {
    const normalized = normalizeProgressSnapshot({
      activeLabel: '  Async tasks running  ',
      toolCount: 2,
      steps: [
        { id: 's1', kind: 'read', label: '读取 SKILL.md', status: 'done' },
        { id: 's2', kind: 'unknown_kind', label: '查看目录', status: 'running' },
        { label: '   ' }, // dropped
      ],
    });

    assert.ok(normalized);
    assert.equal(normalized.activeLabel, 'Async tasks running');
    assert.equal(normalized.toolCount, 2);
    assert.deepEqual(normalized.steps, [
      { id: 's1', kind: 'read', label: '读取 SKILL.md', status: 'done' },
      { id: 's2', kind: 'tool', label: '查看目录', status: 'running' },
    ]);

    const settled = finalizeProgressSnapshot(normalized, 'completed');
    assert.equal(settled?.activeLabel, undefined);
    assert.equal(settled?.steps[1]?.status, 'done');
    assert.equal(progressSnapshotEquals(normalized, settled), false);
  });

  it('normalizes narrative items, supports 0-tool pure-thinking snapshots, and caps narrative at 12 items', () => {
    const pureThinking = normalizeProgressSnapshot({
      toolCount: 0,
      steps: [],
      narrative: [
        { id: 't1', kind: 'thought', text: '  分析进度卡片渲染逻辑  ', status: 'running' },
        { id: 't2', kind: 'invalid_kind', text: '回退为 thought 类型', actor: '  Dev Bot  ', status: 'done' },
        { id: 't3', kind: 'phase', text: '   ', status: 'running' }, // dropped
      ],
    });

    assert.ok(pureThinking);
    assert.equal(pureThinking.toolCount, 0);
    assert.deepEqual(pureThinking.steps, []);
    assert.deepEqual(pureThinking.narrative, [
      { id: 't1', kind: 'thought', text: '分析进度卡片渲染逻辑', status: 'running' },
      { id: 't2', kind: 'thought', text: '回退为 thought 类型', actor: 'Dev Bot', status: 'done' },
    ]);

    const settledDone = finalizeProgressSnapshot(pureThinking, 'completed');
    assert.equal(settledDone?.narrative?.[0]?.status, 'done');
    assert.equal(settledDone?.narrative?.[1]?.status, 'done');

    const settledFail = finalizeProgressSnapshot(pureThinking, 'failed');
    assert.equal(settledFail?.narrative?.[0]?.status, 'failed');
    assert.equal(settledFail?.narrative?.[1]?.status, 'done');

    // Windowing keeps the latest 12 narrative items
    const many = normalizeProgressSnapshot({
      toolCount: 0,
      steps: [],
      narrative: Array.from({ length: 15 }, (_, i) => ({
        id: `n-${i + 1}`,
        kind: 'thought',
        text: `思考步骤 ${i + 1}`,
        status: 'done',
      })),
    });
    assert.equal(many?.narrative?.length, 12);
    assert.equal(many?.narrative?.[0]?.id, 'n-4');
    assert.equal(many?.narrative?.[11]?.id, 'n-15');
  });

  it('compares narrative entries in progressSnapshotEquals while ignoring updatedAt', () => {
    const a = normalizeProgressSnapshot({
      toolCount: 0,
      steps: [],
      narrative: [{ id: 'n1', kind: 'phase', actor: 'QA', text: '执行回归测试', status: 'running' }],
      updatedAt: 1000,
    });
    const b = normalizeProgressSnapshot({
      toolCount: 0,
      steps: [],
      narrative: [{ id: 'n1', kind: 'phase', actor: 'QA', text: '执行回归测试', status: 'running' }],
      updatedAt: 2000,
    });
    const c = normalizeProgressSnapshot({
      toolCount: 0,
      steps: [],
      narrative: [{ id: 'n1', kind: 'phase', actor: 'QA', text: '执行回归测试', status: 'done' }],
      updatedAt: 2000,
    });
    assert.equal(progressSnapshotEquals(a, b), true);
    assert.equal(progressSnapshotEquals(a, c), false);
  });

  it('normalizes cancelled status and finalizes running items to cancelled without overwriting historical done/failed items', () => {
    const normalized = normalizeProgressSnapshot({
      activeLabel: '执行委托任务',
      toolCount: 4,
      steps: [
        { id: 's1', kind: 'read', label: '读取配置', status: 'done' },
        { id: 's2', kind: 'shell', label: '首次测试失败', status: 'failed' },
        { id: 's3', kind: 'task', label: '已中止子任务', status: 'cancelled' },
        { id: 's4', kind: 'shell', label: '运行集成测试', status: 'running' },
      ],
      narrative: [
        { id: 'n1', kind: 'thought', text: '分析需求', status: 'done' },
        { id: 'n2', kind: 'phase', actor: 'Dev Bot', text: '首次尝试报错', status: 'failed' },
        { id: 'n3', kind: 'phase', actor: 'QA Bot', text: '先前已取消', status: 'cancelled' },
        { id: 'n4', kind: 'phase', actor: 'Dev Bot', text: '正在执行回归', status: 'running' },
      ],
      updatedAt: 3000,
    });

    assert.ok(normalized);
    assert.equal(normalized.steps[2]?.status, 'cancelled');
    assert.equal(normalized.narrative?.[2]?.status, 'cancelled');

    const settledCancelled = finalizeProgressSnapshot(normalized, 'cancelled');
    assert.ok(settledCancelled);
    assert.equal(settledCancelled.activeLabel, undefined);
    assert.deepEqual(
      settledCancelled.steps.map((s) => s.status),
      ['done', 'failed', 'cancelled', 'cancelled'],
    );
    assert.deepEqual(
      settledCancelled.narrative?.map((n) => n.status),
      ['done', 'failed', 'cancelled', 'cancelled'],
    );

    const settledFailed = finalizeProgressSnapshot(normalized, 'failed');
    assert.ok(settledFailed);
    assert.deepEqual(
      settledFailed.steps.map((s) => s.status),
      ['done', 'failed', 'cancelled', 'failed'],
    );
    assert.deepEqual(
      settledFailed.narrative?.map((n) => n.status),
      ['done', 'failed', 'cancelled', 'failed'],
    );
    assert.equal(progressSnapshotEquals(settledCancelled, settledFailed), false);
  });

  it('merges explicit progress phases without wiping running tool steps', () => {
    const existing = normalizeProgressSnapshot({
      activeLabel: '运行测试',
      toolCount: 2,
      steps: [
        { id: 'tool-1', kind: 'read', label: '读取 daemon.ts', status: 'done' },
        { id: 'tool-2', kind: 'shell', label: 'pnpm test', status: 'running' },
      ],
      narrative: [
        { id: 'nar-1', kind: 'thought', text: '正在执行测试', status: 'running' },
      ],
      updatedAt: 1000,
    })!;
    const explicit1 = normalizeProgressSnapshot({
      activeLabel: '第一阶段已完成',
      toolCount: 1,
      steps: [{ id: 'explicit:1001', kind: 'phase', label: '第一阶段已完成', status: 'running' }],
      narrative: [{ id: 'explicit:1001', kind: 'phase', text: '第一阶段已完成', status: 'running' }],
      updatedAt: 1001,
    })!;

    const merged1 = mergeProgressSnapshots(existing, explicit1);
    assert.equal(merged1.activeLabel, '第一阶段已完成');
    assert.equal(merged1.toolCount, 3);
    assert.deepEqual(merged1.steps.map((s) => [s.id, s.status]), [
      ['tool-1', 'done'],
      ['tool-2', 'running'],
      ['explicit:1001', 'running'],
    ]);
    assert.deepEqual(merged1.narrative?.map((n) => [n.id, n.status]), [
      ['nar-1', 'running'],
      ['explicit:1001', 'running'],
    ]);

    const explicit2 = normalizeProgressSnapshot({
      activeLabel: '第二阶段进行中',
      toolCount: 1,
      steps: [{ id: 'explicit:1002', kind: 'phase', label: '第二阶段进行中', status: 'running' }],
      narrative: [{ id: 'explicit:1002', kind: 'phase', text: '第二阶段进行中', status: 'running' }],
      updatedAt: 1002,
    })!;
    const merged2 = mergeProgressSnapshots(merged1, explicit2);
    assert.equal(merged2.activeLabel, '第二阶段进行中');
    assert.deepEqual(merged2.steps.map((s) => [s.id, s.status]), [
      ['tool-1', 'done'],
      ['tool-2', 'running'],
      ['explicit:1001', 'done'],
      ['explicit:1002', 'running'],
    ]);
  });
});

describe('extractThoughtHeadline', () => {
  it('prefers the latest markdown bold heading and strips inline formatting', () => {
    const raw = `
**检查 gateway.ts 结构**
先查看 composeProgressSnapshot 的现有逻辑。

**重构里程碑聚合与 [daemon.ts](file:///daemon.ts) 回退分支**
准备修改代码。
`;
    assert.equal(extractThoughtHeadline(raw), '重构里程碑聚合与 daemon.ts 回退分支');
  });

  it('falls back to the first meaningful prose sentence and ignores code fences or JSON blobs', () => {
    assert.equal(
      extractThoughtHeadline('```ts\nconst x = 1;\n```\n正在定位测试失败原因。后续会补充单测。'),
      '正在定位测试失败原因',
    );
    assert.equal(extractThoughtHeadline('{"ok": true, "count": 3}'), undefined);
    assert.equal(extractThoughtHeadline('```ts\nconst unclosed = true;'), undefined);
    assert.equal(extractThoughtHeadline('TypeError: cannot read properties of undefined'), undefined);
    assert.equal(extractThoughtHeadline('---'), undefined);
  });
});

describe('summarizeShellCommand', () => {
  it('maps high-frequency shell commands to concise human-readable actions', () => {
    assert.equal(
      summarizeShellCommand(
        'bash -lc \'cd /repo && bub agent delegate --agent "UI Bot" --title "打磨登录页样式" --prompt "..."\'',
      ),
      '委派 UI Bot：打磨登录页样式',
    );
    assert.equal(summarizeShellCommand('bub agent delegate --list --json'), '列出本地 Agent');
    assert.equal(summarizeShellCommand('pnpm --filter @bubx/cli typecheck'), '类型检查 (@bubx/cli)');
    assert.equal(summarizeShellCommand('pnpm --filter @bubx/bot-adapters build'), '构建项目 (@bubx/bot-adapters)');
    assert.equal(summarizeShellCommand('bun test packages/bot-adapters/src/core/progress/'), '运行测试');
    assert.equal(summarizeShellCommand('git status --short'), '查看 Git 状态');
    assert.equal(summarizeShellCommand('git diff HEAD'), '查看代码变更');
    assert.equal(summarizeShellCommand('rg -n "reportSubProgress" apps/cli/src'), '搜索代码');
    assert.equal(summarizeShellCommand('ls -la apps/cli'), '查看目录');
    assert.equal(summarizeShellCommand('sed -n "1,40p" apps/cli/src/daemon.ts'), '读取 daemon.ts');
    assert.equal(summarizeShellCommand('curl -s https://api.example.com/health'), '请求 api.example.com');
    assert.equal(summarizeShellCommand('pnpm install'), '安装依赖');
    assert.equal(summarizeShellCommand('custom-proprietary-binary --foo bar'), undefined);
  });
});
