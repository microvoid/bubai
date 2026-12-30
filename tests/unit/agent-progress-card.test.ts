import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { describe, it } from 'node:test';
import {
  AgentProgressCard,
  deriveAgentProgressDisplay,
  isNarrativeItemCurrent,
  resolveTraceStepIndicator,
} from '../../apps/web/src/features/messages/AgentProgressCard';
import type { MessageCard } from '../../apps/web/src/features/messages/types';
import {
  I18nProvider,
  getLocalePreference,
  setLocalePreference,
} from '../../apps/web/src/shared/i18n';

const webRequire = createRequire(new URL('../../apps/web/package.json', import.meta.url));
const React = webRequire('react') as typeof import('../../apps/web/node_modules/@types/react');
const { renderToStaticMarkup } = webRequire(
  'react-dom/server',
) as typeof import('../../apps/web/node_modules/@types/react-dom/server');

describe('deriveAgentProgressDisplay', () => {
  it('shows activeLabel without tool count or expandability when queued with empty steps', () => {
    const card: MessageCard = {
      title: 'Local AGY',
      status: 'running',
      phase: 'thinking',
      progress: {
        activeLabel: '排队中，等待前序任务完成…',
        toolCount: 0,
        steps: [],
      },
    };

    const res = deriveAgentProgressDisplay(card);
    assert.equal(res.primaryText, '排队中，等待前序任务完成…');
    assert.equal(res.tone, 'running');
    assert.equal(res.toolCount, 0);
    assert.equal(res.hasSteps, false);
    assert.equal(res.hasTools, false);
    assert.equal(res.canExpandTrace, false);
    assert.equal(res.canExpandSummary, false);
    assert.deepEqual(res.steps, []);
  });

  it('filters out legacy synthetic queued step so older bridges do not show 1 tool or duplicate task row', () => {
    const card: MessageCard = {
      title: 'Local AGY',
      status: 'running',
      phase: 'thinking',
      progress: {
        activeLabel: '排队中，等待前序任务完成…',
        toolCount: 1,
        steps: [
          {
            id: 'queued',
            kind: 'task',
            label: '排队中，等待前序任务完成…',
            status: 'running',
          },
        ],
      },
    };

    const res = deriveAgentProgressDisplay(card);
    assert.equal(res.primaryText, '排队中，等待前序任务完成…');
    assert.equal(res.toolCount, 0);
    assert.equal(res.hasSteps, false);
    assert.equal(res.hasTools, false);
    assert.equal(res.canExpandTrace, false);
    assert.equal(res.canExpandSummary, false);
    assert.deepEqual(res.steps, []);
  });

  it('hides legacy synthetic queued step on completed 0-tool turns', () => {
    const card: MessageCard = {
      title: 'Local AGY',
      status: 'completed',
      progress: {
        toolCount: 1,
        steps: [
          {
            id: 'queued',
            kind: 'task',
            label: '排队中，等待前序任务完成…',
            status: 'done',
          },
        ],
      },
    };

    const res = deriveAgentProgressDisplay(card);
    assert.equal(res.hasTools, false);
    assert.equal(res.hasSteps, false);
    assert.equal(res.toolCount, 0);
  });

  it('preserves real tool steps and count while running', () => {
    const card: MessageCard = {
      title: 'Local AGY',
      status: 'running',
      progress: {
        activeLabel: '读取 gateway.ts',
        toolCount: 2,
        steps: [
          { id: 'step-1', kind: 'search', label: '搜索代码', status: 'done' },
          { id: 'step-2', kind: 'read', label: '读取 gateway.ts', status: 'running' },
        ],
      },
    };

    const res = deriveAgentProgressDisplay(card);
    assert.equal(res.primaryText, '读取 gateway.ts');
    assert.equal(res.toolCount, 2);
    assert.equal(res.hasSteps, true);
    assert.equal(res.hasTools, true);
    assert.equal(res.canExpandTrace, true);
    assert.equal(res.canExpandSummary, true);
    assert.equal(res.steps.length, 2);
  });

  it('falls back to connecting and thinking labels when running without activeLabel or tools', async () => {
    const prevPref = getLocalePreference();
    try {
      await setLocalePreference('en');
      const connectingEn = deriveAgentProgressDisplay({
        title: 'Local AGY',
        status: 'running',
        phase: 'connecting',
      });
      assert.equal(connectingEn.primaryText, 'Connecting');
      assert.equal(connectingEn.tone, 'connecting');

      const thinkingEn = deriveAgentProgressDisplay({
        title: 'Local AGY',
        status: 'running',
        phase: 'thinking',
      });
      assert.equal(thinkingEn.primaryText, 'Thinking');
      assert.equal(thinkingEn.tone, 'running');

      await setLocalePreference('zh-CN');
      const connectingZh = deriveAgentProgressDisplay({
        title: 'Local AGY',
        status: 'running',
        phase: 'connecting',
      });
      assert.equal(connectingZh.primaryText, '连接中');
      assert.equal(connectingZh.tone, 'connecting');

      const thinkingZh = deriveAgentProgressDisplay({
        title: 'Local AGY',
        status: 'running',
        phase: 'thinking',
      });
      assert.equal(thinkingZh.primaryText, '思考中');
      assert.equal(thinkingZh.tone, 'running');
    } finally {
      await setLocalePreference(prevPref);
    }
  });

  it('preserves cancelled status on steps and narrative without switching card tone to danger', () => {
    const card: MessageCard = {
      title: 'Leader Bot',
      status: 'running',
      progress: {
        toolCount: 2,
        steps: [
          { id: 'step-1', kind: 'task', label: 'Delegate UI check', status: 'cancelled' },
          { id: 'step-2', kind: 'read', label: 'Read styles.css', status: 'done' },
        ],
        narrative: [
          {
            id: 'n-1',
            kind: 'phase',
            text: 'Delegated previous attempt',
            actor: 'ui-bot',
            status: 'cancelled',
          },
        ],
      },
    };

    const res = deriveAgentProgressDisplay(card);
    assert.equal(res.tone, 'running');
    assert.equal(res.canExpandTrace, true);
    assert.equal(res.canExpandSummary, true);
    assert.equal(res.steps[0].status, 'cancelled');
    assert.equal(res.narrative[0].status, 'cancelled');
  });
});

