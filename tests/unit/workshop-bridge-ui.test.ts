import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'bun:test';
import {
  BRIDGE_SYSTEM_PROMPT_MAX_CHARS,
  buildBindingPolicyPatch,
  countBindingPolicyOverrides,
  createPolicyFormState,
  createResetPolicyFormState,
  filterBridgeBindings,
  INHERIT_SENTINEL,
  isImBridgeWorkspaceTarget,
  isPolicyFormDirty,
  normalizeBridgeChatType,
  normalizeContextHistoryInput,
  resolveBridgeInstallationDefaults,
  resolveBridgeMessageDisplay,
  shouldAutoOpenPolicyPanel,
} from '../../apps/web/src/features/workshop/bridge-workspace-helpers';
import type {
  WorkshopBridgeBinding,
  WorkshopInstallation,
  WorkshopPluginManifest,
} from '../../apps/web/src/features/workshop/types';

const ROOT = resolve(import.meta.dir, '../..');

function makeBinding(
  overrides: Partial<WorkshopBridgeBinding> = {},
): WorkshopBridgeBinding {
  return {
    id: 'binding-1',
    installationId: 'inst-1',
    organizationId: 'org-1',
    platform: 'feishu',
    externalChatId: 'oc_123456',
    externalChatName: 'Product Eng',
    chatType: 'group',
    externalThreadId: null,
    bubChannelId: 'ch-1',
    botId: null,
    effectiveBotId: 'bot-default',
    syncMode: 'isolated_bridge',
    enabled: true,
    policy: {},
    resolvedPolicy: {
      triggerMode: 'mention',
      replyMode: 'interactive_card',
      replyTarget: 'reply_quote',
      threadIsolation: 'auto',
      reactionsEnabled: true,
      contextHistoryLimit: 15,
      systemPromptAppend: '',
    },
    lastActivityAt: '2026-12-14T08:00:00.000Z',
    messageCount: 4,
    lastMessagePreview: 'Ship the Phase 2 PR',
    isIsolated: true,
    createdAt: '2026-12-14T07:00:00.000Z',
    updatedAt: '2026-12-14T08:00:00.000Z',
    ...overrides,
  };
}

