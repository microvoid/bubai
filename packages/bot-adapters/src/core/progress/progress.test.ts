import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  extractThoughtFullText,
  extractThoughtHeadline,
  finalizeProgressSnapshot,
  hasMeaningfulStepInfo,
  isBareToolName,
  isInternalMetaTool,
  isShellWrapperCommand,
  mergeProgressSnapshots,
  normalizeProgressSnapshot,
  progressSnapshotEquals,
  summarizeShellCommand,
  unwrapShellCommand,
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

  it('normalizes v2 narrative fields, preserves normal long strings without premature truncation, enforces anti-bloat caps, caps children at 8, finalizes children/timestamps/currentAction, and compares deeply', () => {
    const longText220 = 'Initial evaluation suggested standard auxiliary chat posts succeeded, but further inspection of the turn send ledger and CLI stdin option parsing revealed an unhandled dash argument that dropped the full payload before transmission';
    const longStepLabel180 = 'git log -n 10 --oneline --stat -- packages/bot-adapters/src/runtimes/cli/adapters/antigravity-acp.ts packages/bot-adapters/src/core/progress/narrative.ts apps/web/src/features/messages/AgentProgressCard.tsx';
    const extremeFullText = '完整分析内容：'.concat('详细说明背景、根因与验证步骤。'.repeat(320));
    const extremeCurrentAction = '正在执行极其冗长的操作描述：'.concat('步骤详情'.repeat(300));
    const extremeResultSummary = '已完成任务回执摘要：'.concat('关键改动和回归验证结果。'.repeat(360));

    const normalized = normalizeProgressSnapshot({
      activeLabel: longStepLabel180,
      toolCount: 1,
      steps: [
        { id: 's-long', kind: 'shell', label: longStepLabel180, detail: longStepLabel180 + ' --no-merges', status: 'done' },
      ],
      narrative: [
        {
          id: 'sub:dev-1',
          kind: 'phase',
          actor: 'Dev Bot',
          text: longText220,
          fullText: extremeFullText,
          status: 'running',
          startedAt: 1700000000000,
          finishedAt: -5, // invalid -> dropped
          currentAction: extremeCurrentAction,
          resultSummary: extremeResultSummary,
          children: Array.from({ length: 10 }, (_, i) => ({
            id: `c-${i + 1}`,
            kind: i % 2 === 0 ? 'shell' : 'invalid_kind',
            label: `子步骤 ${i + 1}`,
            detail: i === 9 ? 'pnpm test' : undefined,
            status: i === 9 ? 'running' : 'done',
          })),
        },
        {
          id: 'same-fulltext',
          kind: 'thought',
          text: '完全相同的文本',
          fullText: '完全相同的文本',
          status: 'done',
          startedAt: 0, // non-positive -> dropped
        },
      ],
      updatedAt: 5000,
    });

    assert.ok(normalized);
    assert.equal(normalized.activeLabel, longStepLabel180);
    assert.equal(normalized.steps[0]?.label, longStepLabel180);
    assert.equal(normalized.steps[0]?.detail, longStepLabel180 + ' --no-merges');
    const subItem = normalized.narrative?.[0];
    assert.ok(subItem);
    assert.equal(subItem.text, longText220);
    assert.equal(subItem.text.endsWith('…'), false);
    assert.ok(subItem.fullText && subItem.fullText.length === 4000 && subItem.fullText.endsWith('…'));
    assert.equal(subItem.startedAt, 1700000000000);
    assert.equal(subItem.finishedAt, undefined);
    assert.ok(subItem.currentAction && subItem.currentAction.length === 1000 && subItem.currentAction.endsWith('…'));
    assert.ok(subItem.resultSummary && subItem.resultSummary.length === 4000 && subItem.resultSummary.endsWith('…'));
    assert.equal(subItem.children?.length, 8);
    assert.equal(subItem.children?.[0]?.id, 'c-3');
    assert.equal(subItem.children?.[7]?.id, 'c-10');
    assert.equal(subItem.children?.[7]?.kind, 'tool');
    assert.equal(subItem.children?.[7]?.detail, 'pnpm test');
    assert.equal(subItem.children?.[7]?.status, 'running');

    // fullText identical to text is omitted; non-positive startedAt is omitted
    const sameItem = normalized.narrative?.[1];
    assert.deepEqual(sameItem, {
      id: 'same-fulltext',
      kind: 'thought',
      text: '完全相同的文本',
      status: 'done',
    });

    // progressSnapshotEquals detects diffs in all v2 fields
    const clone = structuredClone(normalized);
    assert.equal(progressSnapshotEquals(normalized, clone), true);

    const diffAction = structuredClone(normalized);
    diffAction.narrative![0]!.currentAction = '切换为运行构建';
    assert.equal(progressSnapshotEquals(normalized, diffAction), false);

    const diffFullText = structuredClone(normalized);
    diffFullText.narrative![0]!.fullText = '修改后的全文';
    assert.equal(progressSnapshotEquals(normalized, diffFullText), false);

    const diffChildStatus = structuredClone(normalized);
    diffChildStatus.narrative![0]!.children![7]!.status = 'done';
    assert.equal(progressSnapshotEquals(normalized, diffChildStatus), false);

    const diffResultSummary = structuredClone(normalized);
    diffResultSummary.narrative![0]!.resultSummary = '新的回执';
    assert.equal(progressSnapshotEquals(normalized, diffResultSummary), false);

    const diffStartedAt = structuredClone(normalized);
    diffStartedAt.narrative![0]!.startedAt = 1700000001000;
    assert.equal(progressSnapshotEquals(normalized, diffStartedAt), false);

    // finalizeProgressSnapshot settles running children, clears currentAction, and fills finishedAt
    const settled = finalizeProgressSnapshot(normalized, 'completed');
    assert.ok(settled);
    const settledSub = settled.narrative?.[0];
    assert.ok(settledSub);
    assert.equal(settledSub.status, 'done');
    assert.equal(settledSub.currentAction, undefined);
    assert.equal('currentAction' in settledSub, false);
    assert.equal(typeof settledSub.finishedAt, 'number');
    assert.ok((settledSub.finishedAt ?? 0) >= 1700000000000);
    assert.equal(settledSub.children?.[7]?.status, 'done');
    // Item without startedAt does NOT get finishedAt fabricated
    assert.equal(settled.narrative?.[1]?.finishedAt, undefined);

    // Existing finishedAt is preserved on finalize
    const withExistingFinish = normalizeProgressSnapshot({
      toolCount: 0,
      steps: [],
      narrative: [
        {
          id: 'sub:pre-finished',
          kind: 'phase',
          actor: 'QA',
          text: '验收测试',
          status: 'done',
          startedAt: 1000,
          finishedAt: 2500,
        },
      ],
    })!;
    const finalizedPre = finalizeProgressSnapshot(withExistingFinish, 'failed');
    assert.equal(finalizedPre?.narrative?.[0]?.finishedAt, 2500);

    // finalizeProgressSnapshot never moves updatedAt backwards even if a legacy snapshot had a future-skewed timestamp
    const futureSkewedTs = Date.now() + 60_000;
    const futureSnapshot = normalizeProgressSnapshot({
      toolCount: 1,
      steps: [{ id: 's-future', kind: 'read', label: '读取配置', status: 'running' }],
      updatedAt: futureSkewedTs,
    })!;
    const finalizedFuture = finalizeProgressSnapshot(futureSnapshot, 'completed');
    assert.ok((finalizedFuture?.updatedAt ?? 0) >= futureSkewedTs);
  });
});

