import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { deriveAgentProgressDisplay } from '../../apps/web/src/features/messages/AgentProgressCard';
import type { MessageCard } from '../../apps/web/src/features/messages/types';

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
    assert.equal(res.canExpand, false);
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
    assert.equal(res.canExpand, false);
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
    assert.equal(res.canExpand, true);
    assert.equal(res.steps.length, 2);
  });

  it('falls back to connecting and thinking labels when running without activeLabel or tools', () => {
    const connecting = deriveAgentProgressDisplay({
      title: 'Local AGY',
      status: 'running',
      phase: 'connecting',
    });
    assert.equal(connecting.primaryText, '连接中');
    assert.equal(connecting.tone, 'connecting');

    const thinking = deriveAgentProgressDisplay({
      title: 'Local AGY',
      status: 'running',
      phase: 'thinking',
    });
    assert.equal(thinking.primaryText, '思考中');
    assert.equal(thinking.tone, 'running');
  });
});