describe('AgentProgressCard cancelled semantics and rendering', () => {
  it('excludes cancelled narrative items from current active highlight even as last running item', () => {
    assert.equal(
      isNarrativeItemCurrent({ status: 'cancelled' }, 1, 2, true, false),
      false,
    );
    assert.equal(
      isNarrativeItemCurrent({ status: 'cancelled' }, 0, 1, true, false),
      false,
    );
    assert.equal(
      isNarrativeItemCurrent({ status: 'running' }, 1, 2, true, true),
      true,
    );
    assert.equal(
      isNarrativeItemCurrent({ status: 'done' }, 1, 2, true, false),
      true,
    );
    assert.equal(
      isNarrativeItemCurrent({ status: 'failed' }, 1, 2, true, false),
      true,
    );
    assert.equal(
      isNarrativeItemCurrent({ status: 'done' }, 0, 2, true, false),
      false,
    );
  });

  it('maps cancelled trace steps to cancelled indicator rather than failed or done', () => {
    assert.equal(resolveTraceStepIndicator('cancelled'), 'cancelled');
    assert.equal(resolveTraceStepIndicator('failed'), 'failed');
    assert.equal(resolveTraceStepIndicator('running'), 'running');
    assert.equal(resolveTraceStepIndicator('done'), 'done');
  });

  it('renders cancelled narrative row without data-current and with localized cancelled annotation', async () => {
    const prevPref = getLocalePreference();
    try {
      await setLocalePreference('en');
      const card: MessageCard = {
        title: 'Team Leader',
        status: 'running',
        progress: {
          toolCount: 1,
          steps: [
            { id: 's-1', kind: 'task', label: 'Old subtask', status: 'cancelled' },
          ],
          narrative: [
            { id: 'n-1', kind: 'thought', text: 'Inspecting layout', status: 'done' },
            {
              id: 'n-2',
              kind: 'phase',
              text: 'Re-assigning worker',
              actor: 'dev-bot',
              status: 'cancelled',
            },
          ],
        },
      };

      const html = renderToStaticMarkup(
        React.createElement(
          I18nProvider,
          null,
          React.createElement(AgentProgressCard, { card }),
        ),
      );

      assert.match(
        html,
        /<li[^>]*data-testid="agent-progress-narrative-item"[^>]*data-status="cancelled"[^>]*>/,
      );
      const cancelledLiMatch = html.match(
        /<li[^>]*data-status="cancelled"[^>]*>[\s\S]*?<\/li>/,
      );
      assert.ok(cancelledLiMatch, 'expected cancelled narrative <li>');
      const cancelledLi = cancelledLiMatch[0];
      assert.equal(
        cancelledLi.includes('data-current'),
        false,
        'cancelled item must never receive data-current',
      );
      assert.match(
        cancelledLi,
        /data-status="cancelled"[^>]*>\s*·\s*Cancelled<\/span>/,
      );
      assert.ok(
        cancelledLi.includes('title="Re-assigning worker · dev-bot · Cancelled"'),
      );
    } finally {
      await setLocalePreference(prevPref);
    }
  });

  it('keeps running item active while sibling cancelled item remains non-current', async () => {
    const prevPref = getLocalePreference();
    try {
      await setLocalePreference('en');
      const card: MessageCard = {
        title: 'Team Leader',
        status: 'running',
        progress: {
          toolCount: 2,
          steps: [],
          narrative: [
            { id: 'n-1', kind: 'phase', text: 'First attempt', actor: 'ui-bot', status: 'cancelled' },
            { id: 'n-2', kind: 'phase', text: 'Second attempt', actor: 'ui-bot', status: 'running' },
          ],
        },
      };

      const html = renderToStaticMarkup(
        React.createElement(
          I18nProvider,
          null,
          React.createElement(AgentProgressCard, { card }),
        ),
      );

      const cancelledLi = html.match(/<li[^>]*data-status="cancelled"[^>]*>[\s\S]*?<\/li>/)?.[0];
      const runningLi = html.match(/<li[^>]*data-status="running"[^>]*>[\s\S]*?<\/li>/)?.[0];
      assert.ok(cancelledLi);
      assert.ok(runningLi);
      assert.equal(cancelledLi.includes('data-current'), false);
      assert.equal(runningLi.includes('data-current=""'), true);
    } finally {
      await setLocalePreference(prevPref);
    }
  });

  it('preserves warning tone and abnormal marker on interrupted cards', async () => {
    const prevPref = getLocalePreference();
    try {
      await setLocalePreference('en');
      const card: MessageCard = {
        title: 'Team Leader',
        status: 'interrupted',
        progress: {
          toolCount: 1,
          steps: [{ id: 's-1', kind: 'task', label: 'Subtask', status: 'cancelled' }],
          narrative: [{ id: 'n-1', kind: 'phase', text: 'Stopped subtask', status: 'cancelled' }],
        },
      };

      const html = renderToStaticMarkup(
        React.createElement(
          I18nProvider,
          null,
          React.createElement(AgentProgressCard, { card }),
        ),
      );

      assert.ok(html.includes('data-tone="warning"'));
      assert.ok(html.includes('data-abnormal=""'));
      assert.ok(html.includes('Interrupted'));
    } finally {
      await setLocalePreference(prevPref);
    }
  });
});