describe('progress tool classification helpers', () => {
  it('detects internal meta tools and bare tool names accurately', () => {
    assert.equal(isInternalMetaTool('update_steps'), true);
    assert.equal(isInternalMetaTool('default_api:update_steps'), true);
    assert.equal(isInternalMetaTool('DEFAULT_API:Manage_Task'), true);
    assert.equal(isInternalMetaTool('manage_subagents'), true);
    assert.equal(isInternalMetaTool('todo_write'), true);
    assert.equal(isInternalMetaTool('TodoWrite'), true);
    assert.equal(isInternalMetaTool('read_file'), false);
    assert.equal(isInternalMetaTool('run_command'), false);
    assert.equal(isInternalMetaTool(''), false);
    assert.equal(isInternalMetaTool(undefined), false);

    assert.equal(isBareToolName('run_command'), true);
    assert.equal(isBareToolName('default_api:read_file'), true);
    assert.equal(isBareToolName('Tool'), true);
    assert.equal(isBareToolName('ToolCall'), true);
    assert.equal(isBareToolName('McpToolCall'), true);
    assert.equal(isBareToolName('WebSearch'), true);
    assert.equal(isBareToolName('custom_snake_tool'), true);
    assert.equal(isBareToolName('package.json'), false);
    assert.equal(isBareToolName('pnpm test'), false);
    assert.equal(isBareToolName('/src/index.ts'), false);
    assert.equal(isBareToolName('运行测试'), false);
  });

  it('evaluates hasMeaningfulStepInfo per v2 contract', () => {
    assert.equal(hasMeaningfulStepInfo({ id: 'queued', kind: 'task', label: '排队中', status: 'running' }), false);
    assert.equal(hasMeaningfulStepInfo({ id: '1', kind: 'tool', label: 'update_steps', status: 'failed' }), true);
    assert.equal(hasMeaningfulStepInfo({ id: '2', kind: 'tool', label: 'update_steps', status: 'done' }), false);
    assert.equal(hasMeaningfulStepInfo({ id: '3', kind: 'tool', label: 'default_api:manage_task', detail: 'manage_task', status: 'done' }), false);
    assert.equal(hasMeaningfulStepInfo({ id: '4', kind: 'read', label: 'read_file', status: 'done' }), false);
    assert.equal(hasMeaningfulStepInfo({ id: '5', kind: 'tool', label: 'Tool', status: 'done' }), false);
    assert.equal(hasMeaningfulStepInfo({ id: '6', kind: 'read', label: 'read_file', detail: '/repo/package.json', status: 'done' }), true);
    assert.equal(hasMeaningfulStepInfo({ id: '7', kind: 'read', label: '读取进度模块契约', detail: 'view_file', status: 'running' }), true);
    assert.equal(hasMeaningfulStepInfo({ id: '8', kind: 'shell', label: '运行测试', detail: 'bun test', status: 'done' }), true);
  });
});

