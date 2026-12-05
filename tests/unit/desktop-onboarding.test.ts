import assert from 'node:assert/strict';
import { describe, it } from 'bun:test';
import {
  defaultBotNameForCli,
  defaultRuntimeDraft,
  getCliRuntimeCapabilities,
  onboardingStorageKey,
  summarizeRuntimeDraft,
} from '../../apps/web/src/features/desktop/cli-runtime-options';

describe('desktop onboarding runtime options', () => {
  it('exposes exact model, reasoning effort, and service tier support per CLI', () => {
    const codexApp = getCliRuntimeCapabilities('codex-app');
    assert.equal(codexApp.supportsModel, true);
    assert.ok(codexApp.efforts.includes('ultra'));
    assert.deepEqual(codexApp.serviceTiers, ['default', 'priority', 'ultrafast']);

    const codex = getCliRuntimeCapabilities('codex');
    assert.equal(codex.supportsModel, true);
    assert.ok(codex.efforts.includes('ultra'));
    assert.deepEqual(codex.serviceTiers, ['default', 'priority', 'ultrafast']);

    const claude = getCliRuntimeCapabilities('claude');
    assert.equal(claude.supportsModel, true);
    assert.ok(claude.efforts.includes('max'));
    assert.deepEqual(claude.serviceTiers, []);

    const agy = getCliRuntimeCapabilities('antigravity');
    assert.equal(agy.supportsModel, true);
    assert.deepEqual(agy.efforts, ['low', 'medium', 'high', 'xhigh', 'max']);
    assert.deepEqual(agy.serviceTiers, []);

    const cursor = getCliRuntimeCapabilities('cursor');
    assert.equal(cursor.supportsModel, false);
    assert.deepEqual(cursor.efforts, []);
    assert.deepEqual(cursor.serviceTiers, []);
  });

  it('summarizes runtime drafts clearly for collapsed adapter cards', () => {
    const defaults = defaultRuntimeDraft();
    assert.equal(summarizeRuntimeDraft('codex', defaults), '跟随 CLI 默认 · workspace-write');
    assert.equal(
      summarizeRuntimeDraft('codex', {
        permission: 'read-only',
        model: 'gpt-5',
        reasoningEffort: 'high',
        serviceTier: 'priority',
      }),
      'gpt-5 · 推理: high · 档位: priority · read-only',
    );
    assert.equal(
      summarizeRuntimeDraft('antigravity', defaults),
      '跟随 CLI 默认 · workspace-write',
    );
    assert.equal(
      summarizeRuntimeDraft('cursor', defaults),
      '使用 CURSOR 默认模型 · workspace-write',
    );
  });

  it('produces stable onboarding storage keys and default bot names', () => {
    assert.equal(
      onboardingStorageKey('https://bubai.app/', 'u-1'),
      'bubai:desktop_onboarding_done:https://bubai.app:u-1',
    );
    assert.equal(defaultBotNameForCli('antigravity', 'Antigravity'), 'Local AGY');
    assert.equal(defaultBotNameForCli('codex', 'Codex CLI'), 'Local Codex');
  });
});
