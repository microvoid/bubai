import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { describe, it } from 'bun:test';
import type { WorkspaceQuotaSnapshot } from '@bubai/chat-client';
import {
  QuotaErrorBanner,
  extractQuotaErrorFromUnknown,
  parseQuotaErrorResponse,
} from '../../apps/web/src/features/auth/QuotaErrorBanner';
import {
  WorkspaceQuotaPanelView,
  formatQuotaTokens,
  shouldShowOfficialLlmQuota,
} from '../../apps/web/src/features/auth/WorkspaceQuotaPanel';
import {
  DesktopOnboardingWelcomeActions,
  DesktopOnboardingWelcomeSurface,
  findOfficialDefaultAgent,
  resolveDesktopOnboardingWelcomeCopy,
} from '../../apps/web/src/features/desktop/DesktopOnboardingWizard';
import {
  LocalAgentsPanel,
  getLocalAgentProviderLabel,
  getRemoveAgentConfirmDescription,
} from '../../apps/web/src/features/desktop/LocalAgentsPanel';
import type { LocalAgentConfig } from '../../apps/web/src/shared/desktop-bridge';
import {
  I18nProvider,
  getLocalePreference,
  i18n,
  setLocalePreference,
} from '../../apps/web/src/shared/i18n';

const webRequire = createRequire(new URL('../../apps/web/package.json', import.meta.url));
const React = webRequire('react') as typeof import('../../apps/web/node_modules/@types/react');
const { renderToStaticMarkup } = webRequire(
  'react-dom/server',
) as typeof import('../../apps/web/node_modules/@types/react-dom/server');

function makeQuotaSnapshot(
  overrides: Partial<WorkspaceQuotaSnapshot> = {},
): WorkspaceQuotaSnapshot {
  return {
    organizationId: 'org-1',
    mode: 'enforce',
    plan: 'free',
    configuredPlan: 'free',
    status: 'active',
    expiresAt: null,
    overrides: null,
    officialLlmEnabled: true,
    limits: {
      maxMembers: 10,
      maxSchedules: 3,
      minScheduleIntervalSec: 3600,
      maxStorageBytes: 512 * 1024 * 1024,
      maxUploadBytes: 10 * 1024 * 1024,
      maxFreeWorkspacesPerOwner: 1,
      maxLlmTokensPerHour: 100_000,
      maxLlmTokensPerMonth: 2_000_000,
      maxLlmOutputTokens: 4096,
      maxLlmConcurrentStreams: 2,
    },
    usage: {
      members: 2,
      pendingInvitations: 0,
      schedules: 1,
      storageBytes: 64 * 1024 * 1024,
      llmHourly: {
        usedTokens: 12_400,
        reservedTokens: 0,
        limitTokens: 100_000,
        resetAt: '2026-12-21T16:00:00.000Z',
        requestCount: 4,
      },
      llmMonthly: {
        usedTokens: 450_000,
        reservedTokens: 0,
        limitTokens: 2_000_000,
        resetAt: '2027-01-01T00:00:00.000Z',
        requestCount: 42,
      },
    },
    ...overrides,
  };
}