function assertNoNestedButtons(html: string): void {
  const tokenRe = /<\/?button\b[^>]*>/gi;
  let depth = 0;
  for (const match of html.matchAll(tokenRe)) {
    const token = match[0];
    if (token.startsWith('</')) {
      depth -= 1;
      assert.ok(depth >= 0, 'Unbalanced </button> tag');
    } else {
      depth += 1;
      assert.equal(depth, 1, `Detected nested <button> in rendered markup: ${token}`);
    }
  }
  assert.equal(depth, 0, 'Unclosed <button> tag');
}

describe('AgentProgressCard v2 delegations, Strategy A noise gate, and unified expansion', () => {
  it('renders sub-agent delegation with actor first, independent duration, running currentAction, and expandable children/resultSummary', async () => {
    const prevPref = getLocalePreference();
    try {
      await setLocalePreference('zh-CN');
      const card: MessageCard = {
        title: 'Leader',
        status: 'running',
        startedAt: 1_000,
        progress: {
          toolCount: 2,
          steps: [
            { id: 'sub:ops-1', kind: 'task', label: '[bubai-team-运维] Stage B Release', status: 'running' },
            { id: 'm1', kind: 'tool', label: 'update_steps', status: 'done' },
          ],
          narrative: [
            {
              id: 'sub:ops-1',
              kind: 'phase',
              actor: 'bubai-team-运维',
              text: 'Stage B Release: Web & Server deploy-v2026.12.11-3',
              status: 'running',
              startedAt: 10_000,
              currentAction: '正在校验 origin/main 并推送发布 Tag…',
              children: [
                { id: 'c-1', kind: 'shell', label: '查看 Git 状态', detail: 'git status --short', status: 'done' },
                { id: 'c-2', kind: 'shell', label: '推送发布标签', status: 'running' },
              ],
              resultSummary: '已推送 deploy-v2026.12.11-3 并验证健康检查通过',
            },
            {
              id: 'sub:qa-1',
              kind: 'phase',
              actor: 'bubai-team-test',
              text: '等待 Release 后执行验收',
              status: 'done',
              startedAt: 2_000,
              finishedAt: 17_000,
            },
          ],
        },
      };

      const collapsedHtml = renderToStaticMarkup(
        React.createElement(
          I18nProvider,
          null,
          React.createElement(AgentProgressCard, { card }),
        ),
      );

      // Header prioritizes subtasks count and hides bottom noise trace.
      assert.ok(collapsedHtml.includes('2 个子任务'));
      assert.equal(collapsedHtml.includes('data-testid="agent-progress-details-toggle"'), false);
      assert.equal(collapsedHtml.includes('data-testid="agent-progress-trace"'), false);
      assert.equal(collapsedHtml.includes('update_steps'), false);

      // Role badge appears BEFORE task title in DOM order inside delegation content.
      const delegationSlice = collapsedHtml.slice(
        collapsedHtml.indexOf('data-testid="agent-progress-delegation"'),
      );
      const actorIdx = delegationSlice.indexOf('data-testid="agent-progress-delegation-actor"');
      const titleIdx = delegationSlice.indexOf('>Stage B Release: Web &amp; Server deploy-v2026.12.11-3<');
      assert.ok(actorIdx > 0 && titleIdx > actorIdx, 'Actor pill must precede delegation title');

      // Running second-line real-time sub-action and independent settled elapsed time.
      assert.ok(collapsedHtml.includes('data-testid="agent-progress-delegation-action"'));
      assert.ok(collapsedHtml.includes('正在校验 origin/main 并推送发布 Tag…'));
      assert.ok(collapsedHtml.includes('15s'), 'Expected settled child duration 15s (17000 - 2000)');

      // Expandable delegation renders toggle button; non-expandable delegation does not.
      const toggleMatches = collapsedHtml.match(/data-testid="agent-progress-delegation-toggle"/g) ?? [];
      assert.equal(toggleMatches.length, 1);
      assert.equal(collapsedHtml.includes('data-testid="agent-progress-delegation-children"'), false);

      // Expanded delegation renders children sub-steps, expandable child detail, and receipt.
      const expandedHtml = renderToStaticMarkup(
        React.createElement(
          I18nProvider,
          null,
          React.createElement(AgentProgressCard, {
            card,
            defaultExpanded: { delegations: ['sub:ops-1'], steps: ['c-1'] },
          }),
        ),
      );
      assert.ok(expandedHtml.includes('data-expanded="true"'));
      assert.ok(expandedHtml.includes('data-testid="agent-progress-delegation-children"'));
      assert.ok(expandedHtml.includes('data-testid="agent-progress-step-toggle"'));
      assert.ok(expandedHtml.includes('data-testid="agent-progress-step-detail"'));
      assert.ok(expandedHtml.includes('git status --short'));
      assert.ok(expandedHtml.includes('复制详情'));
      assert.ok(expandedHtml.includes('回执'));
      assert.ok(expandedHtml.includes('已推送 deploy-v2026.12.11-3 并验证健康检查通过'));
      assertNoNestedButtons(expandedHtml);
    } finally {
      await setLocalePreference(prevPref);
    }
  });

  it('enforces Strategy A: completely hides bottom details and inflated tool counts when narrative exists with only bare/meta tools', async () => {
    const prevPref = getLocalePreference();
    try {
      await setLocalePreference('zh-CN');
      const card: MessageCard = {
        title: 'Dev Bot',
        status: 'completed',
        startedAt: 1_000,
        finishedAt: 13_000,
        progress: {
          toolCount: 13,
          steps: [
            { id: 'queued', kind: 'task', label: 'queued', status: 'done' },
            { id: '1', kind: 'tool', label: 'update_steps', status: 'done' },
            { id: '2', kind: 'tool', label: 'manage_task', status: 'done' },
            { id: '3', kind: 'shell', label: 'run_command', status: 'done' },
            { id: '4', kind: 'read', label: 'read_file', status: 'done' },
            { id: 'explicit:1', kind: 'phase', label: '阶段收尾', status: 'done' },
          ],
          narrative: [
            { id: 'n1', kind: 'thought', text: '正在检查组件渲染链路', status: 'done' },
            { id: 'explicit:1', kind: 'phase', text: '阶段收尾', status: 'done' },
          ],
        },
      };

      const display = deriveAgentProgressDisplay(card);
      assert.deepEqual(display.steps, []);
      assert.equal(display.toolCount, 0);
      assert.equal(display.hasSteps, false);
      assert.equal(display.canExpandTrace, false);
      assert.equal(display.canExpandSummary, true);

      const html = renderToStaticMarkup(
        React.createElement(
          I18nProvider,
          null,
          React.createElement(AgentProgressCard, {
            card,
            defaultExpanded: { summary: true },
          }),
        ),
      );
      assert.ok(html.includes('思考完成'));
      assert.ok(html.includes('12s'));
      assert.equal(html.includes('13 次工具'), false);
      assert.equal(html.includes('data-testid="agent-progress-details-toggle"'), false);
      assert.equal(html.includes('data-testid="agent-progress-trace"'), false);
      assert.equal(html.includes('run_command'), false);
      assert.equal(html.includes('update_steps'), false);
      assert.equal(html.includes('read_file'), false);
      assertNoNestedButtons(html);
    } finally {
      await setLocalePreference(prevPref);
    }
  });

  it('collapses high-signal execution details by default and expands clean deduplicated steps with selectable detail blocks', async () => {
    const prevPref = getLocalePreference();
    try {
      await setLocalePreference('zh-CN');
      const card: MessageCard = {
        title: 'Dev Bot',
        status: 'completed',
        startedAt: 1_000,
        finishedAt: 9_000,
        progress: {
          toolCount: 4,
          steps: [
            { id: 's1', kind: 'shell', label: '运行测试', detail: 'bun test apps/web/src/', status: 'done' },
            { id: 's2', kind: 'read', label: 'read_file', detail: 'apps/web/src/App.tsx', status: 'done' },
            { id: 's3', kind: 'read', label: '读取 gateway.ts', status: 'done' },
            { id: 's4', kind: 'tool', label: 'update_steps', status: 'done' },
          ],
          narrative: [
            { id: 'n1', kind: 'thought', text: '准备验证改动并运行单测', status: 'done' },
          ],
        },
      };

      const display = deriveAgentProgressDisplay(card);
      assert.equal(display.steps.length, 3);
      assert.equal(display.toolCount, 3);

      // Summary expanded, secondary details still collapsed by default.
      const summaryOnlyHtml = renderToStaticMarkup(
        React.createElement(
          I18nProvider,
          null,
          React.createElement(AgentProgressCard, {
            card,
            defaultExpanded: { summary: true },
          }),
        ),
      );
      assert.ok(summaryOnlyHtml.includes('3 次工具'));
      assert.ok(summaryOnlyHtml.includes('data-testid="agent-progress-details-toggle"'));
      assert.ok(summaryOnlyHtml.includes('执行细节 · 3 步'));
      assert.equal(summaryOnlyHtml.includes('data-testid="agent-progress-trace"'), false);

      // Expand execution details + s1 detail block.
      const expandedDetailsHtml = renderToStaticMarkup(
        React.createElement(
          I18nProvider,
          null,
          React.createElement(AgentProgressCard, {
            card,
            defaultExpanded: { summary: true, details: true, steps: ['s1'] },
          }),
        ),
      );
      assert.ok(expandedDetailsHtml.includes('data-testid="agent-progress-trace"'));
      // No redundant verb prefix before verb-led label and no bare tool name leakage.
      assert.equal(expandedDetailsHtml.includes('运行命令'), false);
      assert.equal(expandedDetailsHtml.includes('read_file'), false);
      assert.equal(expandedDetailsHtml.includes('update_steps'), false);
      assert.ok(expandedDetailsHtml.includes('运行测试'));
      assert.ok(expandedDetailsHtml.includes('读取文件'));
      assert.ok(expandedDetailsHtml.includes('读取 gateway.ts'));

      // Only s1 and s2 have meaningful expandable details; s3 is static without toggle.
      const stepToggles = expandedDetailsHtml.match(/data-testid="agent-progress-step-toggle"/g) ?? [];
      assert.equal(stepToggles.length, 2);
      assert.ok(expandedDetailsHtml.includes('data-testid="agent-progress-step-detail"'));
      assert.ok(expandedDetailsHtml.includes('bun test apps/web/src/'));
      assert.ok(expandedDetailsHtml.includes('复制详情'));
      assertNoNestedButtons(expandedDetailsHtml);
    } finally {
      await setLocalePreference(prevPref);
    }
  });

  it('supports expanding long narrative fullText while keeping short narrative static', async () => {
    const prevPref = getLocalePreference();
    try {
      await setLocalePreference('en');
      const card: MessageCard = {
        title: 'Dev Bot',
        status: 'running',
        progress: {
          toolCount: 0,
          steps: [],
          narrative: [
            { id: 'short', kind: 'thought', text: 'Checking CSS tokens', status: 'done' },
            {
              id: 'long',
              kind: 'thought',
              text: 'Auditing Light/Dark contrast across progress badges',
              fullText: 'Auditing Light/Dark contrast across progress badges and replacing low-opacity text with semantic tokens that exceed 4.5:1.',
              status: 'running',
            },
          ],
        },
      };

      const collapsedHtml = renderToStaticMarkup(
        React.createElement(
          I18nProvider,
          null,
          React.createElement(AgentProgressCard, { card }),
        ),
      );
      const narrativeToggles = collapsedHtml.match(/data-testid="agent-progress-narrative-toggle"/g) ?? [];
      assert.equal(narrativeToggles.length, 1);
      assert.equal(collapsedHtml.includes('replacing low-opacity text'), false);

      const expandedHtml = renderToStaticMarkup(
        React.createElement(
          I18nProvider,
          null,
          React.createElement(AgentProgressCard, {
            card,
            defaultExpanded: { narrative: ['long'] },
          }),
        ),
      );
      assert.ok(expandedHtml.includes('replacing low-opacity text with semantic tokens that exceed 4.5:1.'));
      assertNoNestedButtons(expandedHtml);
    } finally {
      await setLocalePreference(prevPref);
    }
  });

  it('auto-expands execution details on failed cards with failed steps and preserves pure-tool bare summary fallback', async () => {
    const prevPref = getLocalePreference();
    try {
      await setLocalePreference('en');
      const failedCard: MessageCard = {
        title: 'Dev Bot',
        status: 'failed',
        progress: {
          toolCount: 1,
          steps: [
            { id: 's-fail', kind: 'shell', label: 'Run unit tests', detail: 'bun test -> exit code 1', status: 'failed' },
          ],
          narrative: [
            { id: 'n-fail', kind: 'thought', text: 'Running verification suite', status: 'failed' },
          ],
        },
      };

      const failedHtml = renderToStaticMarkup(
        React.createElement(
          I18nProvider,
          null,
          React.createElement(AgentProgressCard, { card: failedCard }),
        ),
      );
      assert.ok(failedHtml.includes('data-tone="danger"'));
      assert.ok(failedHtml.includes('data-testid="agent-progress-trace"'));
      assert.ok(failedHtml.includes('Run unit tests'));

      const pureBareToolCard: MessageCard = {
        title: 'Legacy Bot',
        status: 'completed',
        startedAt: 1_000,
        finishedAt: 5_000,
        progress: {
          toolCount: 6,
          steps: [
            { id: '1', kind: 'read', label: 'read_file', status: 'done' },
            { id: '2', kind: 'read', label: 'read_file', status: 'done' },
            { id: '3', kind: 'read', label: 'read_file', status: 'done' },
            { id: '4', kind: 'shell', label: 'run_command', status: 'done' },
            { id: '5', kind: 'shell', label: 'run_command', status: 'done' },
            { id: '6', kind: 'tool', label: 'update_steps', status: 'done' },
          ],
        },
      };

      const pureToolHtml = renderToStaticMarkup(
        React.createElement(
          I18nProvider,
          null,
          React.createElement(AgentProgressCard, {
            card: pureBareToolCard,
            defaultExpanded: { summary: true },
          }),
        ),
      );
      assert.ok(pureToolHtml.includes('5 tools'));
      assert.ok(pureToolHtml.includes('Inspecting code and files (3)'));
      assert.ok(pureToolHtml.includes('Running terminal commands (2)'));
      assert.equal(pureToolHtml.includes('data-testid="agent-progress-details-toggle"'), false);
      assert.equal(pureToolHtml.includes('data-testid="agent-progress-trace"'), false);
      assert.equal(pureToolHtml.includes('read_file'), false);
      assert.equal(pureToolHtml.includes('run_command'), false);
      assert.equal(pureToolHtml.includes('update_steps'), false);
      assertNoNestedButtons(pureToolHtml);
    } finally {
      await setLocalePreference(prevPref);
    }
  });

  it('derives delegation toggle accessible name from DOM content without aria-label mismatch (WCAG 2.5.3)', async () => {
    const prevPref = getLocalePreference();
    try {
      await setLocalePreference('de');
      const card: MessageCard = {
        title: 'Leader Bot',
        status: 'failed',
        startedAt: 1_000,
        finishedAt: 15_000,
        progress: {
          toolCount: 1,
          steps: [],
          narrative: [
            {
              id: 'sub:fail-a11y',
              kind: 'phase',
              actor: 'Release Operations',
              text: 'Verify signed release artifacts',
              status: 'failed',
              startedAt: 2_000,
              finishedAt: 14_000,
              resultSummary: 'Verification failed before publishing.',
            },
            {
              id: 'sub:cancel-a11y',
              kind: 'phase',
              actor: 'QA Runner',
              text: 'Run smoke checks',
              status: 'cancelled',
              startedAt: 3_000,
              finishedAt: 6_000,
              resultSummary: 'Superseded by retry.',
            },
          ],
        },
      };

      const html = renderToStaticMarkup(
        React.createElement(
          I18nProvider,
          null,
          React.createElement(AgentProgressCard, {
            card,
            defaultExpanded: { summary: true },
          }),
        ),
      );
      const toggleTags = html.match(/<button[^>]*data-testid="agent-progress-delegation-toggle"[^>]*>/g) ?? [];
      assert.equal(toggleTags.length, 2);
      for (const tag of toggleTags) {
        assert.equal(/\baria-label=/.test(tag), false, 'delegation toggle must not override visible text via aria-label');
      }
      assert.ok(html.includes('Release Operations</span> <span'));
      assert.ok(html.includes('QA Runner</span> <span'));
      assertNoNestedButtons(html);
    } finally {
      await setLocalePreference(prevPref);
    }
  });

  it('omits noisy tool counts in collapsed completed header when final content exists, and reveals them when expanded', async () => {
    const prevPref = getLocalePreference();
    try {
      await setLocalePreference('zh-CN');
      const card: MessageCard = {
        title: 'Dev Bot',
        status: 'completed',
        startedAt: 1_000,
        finishedAt: 15_000,
        progress: {
          toolCount: 42,
          steps: [
            { id: 's1', kind: 'shell', label: '运行测试', detail: 'pnpm test', status: 'done' },
            { id: 's2', kind: 'read', label: '读取 gateway.ts', status: 'done' },
          ],
          narrative: [
            { id: 'n1', kind: 'thought', text: '已完成全量回归测试', status: 'done' },
          ],
        },
      };

      const collapsedHtml = renderToStaticMarkup(
        React.createElement(
          I18nProvider,
          null,
          React.createElement(AgentProgressCard, { card, hasContent: true }),
        ),
      );
      assert.ok(collapsedHtml.includes('已完成'));
      assert.ok(collapsedHtml.includes('14s'));
      assert.equal(collapsedHtml.includes('次工具'), false);
      assert.equal(collapsedHtml.includes('42'), false);

      const expandedHtml = renderToStaticMarkup(
        React.createElement(
          I18nProvider,
          null,
          React.createElement(AgentProgressCard, {
            card,
            hasContent: true,
            defaultExpanded: { summary: true },
          }),
        ),
      );
      assert.ok(expandedHtml.includes('2 次工具'));
      assert.ok(expandedHtml.includes('执行细节 · 2 步'));
    } finally {
      await setLocalePreference(prevPref);
    }
  });

  it('marks data-has-actions only when header actions exist and avoids clamping non-expandable static narrative rows', async () => {
    const prevPref = getLocalePreference();
    try {
      await setLocalePreference('zh-CN');
      const staticNarrativeCard: MessageCard = {
        title: 'Leader Bot',
        status: 'running',
        startedAt: 1_000,
        progress: {
          toolCount: 0,
          steps: [],
          narrative: [
            {
              id: 'explicit:1',
              kind: 'phase',
              text: '已基于 origin/main 创建隔离 worktree (feat/workspace-quotas)，正在初始化依赖并准备派单 bubai-team-dev 落地 M1~M3 及全清单 ...',
              status: 'running',
            },
          ],
        },
      };

      const staticHtml = renderToStaticMarkup(
        React.createElement(
          I18nProvider,
          null,
          React.createElement(AgentProgressCard, { card: staticNarrativeCard }),
        ),
      );
      assert.equal(staticHtml.includes('data-has-actions='), false);
      assert.equal(staticHtml.includes('data-testid="agent-progress-narrative-toggle"'), false);

      const timeoutCardWithTerminal: MessageCard = {
        title: 'Leader Bot',
        status: 'timeout',
        startedAt: 1_000,
        finishedAt: 121_000,
        progress: {
          toolCount: 1,
          steps: [{ id: 's1', kind: 'read', label: 'AgentProgressCard.tsx', status: 'failed' }],
          narrative: [{ id: 'n1', kind: 'phase', text: 'Timeout phase', status: 'failed' }],
        },
      };

      const actionHtml = renderToStaticMarkup(
        React.createElement(
          I18nProvider,
          null,
          React.createElement(AgentProgressCard, {
            card: timeoutCardWithTerminal,
            sessionId: 'sess-1',
            onOpenTerminal: () => {},
          }),
        ),
      );
      assert.ok(actionHtml.includes('data-has-actions=""'));
    } finally {
      await setLocalePreference(prevPref);
    }
  });

  it('expands long label-only steps and identical label/detail steps into copyable detail blocks while keeping short steps static', async () => {
    const prevPref = getLocalePreference();
    try {
      await setLocalePreference('en');
      const longAcpCmd =
        'git log -n 10 --oneline -- packages/bot-adapters/src/runtimes/cli/adapters/antigravity-acp.ts packages/bot-adapters/src/core/progress/narrative.ts';
      const longCodexCmd =
        'node -e "const fs = require(\'fs\'); const lines = fs.readFileSync(\'/tmp/turn-send-ledger.jsonl\', \'utf8\').trim().split(\'\\n\'); console.log(lines.length)"';
      const card: MessageCard = {
        title: 'Local AGY',
        status: 'running',
        startedAt: 1_000,
        progress: {
          toolCount: 3,
          steps: [
            { id: 'short-step', kind: 'shell', label: 'git status --short', status: 'done' },
            { id: 'long-acp', kind: 'shell', label: longAcpCmd, status: 'done' },
            { id: 'long-codex', kind: 'shell', label: longCodexCmd, detail: longCodexCmd, status: 'done' },
          ],
          narrative: [
            {
              id: 't-long',
              kind: 'thought',
              text: 'Initial evaluation suggested standard auxiliary chat posts succeeded, but further inspection of the turn send ledger revealed a CLI stdin flag mismatch',
              status: 'running',
            },
          ],
        },
      };

      const collapsedHtml = renderToStaticMarkup(
        React.createElement(
          I18nProvider,
          null,
          React.createElement(AgentProgressCard, {
            card,
            defaultExpanded: { details: true },
          }),
        ),
      );

      // Long narrative >100 chars is expandable; both long steps are expandable, short step stays static.
      assert.equal(
        (collapsedHtml.match(/data-testid="agent-progress-narrative-toggle"/g) ?? []).length,
        1,
      );
      assert.equal(
        (collapsedHtml.match(/data-testid="agent-progress-step-toggle"/g) ?? []).length,
        2,
      );
      // Identical detail === label must NOT duplicate the command inline.
      assert.equal(collapsedHtml.includes('stepInlinePreview'), false);
      assertNoNestedButtons(collapsedHtml);

      const expandedHtml = renderToStaticMarkup(
        React.createElement(
          I18nProvider,
          null,
          React.createElement(AgentProgressCard, {
            card,
            defaultExpanded: { details: true, steps: ['long-acp', 'long-codex'] },
          }),
        ),
      );
      assert.equal(
        (expandedHtml.match(/data-testid="agent-progress-step-detail"/g) ?? []).length,
        2,
      );
      assert.ok(expandedHtml.includes('antigravity-acp.ts'));
      assert.ok(expandedHtml.includes('turn-send-ledger.jsonl'));
      assert.ok(expandedHtml.includes('Copy details'));
      assertNoNestedButtons(expandedHtml);
    } finally {
      await setLocalePreference(prevPref);
    }
  });
});
