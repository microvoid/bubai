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