describe('WorkspaceQuotaPanelView & QuotaErrorBanner', () => {
  it('formats token counts cleanly for compact tabular display', () => {
    assert.equal(formatQuotaTokens(0), '0');
    assert.equal(formatQuotaTokens(-50), '0');
    assert.equal(formatQuotaTokens(850), '850');
    assert.equal(formatQuotaTokens(12_400), '12.4K');
    assert.equal(formatQuotaTokens(100_000), '100K');
    assert.equal(formatQuotaTokens(999_990), '1M');
    assert.equal(formatQuotaTokens(2_000_000), '2M');
    assert.equal(formatQuotaTokens(15_500_000), '15.5M');
  });

  it('renders hourly and monthly official AI token progress bars with accessible attributes', async () => {
    const prevPref = getLocalePreference();
    try {
      await setLocalePreference('en');
      const html = renderToStaticMarkup(
        React.createElement(
          I18nProvider,
          null,
          React.createElement(WorkspaceQuotaPanelView, {
            snapshot: makeQuotaSnapshot(),
          }),
        ),
      );

      assert.ok(html.includes('data-quota-row="members"'));
      assert.ok(html.includes('2 / 10'));
      assert.ok(html.includes('data-quota-row="llm_tokens_hourly"'));
      assert.ok(html.includes('Official AI (Hourly)'));
      assert.ok(html.includes('12.4K / 100K tokens'));
      assert.ok(html.includes('Resets '));
      assert.ok(html.includes('role="progressbar"'));
      assert.ok(html.includes('aria-label="Official AI (Hourly)"'));
      assert.ok(html.includes('aria-valuenow="12400"'));
      assert.ok(html.includes('aria-valuemax="100000"'));

      assert.ok(html.includes('data-quota-row="llm_tokens_monthly"'));
      assert.ok(html.includes('Official AI (Monthly)'));
      assert.ok(html.includes('450K / 2M tokens'));
      assert.ok(html.includes('aria-label="Official AI (Monthly)"'));
      assert.ok(html.includes('aria-valuenow="450000"'));
      assert.ok(html.includes('aria-valuemax="2000000"'));

      const hourlyBlock = html.match(
        /data-quota-row="llm_tokens_hourly"[^>]*>/,
      )?.[0];
      assert.ok(hourlyBlock?.includes('data-quota-at-limit="false"'));

      await setLocalePreference('zh-CN');
      const zhHtml = renderToStaticMarkup(
        React.createElement(
          I18nProvider,
          null,
          React.createElement(WorkspaceQuotaPanelView, {
            snapshot: makeQuotaSnapshot(),
          }),
        ),
      );
      assert.ok(zhHtml.includes('官方 AI（每小时）'));
      assert.ok(zhHtml.includes('官方 AI（每月）'));
      assert.ok(zhHtml.includes('重置于 '));
    } finally {
      await setLocalePreference(prevPref);
    }
  });

  it('marks official AI token rows at-limit when used + reserved reaches the cap', async () => {
    const prevPref = getLocalePreference();
    try {
      await setLocalePreference('en');
      const snapshot = makeQuotaSnapshot({
        usage: {
          members: 1,
          pendingInvitations: 0,
          schedules: 0,
          storageBytes: 0,
          llmHourly: {
            usedTokens: 92_000,
            reservedTokens: 8_000,
            limitTokens: 100_000,
            resetAt: '2026-12-21T16:00:00.000Z',
            requestCount: 12,
          },
          llmMonthly: {
            usedTokens: 2_000_000,
            reservedTokens: 0,
            limitTokens: 2_000_000,
            resetAt: '2027-01-01T00:00:00.000Z',
            requestCount: 200,
          },
        },
      });

      const html = renderToStaticMarkup(
        React.createElement(
          I18nProvider,
          null,
          React.createElement(WorkspaceQuotaPanelView, { snapshot }),
        ),
      );

      assert.match(
        html,
        /data-quota-row="llm_tokens_hourly"[^>]*data-quota-at-limit="true"/,
      );
      assert.match(
        html,
        /data-quota-row="llm_tokens_monthly"[^>]*data-quota-at-limit="true"/,
      );
      assert.ok(html.includes('100K / 100K tokens'));
      assert.ok(html.includes('2M / 2M tokens'));

      // Small non-zero usage (6K / 2M = 0.3%) still renders a visible 2% bar fill; 0 usage stays 0%
      const smallUsageHtml = renderToStaticMarkup(
        React.createElement(
          I18nProvider,
          null,
          React.createElement(WorkspaceQuotaPanelView, {
            snapshot: makeQuotaSnapshot({
              usage: {
                members: 1,
                pendingInvitations: 0,
                schedules: 0,
                storageBytes: 0,
                llmHourly: {
                  usedTokens: 0,
                  reservedTokens: 0,
                  limitTokens: 100_000,
                  resetAt: '2026-12-21T16:00:00.000Z',
                  requestCount: 0,
                },
                llmMonthly: {
                  usedTokens: 6_000,
                  reservedTokens: 0,
                  limitTokens: 2_000_000,
                  resetAt: '2027-01-01T00:00:00.000Z',
                  requestCount: 1,
                },
              },
            }),
          }),
        ),
      );
      const zeroHourlyRow = smallUsageHtml.match(
        /data-quota-row="llm_tokens_hourly"[\s\S]*?(?=data-quota-row="llm_tokens_monthly")/,
      )?.[0];
      const smallMonthlyRow = smallUsageHtml.match(
        /data-quota-row="llm_tokens_monthly"[\s\S]*?<\/div><\/div><\/div>/,
      )?.[0];
      assert.ok(zeroHourlyRow?.includes('width:0%'));
      assert.ok(smallMonthlyRow?.includes('width:2%'));
    } finally {
      await setLocalePreference(prevPref);
    }
  });

  it('counterexample: hides official AI token rows in self-hosted mode when officialLlmEnabled is false', async () => {
    const prevPref = getLocalePreference();
    try {
      await setLocalePreference('en');
      const snapshot = makeQuotaSnapshot({
        mode: 'off',
        officialLlmEnabled: false,
      });
      assert.equal(shouldShowOfficialLlmQuota(snapshot), false);

      const html = renderToStaticMarkup(
        React.createElement(
          I18nProvider,
          null,
          React.createElement(WorkspaceQuotaPanelView, { snapshot }),
        ),
      );

      assert.ok(html.includes('data-quota-row="members"'));
      assert.ok(html.includes('data-quota-row="storage_bytes"'));
      assert.equal(html.includes('data-quota-row="llm_tokens_hourly"'), false);
      assert.equal(html.includes('data-quota-row="llm_tokens_monthly"'), false);
      assert.equal(html.includes('Official AI (Hourly)'), false);
    } finally {
      await setLocalePreference(prevPref);
    }
  });

  it('parses 429 official LLM quota errors and never leaks raw JSON inside QuotaErrorBanner', async () => {
    const prevPref = getLocalePreference();
    try {
      await setLocalePreference('en');
      const hourlyRes = new Response(
        JSON.stringify({
          error: {
            code: 'WORKSPACE_QUOTA_EXCEEDED',
            resource: 'llm_tokens_hourly',
            plan: 'free',
            used: 100_000,
            limit: 100_000,
            message: 'Hourly official AI token limit reached.',
          },
        }),
        { status: 429, headers: { 'Content-Type': 'application/json' } },
      );
      const parsedHourly = await parseQuotaErrorResponse(hourlyRes, 'fallback');
      assert.equal(parsedHourly.isQuota, true);
      assert.equal(parsedHourly.resource, 'llm_tokens_hourly');
      assert.equal(parsedHourly.message, 'Hourly official AI token limit reached.');

      const concurrencyErr = extractQuotaErrorFromUnknown({
        error: {
          code: 'LLM_CONCURRENCY_LIMIT',
          message: 'Too many concurrent requests.',
        },
      });
      assert.deepEqual(concurrencyErr, {
        message: 'Too many concurrent requests.',
        resource: 'llm_concurrent_streams',
      });

      const rawJsonBanner = renderToStaticMarkup(
        React.createElement(
          I18nProvider,
          null,
          React.createElement(QuotaErrorBanner, {
            message: '{"error":{"code":"WORKSPACE_QUOTA_EXCEEDED"}}',
            resource: 'llm_tokens_monthly',
          }),
        ),
      );
      assert.ok(rawJsonBanner.includes('data-quota-resource="llm_tokens_monthly"'));
      assert.ok(rawJsonBanner.includes('Monthly official AI token limit reached'));
      assert.equal(rawJsonBanner.includes('WORKSPACE_QUOTA_EXCEEDED'), false);
    } finally {
      await setLocalePreference(prevPref);
    }
  });
});