describe('extractThoughtFullText & shell wrapper helpers', () => {
  it('extracts full text only when prose adds content beyond headline and strips code blocks', () => {
    const short = '正在读取 package.json。';
    const shortHeadline = extractThoughtHeadline(short);
    assert.equal(shortHeadline, '正在读取 package.json');
    assert.equal(extractThoughtFullText(short, shortHeadline), undefined);

    const multi = '**排查构建问题**\n```ts\nconst debug = true;\n```\n先核对 `tsconfig.json` 配置，随后执行全量类型检查。';
    const multiHeadline = extractThoughtHeadline(multi);
    assert.equal(multiHeadline, '排查构建问题');
    const multiFull = extractThoughtFullText(multi, multiHeadline);
    assert.ok(multiFull);
    assert.equal(multiFull?.includes('const debug'), false);
    assert.ok(multiFull?.includes('先核对 tsconfig.json 配置'));
  });

  it('detects and unwraps /bin/zsh -lc and bash -lc shell wrappers', () => {
    assert.equal(isShellWrapperCommand('/bin/zsh -lc "pnpm --filter @bubx/cli test"'), true);
    assert.equal(unwrapShellCommand('/bin/zsh -lc "cd /repo && pnpm --filter @bubx/cli test"'), 'pnpm --filter @bubx/cli test');
    assert.equal(summarizeShellCommand('/bin/zsh -lc "pnpm --filter @bubx/cli test"'), '运行测试 (@bubx/cli)');
    assert.equal(isShellWrapperCommand('git status --short'), false);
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

  it('does not prematurely truncate thought headlines or fullText beyond 96/600 chars so the UI clamps by viewport width', () => {
    const longSentence =
      'Initial evaluation suggested standard auxiliary chat posts succeeded, but further inspection of the turn send ledger revealed that CLI stdin parsing dropped the body';
    assert.ok(longSentence.length > 96);
    assert.equal(extractThoughtHeadline(`${longSentence}. Next check execute.ts.`), longSentence);

    const longBold =
      'Auditing responsive CSS clamping and overflow expansion across desktop wide panes, split thread drawers, and compact mobile viewports';
    assert.ok(longBold.length > 96);
    assert.equal(extractThoughtHeadline(`**${longBold}**\nDetails follow.`), longBold);

    const longFullBody = `${longSentence}. ${'Additional verified evidence from the live daemon turn ledger. '.repeat(14)}`;
    assert.ok(longFullBody.length > 700);
    const extractedFull = extractThoughtFullText(longFullBody, longSentence);
    assert.ok(extractedFull && extractedFull.length > 700 && !extractedFull.endsWith('…'));
  });
});

describe('summarizeShellCommand', () => {
  it('maps high-frequency shell commands to concise human-readable actions without 64-char truncation', () => {
    const longDelegateTitle =
      '在隔离 worktree 去掉适配器硬截断并补齐 UI 溢出展开与多视口真 Chrome E2E 回归测试验收';
    assert.equal(
      summarizeShellCommand(
        `bash -lc 'cd /repo && bub agent delegate --agent "bubai-team-dev" --title "${longDelegateTitle}" --prompt "..."'`,
      ),
      `委派 bubai-team-dev：${longDelegateTitle}`,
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