describe('Workshop IM Bridge workspace helpers', () => {
  it('resolves installation defaults matching backend policy defaults and clamps limits', () => {
    const empty = resolveBridgeInstallationDefaults({ config: {}, botId: null });
    assert.deepEqual(empty, {
      allowNewChatsByDefault: true,
      groupTrigger: 'mention',
      replyMode: 'interactive_card',
      replyTarget: 'reply_quote',
      threadIsolation: 'auto',
      reactionsEnabled: true,
      contextHistoryLimit: 15,
      defaultBotId: null,
    });

    const custom = resolveBridgeInstallationDefaults({
      botId: null,
      config: {
        allowNewChatsByDefault: false,
        groupTrigger: 'thread_no_mention',
        replyMode: 'plain_text',
        replyTarget: 'thread',
        threadIsolation: 'channel',
        reactionsEnabled: false,
        contextHistoryLimit: 99,
        botId: 'bot-config',
      },
    });
    assert.deepEqual(custom, {
      allowNewChatsByDefault: false,
      groupTrigger: 'thread_no_mention',
      replyMode: 'plain_text',
      replyTarget: 'thread',
      threadIsolation: 'channel',
      reactionsEnabled: false,
      contextHistoryLimit: 30,
      defaultBotId: 'bot-config',
    });
  });

  it('builds inherit and override policy patches accurately with bounds clamping', () => {
    const inheritedPatch = buildBindingPolicyPatch(createResetPolicyFormState());
    assert.deepEqual(inheritedPatch, {
      botId: null,
      policy: {
        triggerMode: 'inherit',
        replyMode: 'inherit',
        replyTarget: 'inherit',
        threadIsolation: 'inherit',
        reactionsEnabled: null,
        contextHistoryLimit: null,
        systemPromptAppend: null,
      },
    });

    const overlongPrompt = `  ${'a'.repeat(BRIDGE_SYSTEM_PROMPT_MAX_CHARS + 50)}  `;
    const overridePatch = buildBindingPolicyPatch({
      botId: 'bot-ops',
      triggerMode: 'all',
      replyMode: 'plain_text',
      replyTarget: 'chat',
      threadIsolation: 'channel',
      reactionsEnabled: 'false',
      contextHistoryLimit: '-4',
      systemPromptAppend: overlongPrompt,
    });
    assert.equal(overridePatch.botId, 'bot-ops');
    assert.equal(overridePatch.policy?.triggerMode, 'all');
    assert.equal(overridePatch.policy?.replyMode, 'plain_text');
    assert.equal(overridePatch.policy?.replyTarget, 'chat');
    assert.equal(overridePatch.policy?.threadIsolation, 'channel');
    assert.equal(overridePatch.policy?.reactionsEnabled, false);
    assert.equal(overridePatch.policy?.contextHistoryLimit, 0);
    assert.equal(
      overridePatch.policy?.systemPromptAppend?.length,
      BRIDGE_SYSTEM_PROMPT_MAX_CHARS,
    );

    assert.equal(normalizeContextHistoryInput(''), null);
    assert.equal(normalizeContextHistoryInput('not-a-number'), null);
    assert.equal(normalizeContextHistoryInput('12.9'), 12);
    assert.equal(normalizeContextHistoryInput('45'), 30);
  });

  it('tracks dirty state and counts overrides including falsy/zero overrides', () => {
    const base = makeBinding({
      botId: 'bot-special',
      policy: {
        reactionsEnabled: false,
        contextHistoryLimit: 0,
        systemPromptAppend: 'Reply in English.',
      },
    });
    assert.equal(countBindingPolicyOverrides(base), 4);

    const form = createPolicyFormState(base);
    assert.equal(form.botId, 'bot-special');
    assert.equal(form.reactionsEnabled, 'false');
    assert.equal(form.contextHistoryLimit, '0');
    assert.equal(isPolicyFormDirty(form, base), false);

    // Whitespace-only padding around unchanged prompt is not a semantic edit
    assert.equal(
      isPolicyFormDirty(
        { ...form, systemPromptAppend: '  Reply in English.  ' },
        base,
      ),
      false,
    );

    // Resetting reactions to inherit marks form dirty
    assert.equal(
      isPolicyFormDirty({ ...form, reactionsEnabled: INHERIT_SENTINEL }, base),
      true,
    );
  });

  it('filters bindings by chat name, external ID, preview, and resolved bot name', () => {
    const bindings = [
      makeBinding({
        id: 'b1',
        externalChatId: 'oc_alpha',
        externalChatName: 'Release War Room',
        effectiveBotId: 'bot-1',
        lastMessagePreview: 'Checking CI status',
      }),
      makeBinding({
        id: 'b2',
        externalChatId: 'oc_beta',
        externalChatName: null,
        effectiveBotId: 'bot-2',
        lastMessagePreview: 'Daily standup summary',
      }),
    ];
    const botNames = new Map([
      ['bot-1', 'Dev Bot'],
      ['bot-2', 'QA Reviewer'],
    ]);

    assert.equal(filterBridgeBindings(bindings, '  ', botNames).length, 2);
    assert.deepEqual(
      filterBridgeBindings(bindings, 'war room', botNames).map((b) => b.id),
      ['b1'],
    );
    assert.deepEqual(
      filterBridgeBindings(bindings, 'oc_beta', botNames).map((b) => b.id),
      ['b2'],
    );
    assert.deepEqual(
      filterBridgeBindings(bindings, 'qa reviewer', botNames).map((b) => b.id),
      ['b2'],
    );
    assert.deepEqual(
      filterBridgeBindings(bindings, 'ci status', botNames).map((b) => b.id),
      ['b1'],
    );
    assert.equal(filterBridgeBindings(bindings, 'nonexistent', botNames).length, 0);
  });

  it('resolves bridged message sender names and strips redundant [Sender] prefixes', () => {
    const botNames = new Map([['bot-dev', 'Dev Bot']]);

    assert.deepEqual(
      resolveBridgeMessageDisplay(
        {
          senderId: 'bot-dev',
          senderRole: 'agent',
          content: 'Build passed.',
        },
        botNames,
        'External user',
      ),
      { senderName: 'Dev Bot', bodyContent: 'Build passed.' },
    );

    assert.deepEqual(
      resolveBridgeMessageDisplay(
        {
          senderId: 'u-owner',
          senderRole: 'human',
          content: '[Alice] Please check the logs',
          adapterMeta: { bridge: { senderName: 'Alice' } },
        },
        botNames,
        'External user',
      ),
      { senderName: 'Alice', bodyContent: 'Please check the logs' },
    );

    assert.deepEqual(
      resolveBridgeMessageDisplay(
        {
          senderId: 'u-owner',
          senderRole: 'human',
          content: '[Bob] Ship it',
        },
        botNames,
        'External user',
      ),
      { senderName: 'Bob', bodyContent: 'Ship it' },
    );

    assert.deepEqual(
      resolveBridgeMessageDisplay(
        {
          senderId: 'u-owner',
          senderRole: 'human',
          content: 'Plain message without prefix',
        },
        botNames,
        'External user',
      ),
      { senderName: 'External user', bodyContent: 'Plain message without prefix' },
    );
  });

  it('switches into ImBridgeWorkspace only for installed IM bridge plugins and auto-opens policy on empty chats', () => {
    const imPlugin = { category: 'im-bridge' } as Pick<
      WorkshopPluginManifest,
      'category'
    >;
    const nonBridgePlugin = { category: 'remote-bot' } as Pick<
      WorkshopPluginManifest,
      'category'
    >;
    const inst = { id: 'inst-1' } as WorkshopInstallation;

    assert.equal(isImBridgeWorkspaceTarget(imPlugin, inst), true);
    // Counterexample: uninstalled IM bridge keeps install wizard drawer
    assert.equal(isImBridgeWorkspaceTarget(imPlugin, null), false);
    // Counterexample: non-IM-bridge installed plugin keeps WorkshopConfigPanel
    assert.equal(isImBridgeWorkspaceTarget(nonBridgePlugin, inst), false);

    assert.equal(shouldAutoOpenPolicyPanel({ messageCount: 0 }), true);
    assert.equal(shouldAutoOpenPolicyPanel({ messageCount: 3 }), false);
    assert.equal(normalizeBridgeChatType('p2p'), 'dm');
    assert.equal(normalizeBridgeChatType('topic'), 'topic_group');
    assert.equal(normalizeBridgeChatType('unknown'), 'group');
  });

  it('satisfies static UI test hooks, semantic token discipline, and a11y contracts', () => {
    const tsx = readFileSync(
      resolve(ROOT, 'apps/web/src/features/workshop/ImBridgeWorkspace.tsx'),
      'utf8',
    );
    const css = readFileSync(
      resolve(ROOT, 'apps/web/src/features/workshop/ImBridgeWorkspace.module.css'),
      'utf8',
    );

    for (const testId of [
      'bridge-workspace-back',
      'bridge-workspace-tabs',
      'bridge-sync-chats-btn',
      'bridge-chat-item',
      'bridge-isolate-btn',
      'bridge-chat-enabled-switch',
      'bridge-chat-policy-toggle',
      'bridge-chat-policy-panel',
      'bridge-policy-save-btn',
      'bridge-chat-messages',
    ]) {
      assert.ok(
        tsx.includes(`data-testid="${testId}"`),
        `ImBridgeWorkspace.tsx must include data-testid="${testId}"`,
      );
    }

    assert.match(css, /var\(--border-focus\)/, 'CSS must define visible --border-focus rings');
    assert.match(
      css,
      /prefers-reduced-motion:\s*reduce/,
      'CSS must honor prefers-reduced-motion: reduce',
    );
    assert.doesNotMatch(
      css,
      /--accent-standard/i,
      'CSS must not reference undefined --accent-standard token',
    );
    assert.doesNotMatch(
      tsx,
      /role="list"/,
      'ImBridgeWorkspace must not place raw buttons directly inside role="list"',
    );
  });
});