describe('LocalAgentsPanel official Pi Bot rendering & removal copy', () => {
  const officialBot: LocalAgentConfig = {
    id: 'pi-official-deadbeef',
    name: 'BubAI Assistant',
    cli: 'pi',
    cwd: '/Users/alice',
    kind: 'pi',
    origin: 'official-default',
    provider: 'bubai',
    model: 'bubai-default',
    permission: 'workspace-write',
  };

  const byokPiBot: LocalAgentConfig = {
    id: 'pi-custom-1',
    name: 'Custom Pi',
    cli: 'pi',
    cwd: '/Users/alice/repo',
    kind: 'pi',
    origin: 'user',
    provider: 'anthropic',
    model: 'claude-sonnet',
    permission: 'workspace-write',
  };

  const directBot: LocalAgentConfig = {
    id: 'codex-1',
    name: 'Local Codex',
    cli: 'codex',
    cwd: '/Users/alice/repo',
    permission: 'workspace-write',
  };

  it('renders official DeepSeek Bot with HarnessIcon, restrained provider label, and no badge clutter', async () => {
    const prevPref = getLocalePreference();
    try {
      await setLocalePreference('en');
      const html = renderToStaticMarkup(
        React.createElement(
          I18nProvider,
          null,
          React.createElement(LocalAgentsPanel, {
            initialAgents: [officialBot, byokPiBot, directBot],
          }),
        ),
      );

      assert.ok(html.includes('data-agent-id="pi-official-deadbeef"'));
      assert.ok(html.includes('data-agent-origin="official-default"'));
      assert.ok(html.includes('data-agent-kind="pi"'));
      assert.ok(html.includes('BubAI Assistant'));
      assert.ok(html.includes('BubAI Official · DeepSeek'));
      assert.ok(html.includes('Pi · anthropic'));
      assert.ok(html.includes('>codex<'));
      // PiLogoArtwork inline SVG renders cleanly for cliId="pi"
      assert.ok(html.includes('viewBox="0 0 800 800"'));

      // Restrained: only one provider tag per row (no duplicate [pi][official][deepseek] stack)
      const officialRow = html.match(
        /<li[^>]*data-agent-id="pi-official-deadbeef"[\s\S]*?<\/li>/,
      )?.[0];
      assert.ok(officialRow);
      const providerTags = officialRow.match(/data-agent-provider-tag=""/g) ?? [];
      assert.equal(providerTags.length, 1);

      await setLocalePreference('zh-CN');
      assert.equal(
        getLocalAgentProviderLabel(officialBot, i18n.t.bind(i18n)),
        'BubAI 官方 · DeepSeek',
      );
    } finally {
      await setLocalePreference(prevPref);
    }
  });

  it('uses official opt-out warning and CLI re-enable command when removing official default Bot', async () => {
    const prevPref = getLocalePreference();
    try {
      await setLocalePreference('en');
      const officialConfirmEn = getRemoveAgentConfirmDescription(
        officialBot,
        i18n.t.bind(i18n),
      );
      assert.ok(officialConfirmEn.includes('bub agent add --profile official'));
      assert.ok(officialConfirmEn.toLowerCase().includes('automatic recreation'));

      const directConfirmEn = getRemoveAgentConfirmDescription(
        directBot,
        i18n.t.bind(i18n),
      );
      assert.equal(directConfirmEn.includes('bub agent add --profile official'), false);

      await setLocalePreference('zh-CN');
      const officialConfirmZh = getRemoveAgentConfirmDescription(
        officialBot,
        i18n.t.bind(i18n),
      );
      assert.ok(officialConfirmZh.includes('bub agent add --profile official'));
      assert.ok(officialConfirmZh.includes('不会自动重建'));
    } finally {
      await setLocalePreference(prevPref);
    }
  });
});

