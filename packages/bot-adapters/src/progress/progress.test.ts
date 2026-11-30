import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { finalizeProgressSnapshot, normalizeProgressSnapshot, progressSnapshotEquals } from './index.js';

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
});
