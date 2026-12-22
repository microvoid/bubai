import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'bun:test';
import {
  adaptBridgeMessageForRow,
  BRIDGE_SYSTEM_PROMPT_MAX_CHARS,
  buildBindingPolicyPatch,
  buildBridgeBotSelectOptions,
  countAdvancedFormOverrides,
  countAdvancedPolicyOverrides,
  countBindingPolicyOverrides,
  createPolicyFormState,
  createResetPolicyFormState,
  filterBridgeBindings,
  hasRunningTurnInMessages,
  INHERIT_SENTINEL,
  isImBridgeWorkspaceTarget,
  isPolicyFormDirty,
  normalizeBridgeChatType,
  normalizeContextHistoryInput,
  resolveBridgeChatDisplayTitle,
  resolveBridgeInstallationDefaults,
  resolveBridgeMessageDisplay,
  resolveBridgePreviewText,
  resolveCustomChatBotId,
  resolveEffectiveBindingPolicy,
  resolveEffectiveBotDisplay,
  resolveNextBindingId,
  shouldAutoOpenPolicyPanel,
} from '../../apps/web/src/features/workshop/bridge-workspace-helpers';
import type {
  WorkshopBridgeBinding,
  WorkshopInstallation,
  WorkshopPluginManifest,
} from '../../apps/web/src/features/workshop/types';
import {
  areRequiredCredentialsConfigured,
  buildAdvancedLiveSummaryParts,
  buildCredentialsSummaryTokens,
  countCustomizedAdvancedFields,
  isWorkshopConfigDirty,
  isWorkshopFieldVisible,
  partitionEmbeddedConfigFields,
  supportsWorkshopSecretRotation,
} from '../../apps/web/src/features/workshop/workshop-config-helpers';
import { BUILTIN_WORKSHOP_PLUGINS } from '../../packages/bot-adapters/src/workshop/builtin';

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
      replyTarget: 'thread',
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
      replyTarget: 'thread',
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
        replyTarget: 'reply_quote',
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
      replyTarget: 'reply_quote',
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

  it('tracks dirty state, total overrides, and advanced-tier overrides accurately', () => {
    const coreOnly = makeBinding({
      botId: 'bot-special',
      policy: {
        triggerMode: 'all',
        replyMode: 'plain_text',
      },
    });
    assert.equal(countBindingPolicyOverrides(coreOnly), 3);
    // Counterexample: core-routing overrides must NOT auto-expand advanced disclosure
    assert.equal(countAdvancedPolicyOverrides(coreOnly), 0);
    assert.equal(countAdvancedFormOverrides(createPolicyFormState(coreOnly)), 0);

    const base = makeBinding({
      botId: 'bot-special',
      policy: {
        reactionsEnabled: false,
        contextHistoryLimit: 0,
        systemPromptAppend: 'Reply in English.',
      },
    });
    assert.equal(countBindingPolicyOverrides(base), 4);
    assert.equal(countAdvancedPolicyOverrides(base), 3);

    const form = createPolicyFormState(base);
    assert.equal(countAdvancedFormOverrides(form), 3);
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

  it('filters bindings by query and status filter (all / enabled / paused)', () => {
    const bindings = [
      makeBinding({
        id: 'b1',
        externalChatId: 'oc_alpha',
        externalChatName: 'Release War Room',
        effectiveBotId: 'bot-1',
        enabled: true,
        lastMessagePreview: 'Checking CI status',
      }),
      makeBinding({
        id: 'b2',
        externalChatId: 'oc_beta',
        externalChatName: null,
        effectiveBotId: 'bot-2',
        enabled: false,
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

    // Progressive status filter checks
    assert.deepEqual(
      filterBridgeBindings(bindings, '', botNames, 'enabled').map((b) => b.id),
      ['b1'],
    );
    assert.deepEqual(
      filterBridgeBindings(bindings, '', botNames, 'paused').map((b) => b.id),
      ['b2'],
    );
    // Counterexample: paused filter + enabled-only search query returns empty
    assert.deepEqual(
      filterBridgeBindings(bindings, 'war room', botNames, 'paused'),
      [],
    );
  });

  it('resolves next/previous chat selection cleanly for ArrowUp / ArrowDown navigation', () => {
    const items = [{ id: 'c1' }, { id: 'c2' }, { id: 'c3' }];
    assert.equal(resolveNextBindingId([], null, 'next'), null);
    assert.equal(resolveNextBindingId(items, null, 'next'), 'c1');
    assert.equal(resolveNextBindingId(items, null, 'prev'), 'c3');
    assert.equal(resolveNextBindingId(items, 'c1', 'next'), 'c2');
    assert.equal(resolveNextBindingId(items, 'c3', 'next'), 'c3');
    assert.equal(resolveNextBindingId(items, 'c1', 'prev'), 'c1');
    assert.equal(resolveNextBindingId(items, 'c2', 'prev'), 'c1');
  });

  it('resolves effective binding policy from resolvedPolicy with installation default fallback', () => {
    const defaults = resolveBridgeInstallationDefaults({
      botId: 'bot-default',
      config: {
        groupTrigger: 'thread_no_mention',
        replyMode: 'plain_text',
        replyTarget: 'thread',
      },
    });
    const binding = makeBinding({
      effectiveBotId: 'bot-override',
      resolvedPolicy: {
        triggerMode: 'all',
        replyMode: 'interactive_card',
        replyTarget: 'chat',
        threadIsolation: 'channel',
        reactionsEnabled: false,
        contextHistoryLimit: 8,
        systemPromptAppend: 'Keep concise.',
      },
    });
    const effective = resolveEffectiveBindingPolicy(binding, defaults);
    assert.equal(effective.botId, 'bot-override');
    assert.equal(effective.triggerMode, 'all');
    assert.equal(effective.replyMode, 'interactive_card');
    assert.equal(effective.replyTarget, 'chat');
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

  it('switches into ImBridgeWorkspace only for installed IM bridge plugins and keeps policy panel collapsed by default', () => {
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

    // Policy inspector stays collapsed by default on ALL chats (including 0-message chats)
    assert.equal(shouldAutoOpenPolicyPanel({ messageCount: 0 }), false);
    assert.equal(shouldAutoOpenPolicyPanel({ messageCount: 3 }), false);
    assert.equal(shouldAutoOpenPolicyPanel(null), false);

    assert.equal(normalizeBridgeChatType('p2p'), 'dm');
    assert.equal(normalizeBridgeChatType('topic'), 'topic_group');
    assert.equal(normalizeBridgeChatType('unknown'), 'group');
  });

  it('surfaces custom chat bot override in the 2-line list only when diverging from installation default', () => {
    const defaults = { defaultBotId: 'bot-default' };

    assert.equal(resolveCustomChatBotId({ botId: null }, defaults), null);
    assert.equal(resolveCustomChatBotId({ botId: '   ' }, defaults), null);
    // Counterexample: explicit bot matching installation default must stay quiet
    assert.equal(
      resolveCustomChatBotId({ botId: 'bot-default' }, defaults),
      null,
    );
    assert.equal(
      resolveCustomChatBotId({ botId: 'bot-ops' }, defaults),
      'bot-ops',
    );
    assert.equal(
      resolveCustomChatBotId({ botId: 'bot-ops' }, { defaultBotId: null }),
      'bot-ops',
    );
  });

  it('resolves unavailable bot display, reset eligibility, search matching, and policy select fallbacks without exposing raw IDs', () => {
    const defaults = { defaultBotId: 'bot-online' };
    const activeAgents = [
      { id: 'bot-online', name: 'Online Leader', status: 'online' as const },
      { id: 'bot-offline', name: 'Offline Worker', status: 'offline' as const },
    ];
    const participantMap = new Map(activeAgents.map((a) => [a.id, a]));

    // 1. Archived override resolved from server effectiveBotName + effectiveBotStatus (not in activeAgents)
    const archivedBinding = makeBinding({
      botId: 'direct-antigravity-stale-1',
      effectiveBotId: 'direct-antigravity-stale-1',
      effectiveBotName: '[DEV_BOT] Novel Leader',
      effectiveBotStatus: 'archived',
    });
    const archivedDisplay = resolveEffectiveBotDisplay(archivedBinding, defaults, participantMap);
    assert.deepEqual(archivedDisplay, {
      botId: 'direct-antigravity-stale-1',
      name: '[DEV_BOT] Novel Leader',
      status: 'archived',
      unavailableStatus: 'archived',
      hasCustomOverride: true,
      canResetToDefault: true,
    });

    // Search matches server-resolved effectiveBotName even when agent is archived and absent from agentNameById
    assert.deepEqual(
      filterBridgeBindings([archivedBinding], 'novel leader', new Map()).map((b) => b.id),
      [archivedBinding.id],
    );

    // 2. Fallback status inference from activeAgents when effectiveBotStatus is absent
    const offlineInherited = makeBinding({
      botId: null,
      effectiveBotId: 'bot-offline',
      effectiveBotName: null,
      effectiveBotStatus: undefined,
    });
    const offlineDisplay = resolveEffectiveBotDisplay(
      offlineInherited,
      { defaultBotId: 'bot-offline' },
      participantMap,
    );
    assert.deepEqual(offlineDisplay, {
      botId: 'bot-offline',
      name: 'Offline Worker',
      status: 'offline',
      unavailableStatus: 'offline',
      hasCustomOverride: false,
      canResetToDefault: false,
    });

    // 3. Counterexample: online bot produces unavailableStatus === null (no banner or anomaly indicator)
    const onlineBinding = makeBinding({
      botId: null,
      effectiveBotId: 'bot-online',
      effectiveBotName: 'Online Leader',
      effectiveBotStatus: 'online',
    });
    assert.equal(
      resolveEffectiveBotDisplay(onlineBinding, defaults, participantMap).unavailableStatus,
      null,
    );

    // 4. Policy dropdown options: offline active bot tagged; archived/missing override uses effectiveBotName instead of raw ID
    const statusText = { offline: '离线', archived: '已归档', missing: '已移除' };
    const options = buildBridgeBotSelectOptions({
      agents: activeAgents,
      defaults,
      bindings: [archivedBinding, onlineBinding],
      selectedBinding: archivedBinding,
      currentFormBotId: 'direct-antigravity-stale-1',
      labels: {
        inheritOption: (v) => `继承默认（${v}）`,
        botUnset: '未指定',
        optionWithStatus: (name, status) => `${name}（${statusText[status]}）`,
      },
    });
    assert.deepEqual(options, [
      { value: INHERIT_SENTINEL, label: '继承默认（Online Leader）' },
      { value: 'bot-online', label: 'Online Leader' },
      { value: 'bot-offline', label: 'Offline Worker（离线）' },
      { value: 'direct-antigravity-stale-1', label: '[DEV_BOT] Novel Leader（已归档）' },
    ]);
  });

  it('satisfies static UI test hooks, Impeccable layout/token discipline, and a11y contracts', () => {
    const tsx = readFileSync(
      resolve(ROOT, 'apps/web/src/features/workshop/ImBridgeWorkspace.tsx'),
      'utf8',
    );
    const css = readFileSync(
      resolve(ROOT, 'apps/web/src/features/workshop/ImBridgeWorkspace.module.css'),
      'utf8',
    );
    const workshopCss = readFileSync(
      resolve(ROOT, 'apps/web/src/features/workshop/WorkshopPage.module.css'),
      'utf8',
    );
    const configPanel = readFileSync(
      resolve(ROOT, 'apps/web/src/features/workshop/WorkshopConfigPanel.tsx'),
      'utf8',
    );
    const remoteAdapter = readFileSync(
      resolve(
        ROOT,
        'apps/web/src/features/workshop/adapters/remote-bot.adapter.tsx',
      ),
      'utf8',
    );

    // 1. ImBridgeWorkspace test hooks (existing + new Channel-aligned hooks)
    for (const testId of [
      'bridge-workspace-back',
      'bridge-workspace-tabs',
      'bridge-sync-chats-btn',
      'bridge-chat-item',
      'bridge-chat-working',
      'bridge-chat-bot-status',
      'bridge-bot-unavailable-banner',
      'bridge-bot-reset-default-btn',
      'bridge-bot-switch-btn',
      'bridge-isolate-btn',
      'bridge-chat-enabled-switch',
      'bridge-chat-policy-toggle',
      'bridge-chat-policy-panel',
      'bridge-thread-panel',
      'bridge-thread-close-btn',
      'bridge-load-older-btn',
      'bridge-policy-summary',
      'bridge-policy-advanced',
      'bridge-policy-save-btn',
      'bridge-chat-messages',
    ]) {
      assert.ok(
        tsx.includes(`data-testid="${testId}"`),
        `ImBridgeWorkspace.tsx must include data-testid="${testId}"`,
      );
    }

    // 2. Channel-aligned BuzzMessageRow reuse, JumpToLatestButton, LoadingRegion, layered Escape, ArrowUp/ArrowDown
    const messageRowTsx = readFileSync(
      resolve(ROOT, 'apps/web/src/features/messages/BuzzMessageRow.tsx'),
      'utf8',
    );
    assert.match(tsx, /<BuzzMessageRow[\s\S]*alignViewer=\{false\}/);
    assert.match(tsx, /<JumpToLatestButton/);
    assert.match(tsx, /resolveBridgeChatDisplayTitle\(/);
    assert.match(tsx, /resolveBridgePreviewText\(/);
    assert.match(messageRowTsx, /<ForwardedMessagesBlock/);
    assert.match(tsx, /<LoadingRegion/);
    assert.match(tsx, /event\.key !== 'Escape'/);
    assert.match(tsx, /event\.preventDefault\(\)/);
    assert.match(tsx, /event\.key === 'ArrowDown'/);
    assert.match(tsx, /event\.key === 'ArrowUp'/);
    assert.doesNotMatch(
      tsx,
      /role="list"/,
      'ImBridgeWorkspace must not place raw buttons directly inside role="list"',
    );

    // 3. Two-layer neutral surfaces, zero opacity dimming, weight 400/500 only, zero hardcoded colors
    assert.match(css, /background:\s*var\(--surface-base\)/);
    assert.match(css, /background:\s*var\(--surface-panel\)/);
    assert.match(css, /background:\s*var\(--surface-navigation-selected\)/);
    assert.match(css, /--timeline-measure/);
    assert.match(css, /@media\s*\(max-width:\s*1199px\)/);
    assert.match(css, /@media\s*\(max-width:\s*768px\)/);
    assert.match(css, /var\(--border-focus\)/, 'CSS must define visible --border-focus rings');
    assert.match(
      css,
      /prefers-reduced-motion:\s*reduce/,
      'CSS must honor prefers-reduced-motion: reduce',
    );
    assert.doesNotMatch(
      css,
      /opacity:\s*0\.68/,
      'Paused chat rows must not use opacity: 0.68 dimming',
    );
    assert.doesNotMatch(
      css,
      /font-weight:\s*600/,
      'ImBridgeWorkspace CSS must use weights 400/500 only',
    );
    assert.doesNotMatch(
      workshopCss,
      /font-weight:\s*600/,
      'WorkshopPage CSS must use weights 400/500 only',
    );
    assert.doesNotMatch(
      css,
      /#[0-9a-fA-F]{3,8}|rgba?\(/,
      'ImBridgeWorkspace CSS must not hardcode raw hex or rgb colors',
    );
    assert.doesNotMatch(
      css,
      /--accent-standard/i,
      'CSS must not reference undefined --accent-standard token',
    );

    // 4. Workshop drawer width (prevents Diagn... 3. truncation) & hairline delivery list
    assert.match(workshopCss, /\.drawer\s*\{[\s\S]*width:\s*468px;[\s\S]*min-width:\s*420px;/);
    assert.match(workshopCss, /\.drawerTabs\s*\{[\s\S]*white-space:\s*nowrap;/);
    assert.match(configPanel, /fitContent[\s\S]*Installation inspector|Installation inspector[\s\S]*fitContent/);
    assert.match(configPanel, /data-testid="workshop-config-basic"/);
    assert.match(configPanel, /data-testid="workshop-config-defaults"/);
    assert.match(configPanel, /data-testid="workshop-config-advanced"/);
    assert.match(configPanel, /data-testid="workshop-config-danger"/);
    assert.match(configPanel, /data-testid="workshop-config-save-bar"/);
    assert.doesNotMatch(
      configPanel,
      /Leave blank to keep existing secret|Saved:\s*\{maskedSecret/,
      'WorkshopConfigPanel must localize secret status and placeholders instead of hardcoding English',
    );
    assert.doesNotMatch(
      workshopCss,
      /#[0-9a-fA-F]{3,8}|rgba?\(/,
      'WorkshopPage CSS must use semantic design tokens instead of raw hex or rgb colors',
    );

    // 5. Feishu WS diagnostics card preserves all required test IDs and collapses setup guide
    for (const testId of [
      'workshop-feishu-ws-card',
      'workshop-feishu-ws-state',
      'workshop-feishu-guide-context',
      'workshop-feishu-test-btn',
    ]) {
      assert.ok(
        remoteAdapter.includes(`data-testid="${testId}"`),
        `remote-bot.adapter.tsx must preserve data-testid="${testId}"`,
      );
    }
    assert.match(
      remoteAdapter,
      /<details className=\{styles\.feishuWsGuide\}>/,
      'Feishu console setup guide must be collapsed inside <details>',
    );

    // 6. Five-cut Impeccable Distill regression guards
    const enAgents = JSON.parse(
      readFileSync(resolve(ROOT, 'packages/i18n/locales/en/agents.json'), 'utf8'),
    );
    const zhAgents = JSON.parse(
      readFileSync(resolve(ROOT, 'packages/i18n/locales/zh-CN/agents.json'), 'utf8'),
    );

    // Cut 1: 1-line detail header, no separate .policySummaryBar or redundant chrome
    assert.doesNotMatch(tsx, /policySummaryBar|policySummaryAction|summaryEdit|summaryHide|summaryDefault/);
    assert.doesNotMatch(css, /\.policySummaryBar\b|\.policySummaryAction\b/);
    assert.doesNotMatch(tsx, /isolatedStatus|linkedStatus|ShieldIcon|LinkIcon|detailTypeText|enabledText|refreshMessages/);
    assert.match(css, /\.detailHeader\s*\{[\s\S]*min-height:\s*52px;[\s\S]*flex-wrap:\s*nowrap;/);
    assert.match(css, /\.detailPolicySummary\s*\{[\s\S]*text-overflow:\s*ellipsis;[\s\S]*white-space:\s*nowrap;/);
    assert.match(tsx, /!selectedBinding\.isIsolated[\s\S]*data-testid="bridge-isolate-btn"/);
    assert.match(
      tsx,
      /data-testid="bridge-chat-enabled-switch"[\s\S]*aria-label=\{[\s\S]*title=\{/,
    );

    // Cut 2: 2-line chat list with exception-only metadata
    assert.doesNotMatch(tsx, /chatRowMeta|chatTypeLabel/);
    assert.doesNotMatch(css, /\.chatRowMeta\b/);
    assert.match(tsx, /resolveCustomChatBotId\(binding,\s*defaults\)/);
    assert.match(tsx, /'data-testid':\s*'bridge-policy-bot-select'/);
    assert.match(tsx, /selectedBinding\.enabled\s*&&\s*selectedBotDisplay\?\.unavailableStatus/);
    assert.match(tsx, /data-bot-status=\{unavailableBotStatus\}/);
    assert.match(tsx, /data-bot-status=\{selectedBotDisplay\.unavailableStatus\}/);
    assert.match(tsx, /styles\.chatRowEmpty/);

    // Cut 3: Top bar identity cleanup (no inline PlusIcon; onInstallAnother prop preserved)
    assert.doesNotMatch(tsx, /\bPlusIcon\b|workshop\.bridge\.newInstance/);
    assert.match(tsx, /onInstallAnother:\s*\(\)\s*=>\s*void/);
    assert.equal(enAgents.workshop.bridge.backToWorkshop, 'Workshop');
    assert.equal(zhAgents.workshop.bridge.backToWorkshop, '工坊');

    // Cut 4: Policy sidebar cleanup (no policyHint/coreSection, chatId under heading, conditional footer)
    assert.doesNotMatch(tsx, /policyHint|summaryHint|coreSection|policySectionTitle/);
    assert.doesNotMatch(css, /\.policyHint\b|\.policySectionTitle\b/);
    const policyHeaderIdx = tsx.indexOf('className={styles.policyHeader}');
    const chatIdBtnIdx = tsx.indexOf('className={styles.chatIdButton}');
    assert.ok(policyHeaderIdx !== -1 && chatIdBtnIdx > policyHeaderIdx, 'chatIdButton must live inside policyHeader');
    assert.match(tsx, /showPolicySave\s*=\s*policyDirty\s*\|\|\s*savingPolicy/);
    assert.match(tsx, /showPolicyFooter\s*=\s*[\s\S]*showPolicySave\s*\|\|\s*showPolicyReset\s*\|\|\s*Boolean\(policyFeedback\)/);
    assert.match(tsx, /\{showPolicyFooter\s*&&\s*\([\s\S]*className=\{styles\.policyFooter\}/);
    assert.equal(enAgents.workshop.bridge.policyToggle, 'Policy');
    assert.equal(zhAgents.workshop.bridge.policyToggle, '策略');
    assert.equal(enAgents.workshop.bridge.policy.advancedSection, 'More settings');
    assert.equal(zhAgents.workshop.bridge.policy.advancedSection, '更多设置');
    assert.equal(enAgents.workshop.bridge.policy.resetAll, 'Reset to defaults');
    assert.equal(zhAgents.workshop.bridge.policy.resetAll, '恢复默认');

    // Cut 5: Channel-aligned borderless feed & docked thread panel (no DIY per-message divider)
    assert.match(css, /\.bridgeFeedList\s*\{[^}]*--timeline-measure/);
    assert.match(css, /\.bridgeThreadPanel\s*\{/);
    const skeletonRowBlock = css.match(/\.skeletonMessageRow\s*\{[^}]*\}/)?.[0] ?? '';
    assert.ok(skeletonRowBlock.length > 0 && !skeletonRowBlock.includes('border-bottom'), '.skeletonMessageRow must not draw a border-bottom divider');
  });

  it('serializes unified bridge chat titles/previews, isolates external senders for grouping, and detects running turns', () => {
    const dmForwarded = makeBinding({
      externalChatId: 'oc_569b91dccd3a4b4bfa0601234',
      externalChatName: null,
      chatType: 'dm',
      participantNames: [],
      lastMessagePreview: '<forwarded_context> <forwarded_messa',
      fallbackTopic:
        '<forwarded_context><forwarded_messages><msg from="A">日志</msg></forwarded_messages></forwarded_context>\n<user_request>排查空画布技能推荐</user_request>',
    });
    assert.equal(resolveBridgeChatDisplayTitle(dmForwarded), '私聊 · 排查空画布技能推荐');
    assert.equal(resolveBridgePreviewText(dmForwarded), '[转发消息]');

    // Search matches serialized display title and participantNames
    const dmNamedPeer = makeBinding({
      id: 'b-peer',
      externalChatId: 'oc_dm_peer_999',
      externalChatName: null,
      chatType: 'dm',
      participantNames: ['许星'],
      lastMessagePreview: '**结论**：命中 `CONVERSATION_SKILL_RECOMMENDATIONS.scriptStart`',
    });
    assert.equal(resolveBridgeChatDisplayTitle(dmNamedPeer), '私聊 · 许星');
    assert.equal(
      resolveBridgePreviewText(dmNamedPeer),
      '结论：命中 CONVERSATION_SKILL_RECOMMENDATIONS.scriptStart',
    );
    assert.deepEqual(
      filterBridgeBindings([dmForwarded, dmNamedPeer], '许星').map((b) => b.id),
      ['b-peer'],
    );
    assert.deepEqual(
      filterBridgeBindings([dmForwarded, dmNamedPeer], '空画布').map((b) => b.id),
      [dmForwarded.id],
    );

    // Distinct synthetic senderIds prevent continuesMessageGroup from merging two external humans
    const msg1 = adaptBridgeMessageForRow(
      {
        id: 'm1',
        channelId: 'ch-1',
        senderId: 'u-owner',
        senderRole: 'human',
        content: '[刘汪洋] [视频]',
        createdAt: 1000,
        adapterMeta: { bridge: { senderExternalId: 'ou_liu', senderName: '刘汪洋' } },
      },
      new Map(),
      new Map(),
      '外部成员',
    );
    const msg2 = adaptBridgeMessageForRow(
      {
        id: 'm2',
        channelId: 'ch-1',
        senderId: 'u-owner',
        senderRole: 'human',
        content: '[许星] 看看这个',
        createdAt: 1010,
        adapterMeta: { bridge: { senderExternalId: 'ou_xu', senderName: '许星' } },
      },
      new Map(),
      new Map(),
      '外部成员',
    );
    assert.notEqual(msg1.msg.senderId, msg2.msg.senderId);
    assert.equal(msg1.sender?.name, '刘汪洋');
    assert.equal(msg2.sender?.name, '许星');
    assert.equal(msg2.msg.content, '看看这个');

    // Running turn detection covers top-level cards, replyPreviews, and waiting_approval
    assert.equal(hasRunningTurnInMessages([{ card: { title: 'Bot', status: 'completed' } }]), false);
    assert.equal(hasRunningTurnInMessages([{ card: { title: 'Bot', status: 'running' } }]), true);
    assert.equal(
      hasRunningTurnInMessages([
        {
          replyPreviews: [
            {
              id: 'r1',
              channelId: 'ch-1',
              senderId: 'bot-1',
              senderRole: 'agent',
              content: '',
              createdAt: 2000,
              card: { title: 'Bot', status: 'running' },
            },
          ],
        },
      ]),
      true,
    );
  });

  it('partitions Feishu config into basic/credentials/policy/advanced tiers, enforces conditional visibility, builds live summaries, and tracks dirty state', () => {
    const feishu = BUILTIN_WORKSHOP_PLUGINS.find((p) => p.id === 'bub.feishu-bridge');
    assert.ok(feishu, 'bub.feishu-bridge manifest must exist');

    const schemaMap = feishu.configSchema.properties ?? {};
    const entries = Object.entries(schemaMap);
    const { basicFields, credentialFields, policyFields, advancedFields } =
      partitionEmbeddedConfigFields(entries);

    // Basic tier keeps identity & agent routing 1-click editable (excluding displayName bound to Name row)
    assert.deepEqual(
      basicFields.map(([k]) => k),
      ['botId'],
    );
    // Credentials tier isolates connection mode, domain, App ID/Secret, and conditional Webhook secrets
    assert.deepEqual(
      credentialFields.map(([k]) => k),
      ['connectionMode', 'domain', 'appId', 'appSecret', 'verificationToken', 'encryptKey'],
    );
    // Policy tier stays strictly focused on the 4 everyday group policy knobs
    assert.deepEqual(
      policyFields.map(([k]) => k),
      ['allowNewChatsByDefault', 'groupTrigger', 'replyMode', 'replyTarget'],
    );
    // Power-user settings collapse into advanced tier
    assert.deepEqual(
      advancedFields.map(([k]) => k),
      [
        'contextHistoryLimit',
        'reactionsEnabled',
        'workingReactionEmoji',
        'doneReactionEmoji',
        'targetChannelId',
        'ownerOpenId',
        'threadIsolation',
      ],
    );

    // Configured credentials collapse by default; missing appSecret forces auto-expand
    const requiredSet = new Set(feishu.configSchema.required ?? []);
    assert.equal(
      areRequiredCredentialsConfigured({
        credentialFields,
        requiredKeys: requiredSet,
        config: { appId: 'cli_test_demo_app' },
        installation: {
          secrets: [{ key: 'appSecret', maskedValue: '****demo', keyVersion: 1, rotatedAt: null, updatedAt: '' }],
        } as WorkshopInstallation,
        secretFieldNames: feishu.secretFields,
      }),
      true,
    );
    assert.equal(
      areRequiredCredentialsConfigured({
        credentialFields,
        requiredKeys: requiredSet,
        config: { appId: 'cli_test_demo_app' },
        installation: { secrets: [] } as unknown as WorkshopInstallation,
        secretFieldNames: feishu.secretFields,
      }),
      false,
    );

    const credTokens = buildCredentialsSummaryTokens({
      config: { appId: 'cli_test_demo_app', connectionMode: 'long_connection', domain: 'feishu' },
      installation: {
        secrets: [{ key: 'appSecret', maskedValue: '****demo', keyVersion: 1, rotatedAt: null, updatedAt: '' }],
      } as WorkshopInstallation,
      schemaProps: schemaMap,
      labels: { longConnection: '长连接', webhook: 'Webhook', notConfigured: '尚未配置' },
    });
    assert.deepEqual(credTokens, [
      { text: 'cli_test_demo_app', mono: true },
      { text: '****demo', mono: true },
      { text: '长连接' },
      { text: '飞书（中国大陆）' },
    ]);

    const liveAdvancedParts = buildAdvancedLiveSummaryParts({
      config: { contextHistoryLimit: 15, reactionsEnabled: true, ownerOpenId: 'ou_test_owner', targetChannelId: '' },
      schemaProps: schemaMap,
      labels: {
        historyCount: (n) => `上下文补拉 ${n} 条`,
        historyOff: '不补拉上下文',
        reactionsOn: '表态反馈 开',
        reactionsOff: '表态反馈 关',
        channelLinked: '已绑定频道',
        ownerSet: 'Owner 已设',
      },
    });
    assert.deepEqual(liveAdvancedParts, ['上下文补拉 15 条', '表态反馈 开', 'Owner 已设']);

    // Counterexample 1: Long-connection mode hides verificationToken & encryptKey; webhook reveals them
    const longConnCfg: Record<string, unknown> = {
      connectionMode: 'long_connection',
      reactionsEnabled: true,
      targetChannelId: '',
    };
    assert.equal(isWorkshopFieldVisible(schemaMap.verificationToken!, longConnCfg, schemaMap), false);
    assert.equal(isWorkshopFieldVisible(schemaMap.encryptKey!, longConnCfg, schemaMap), false);
    assert.equal(isWorkshopFieldVisible(schemaMap.threadIsolation!, longConnCfg, schemaMap), false);
    assert.equal(isWorkshopFieldVisible(schemaMap.workingReactionEmoji!, longConnCfg, schemaMap), true);
    assert.equal(isWorkshopFieldVisible(schemaMap.doneReactionEmoji!, longConnCfg, schemaMap), true);

    const webhookCfg: Record<string, unknown> = {
      connectionMode: 'webhook',
      reactionsEnabled: false,
      targetChannelId: 'ch_ops',
    };
    assert.equal(isWorkshopFieldVisible(schemaMap.verificationToken!, webhookCfg, schemaMap), true);
    assert.equal(isWorkshopFieldVisible(schemaMap.encryptKey!, webhookCfg, schemaMap), true);
    assert.equal(isWorkshopFieldVisible(schemaMap.threadIsolation!, webhookCfg, schemaMap), true);
    assert.equal(isWorkshopFieldVisible(schemaMap.workingReactionEmoji!, webhookCfg, schemaMap), false);
    assert.equal(isWorkshopFieldVisible(schemaMap.doneReactionEmoji!, webhookCfg, schemaMap), false);

    // Customized advanced count only reflects visible fields diverging from defaults
    assert.equal(
      countCustomizedAdvancedFields(
        advancedFields,
        {
          contextHistoryLimit: 15,
          ownerOpenId: 'ou_test_owner',
          targetChannelId: '',
          threadIsolation: 'channel', // hidden because targetChannelId is empty
          reactionsEnabled: true,
          workingReactionEmoji: 'OnIt',
          doneReactionEmoji: 'DONE',
        },
        {},
        null,
        schemaMap,
        feishu.secretFields,
      ),
      1,
    );

    // Counterexample 2: Dirty tracking ignores whitespace padding and hidden secret drafts
    const initial = {
      name: '短的 Bot',
      config: {
        connectionMode: 'long_connection',
        domain: 'feishu',
        appId: 'cli_123',
        groupTrigger: 'mention',
        contextHistoryLimit: 15,
      },
      endpointUrl: '',
    };
    const visibleLongConnKeys = new Set(
      entries
        .filter(([k, prop]) => k !== 'displayName' && isWorkshopFieldVisible(prop, initial.config, schemaMap))
        .map(([k]) => k),
    );
    assert.equal(
      isWorkshopConfigDirty({
        initial,
        name: '  短的 Bot  ',
        config: { ...initial.config, appId: ' cli_123 ' },
        secrets: { encryptKey: 'hidden_secret_ignored_in_ws_mode' },
        endpointUrl: '',
        schemaProps: entries,
        visibleKeys: visibleLongConnKeys,
        secretFieldNames: feishu.secretFields,
      }),
      false,
    );
    assert.equal(
      isWorkshopConfigDirty({
        initial,
        name: '短的 Bot',
        config: { ...initial.config, groupTrigger: 'all' },
        secrets: {},
        endpointUrl: '',
        schemaProps: entries,
        visibleKeys: visibleLongConnKeys,
        secretFieldNames: feishu.secretFields,
      }),
      true,
    );

    // Counterexample 3: Feishu hides webhook signing-secret rotation while CF Worker keeps it
    assert.equal(supportsWorkshopSecretRotation(feishu, true), false);
    const cfWorker = BUILTIN_WORKSHOP_PLUGINS.find((p) => p.id === 'bub.remote-cf-worker');
    assert.ok(cfWorker);
    assert.equal(supportsWorkshopSecretRotation(cfWorker, true), true);
    assert.equal(supportsWorkshopSecretRotation(cfWorker, false), false);

    // Domain enum has localized labels instead of raw 'feishu'/'lark'
    assert.equal(schemaMap.domain?.['x-enum-labels']?.feishu, '飞书（中国大陆）');
    assert.equal(schemaMap.domain?.['x-enum-labels']?.lark, 'Lark（国际版）');
  });
});