describe('DesktopOnboardingWizard official Bot ready branch', () => {
  const officialBot: LocalAgentConfig = {
    id: 'pi-official-deadbeef',
    name: 'BubAI Assistant',
    cli: 'pi',
    cwd: '/Users/alice',
    kind: 'pi',
    origin: 'official-default',
    provider: 'bubai',
  };

  it('detects official default Bot and presents ready state with single primary CTA', async () => {
    const prevPref = getLocalePreference();
    try {
      await setLocalePreference('en');
      assert.equal(findOfficialDefaultAgent([officialBot])?.id, officialBot.id);
      assert.equal(findOfficialDefaultAgent([]), null);

      const copyEn = resolveDesktopOnboardingWelcomeCopy(
        officialBot,
        null,
        i18n.t.bind(i18n),
      );
      assert.equal(copyEn.title, 'Your AI Assistant Is Ready');
      assert.ok(copyEn.description.includes('BubAI Assistant'));

      const surfaceHtml = renderToStaticMarkup(
        React.createElement(
          I18nProvider,
          null,
          React.createElement(DesktopOnboardingWelcomeSurface, {
            officialAgent: officialBot,
          }),
        ),
      );
      assert.ok(surfaceHtml.includes('data-onboarding-official-ready=""'));
      assert.ok(surfaceHtml.includes('BubAI Assistant'));
      assert.ok(surfaceHtml.includes('BubAI Official · DeepSeek'));
      assert.ok(surfaceHtml.includes('Ready'));
      assert.equal(surfaceHtml.includes('No local agents found'), false);

      const actionsHtml = renderToStaticMarkup(
        React.createElement(
          I18nProvider,
          null,
          React.createElement(DesktopOnboardingWelcomeActions, {
            step: 'welcome',
            officialAgent: officialBot,
            error: null,
            onStartChatting: () => {},
            onConnectCli: () => {},
            onSkip: () => {},
          }),
        ),
      );
      assert.ok(actionsHtml.includes('data-onboarding-start-chatting=""'));
      assert.ok(actionsHtml.includes('Start chatting'));
      assert.ok(actionsHtml.includes('data-onboarding-connect-cli=""'));
      assert.ok(actionsHtml.includes('Connect local CLI'));
      // Only ONE primary button (mapped to data-variant="prominent", no competing primary CTA)
      const prominentButtons = actionsHtml.match(/data-variant="prominent"/g) ?? [];
      assert.equal(prominentButtons.length, 1);
      const subtleButtons = actionsHtml.match(/data-variant="subtle"/g) ?? [];
      assert.equal(subtleButtons.length, 1);

      await setLocalePreference('zh-CN');
      const zhCopy = resolveDesktopOnboardingWelcomeCopy(
        officialBot,
        null,
        i18n.t.bind(i18n),
      );
      assert.equal(zhCopy.title, '官方 AI 助手已就绪');
      const zhActionsHtml = renderToStaticMarkup(
        React.createElement(
          I18nProvider,
          null,
          React.createElement(DesktopOnboardingWelcomeActions, {
            step: 'welcome',
            officialAgent: officialBot,
            error: null,
            onStartChatting: () => {},
            onConnectCli: () => {},
            onSkip: () => {},
          }),
        ),
      );
      assert.ok(zhActionsHtml.includes('开始对话'));
      assert.ok(zhActionsHtml.includes('接入本地 CLI'));
    } finally {
      await setLocalePreference(prevPref);
    }
  });

  it('counterexample: falls back to standard welcome flow when official Bot is absent', async () => {
    const prevPref = getLocalePreference();
    try {
      await setLocalePreference('en');
      const copy = resolveDesktopOnboardingWelcomeCopy(null, null, i18n.t.bind(i18n));
      assert.equal(copy.title, 'Set Up Your Local Agent');

      const surfaceHtml = renderToStaticMarkup(
        React.createElement(
          I18nProvider,
          null,
          React.createElement(DesktopOnboardingWelcomeSurface, {
            officialAgent: null,
          }),
        ),
      );
      assert.equal(surfaceHtml.includes('data-onboarding-official-ready'), false);
      assert.ok(surfaceHtml.includes('No local agents found to import'));

      const actionsHtml = renderToStaticMarkup(
        React.createElement(
          I18nProvider,
          null,
          React.createElement(DesktopOnboardingWelcomeActions, {
            step: 'welcome',
            officialAgent: null,
            error: null,
            onStartChatting: () => {},
            onConnectCli: () => {},
            onSkip: () => {},
          }),
        ),
      );
      assert.ok(actionsHtml.includes('data-onboarding-skip=""'));
      assert.ok(actionsHtml.includes('data-onboarding-next="welcome"'));
      assert.equal(actionsHtml.includes('data-onboarding-start-chatting'), false);
    } finally {
      await setLocalePreference(prevPref);
    }
  });
});

describe('Home & Waitlist seat copy upgrade (10 / 50 / 200)', () => {
  it('exposes upgraded seat counts in en and zh-CN common translations', async () => {
    const prevPref = getLocalePreference();
    try {
      await setLocalePreference('en');
      const enDesc = i18n.t('common:home.onboarding.waitlistDesc');
      assert.ok(enDesc.includes('Free (10 seats)'));
      assert.ok(enDesc.includes('Pro (50 seats · 10 GiB)'));
      assert.ok(enDesc.includes('Ultra (200 seats · 100 GiB)'));
      assert.equal(enDesc.includes('15 seats'), false);
      assert.equal(i18n.t('common:home.waitlistDialog.planProDetail'), '50 seats');
      assert.equal(i18n.t('common:home.waitlistDialog.planUltraDetail'), '200 seats');

      await setLocalePreference('zh-CN');
      const zhDesc = i18n.t('common:home.onboarding.waitlistDesc');
      assert.ok(zhDesc.includes('Free（10 席）'));
      assert.ok(zhDesc.includes('Pro（50 席 · 10 GiB）'));
      assert.ok(zhDesc.includes('Ultra（200 席 · 100 GiB）'));
      assert.equal(zhDesc.includes('15 席'), false);
      assert.equal(i18n.t('common:home.waitlistDialog.planProDetail'), '50 席');
      assert.equal(i18n.t('common:home.waitlistDialog.planUltraDetail'), '200 席');
    } finally {
      await setLocalePreference(prevPref);
    }
  });
});
