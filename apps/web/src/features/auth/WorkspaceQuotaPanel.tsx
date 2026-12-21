import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  formatWorkspaceQuotaBytes,
  type WorkspaceLlmWindowUsage,
  type WorkspacePlanTier,
  type WorkspaceQuotaSnapshot,
} from '@bubai/chat-client';
import { Badge } from '../../design-system/ui/Badge';
import { Button } from '../../design-system/ui/Button';
import { MagicCard } from '../../design-system/magic';
import { useLocale } from '../../shared/i18n';
import { WaitlistDialog } from '../home/WaitlistDialog';
import { useBubaiAuth } from './AuthContext';
import { AUTH_SERVER_HTTP, apiFetch } from './auth-client';
import styles from './IdentitySetup.module.css';

function formatIntervalLabel(sec: number): string {
  if (sec % 3600 === 0 && sec >= 3600) return `${sec / 3600}h`;
  if (sec % 60 === 0 && sec >= 60) return `${sec / 60}m`;
  return `${sec}s`;
}

export function formatQuotaTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0';
  if (tokens >= 1_000_000) {
    const rounded = Math.round((tokens / 1_000_000) * 10) / 10;
    return `${Number.isInteger(rounded) ? rounded : rounded.toFixed(1)}M`;
  }
  if (tokens >= 1_000) {
    const rounded = Math.round((tokens / 1_000) * 10) / 10;
    if (rounded >= 1000) {
      return `${(rounded / 1000).toFixed(0)}M`;
    }
    return `${Number.isInteger(rounded) ? rounded : rounded.toFixed(1)}K`;
  }
  return `${Math.round(tokens)}`;
}

export function formatQuotaResetLabel(
  resetAt: string | undefined,
  kind: 'hourly' | 'monthly',
  locale: string,
): string | null {
  if (!resetAt) return null;
  const parsed = new Date(resetAt);
  if (Number.isNaN(parsed.getTime())) return null;
  try {
    const formatter =
      kind === 'hourly'
        ? new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit' })
        : new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric' });
    return formatter.format(parsed);
  } catch {
    return null;
  }
}

export function shouldShowOfficialLlmQuota(snapshot: WorkspaceQuotaSnapshot): boolean {
  if (snapshot.officialLlmEnabled === false) return false;
  return Boolean(
    snapshot.officialLlmEnabled || snapshot.usage.llmHourly || snapshot.usage.llmMonthly,
  );
}

function getPlanLabel(
  plan: WorkspacePlanTier,
  t: ReturnType<typeof useTranslation>['t'],
): string {
  switch (plan) {
    case 'pro':
      return t('auth:quota.planPro', 'Pro');
    case 'ultra':
      return t('auth:quota.planUltra', 'Ultra');
    default:
      return t('auth:quota.planFree', 'Free');
  }
}

function resolveLlmWindow(
  windowUsage: WorkspaceLlmWindowUsage | undefined,
  fallbackLimit: number | undefined,
): WorkspaceLlmWindowUsage | null {
  if (windowUsage) return windowUsage;
  if (typeof fallbackLimit === 'number' && fallbackLimit > 0) {
    return {
      usedTokens: 0,
      reservedTokens: 0,
      limitTokens: fallbackLimit,
      resetAt: '',
      requestCount: 0,
    };
  }
  return null;
}

type QuotaMeterRow = {
  resource:
    | 'members'
    | 'schedules'
    | 'storage_bytes'
    | 'llm_tokens_hourly'
    | 'llm_tokens_monthly';
  label: string;
  valueText: string;
  hint?: string;
  used: number;
  limit: number;
  startsGroup?: boolean;
};

export function WorkspaceQuotaPanelView({
  snapshot,
  waitlistEnabled = false,
  userEmail,
}: {
  snapshot: WorkspaceQuotaSnapshot;
  waitlistEnabled?: boolean;
  userEmail?: string;
}) {
  const { t } = useTranslation(['auth', 'common']);
  const { locale } = useLocale();
  const [waitlistOpen, setWaitlistOpen] = useState(false);
  const waitlistTriggerRef = useRef<HTMLButtonElement | null>(null);

  const planLabel = getPlanLabel(snapshot.plan, t);
  const statusLabel =
    snapshot.status === 'expired'
      ? t('auth:quota.statusExpired', 'Expired · Free limits apply')
      : snapshot.status === 'canceled'
        ? t('auth:quota.statusCanceled', 'Canceled · Free limits apply')
        : t('auth:quota.statusActive', 'Active');

  const rows: QuotaMeterRow[] = [
    {
      resource: 'members',
      label: t('auth:quota.members', 'Members'),
      valueText: `${snapshot.usage.members} / ${snapshot.limits.maxMembers}`,
      ...(snapshot.usage.pendingInvitations > 0
        ? {
            hint: t('auth:quota.pendingInvitesHint', '+{count} pending', {
              count: snapshot.usage.pendingInvitations,
            }),
          }
        : {}),
      used: snapshot.usage.members + snapshot.usage.pendingInvitations,
      limit: snapshot.limits.maxMembers,
    },
    {
      resource: 'schedules',
      label: t('auth:quota.schedules', 'Active schedules'),
      valueText: `${snapshot.usage.schedules} / ${snapshot.limits.maxSchedules}`,
      hint: t('auth:quota.minIntervalHint', 'Min interval: {interval}', {
        interval: formatIntervalLabel(snapshot.limits.minScheduleIntervalSec),
      }),
      used: snapshot.usage.schedules,
      limit: snapshot.limits.maxSchedules,
    },
    {
      resource: 'storage_bytes',
      label: t('auth:quota.storageBytes', 'File storage'),
      valueText: `${formatWorkspaceQuotaBytes(snapshot.usage.storageBytes)} / ${formatWorkspaceQuotaBytes(snapshot.limits.maxStorageBytes)}`,
      hint: t('auth:quota.maxUploadHint', 'Max upload: {size}/file', {
        size: formatWorkspaceQuotaBytes(snapshot.limits.maxUploadBytes),
      }),
      used: snapshot.usage.storageBytes,
      limit: snapshot.limits.maxStorageBytes,
    },
  ];

  if (shouldShowOfficialLlmQuota(snapshot)) {
    const hourlyWindow = resolveLlmWindow(
      snapshot.usage.llmHourly,
      snapshot.limits.maxLlmTokensPerHour,
    );
    const monthlyWindow = resolveLlmWindow(
      snapshot.usage.llmMonthly,
      snapshot.limits.maxLlmTokensPerMonth,
    );
    let addedLlmRow = false;

    if (hourlyWindow) {
      const hourlyUsed =
        Math.max(0, Number.isFinite(hourlyWindow.usedTokens) ? hourlyWindow.usedTokens : 0) +
        Math.max(
          0,
          Number.isFinite(hourlyWindow.reservedTokens) ? hourlyWindow.reservedTokens : 0,
        );
      const hourlyLimit =
        hourlyWindow.limitTokens > 0
          ? hourlyWindow.limitTokens
          : snapshot.limits.maxLlmTokensPerHour;
      const resetLabel = formatQuotaResetLabel(hourlyWindow.resetAt, 'hourly', locale);
      rows.push({
        resource: 'llm_tokens_hourly',
        label: t('auth:quota.llmHourly', 'Official AI (Hourly)'),
        valueText: t('auth:quota.llmTokensPair', '{used} / {limit} tokens', {
          used: formatQuotaTokens(hourlyUsed),
          limit: formatQuotaTokens(hourlyLimit),
        }),
        ...(resetLabel
          ? { hint: t('auth:quota.resetsAt', 'Resets {time}', { time: resetLabel }) }
          : {}),
        used: hourlyUsed,
        limit: hourlyLimit,
        startsGroup: !addedLlmRow,
      });
      addedLlmRow = true;
    }

    if (monthlyWindow) {
      const monthlyUsed =
        Math.max(0, Number.isFinite(monthlyWindow.usedTokens) ? monthlyWindow.usedTokens : 0) +
        Math.max(
          0,
          Number.isFinite(monthlyWindow.reservedTokens) ? monthlyWindow.reservedTokens : 0,
        );
      const monthlyLimit =
        monthlyWindow.limitTokens > 0
          ? monthlyWindow.limitTokens
          : snapshot.limits.maxLlmTokensPerMonth;
      const resetLabel = formatQuotaResetLabel(monthlyWindow.resetAt, 'monthly', locale);
      rows.push({
        resource: 'llm_tokens_monthly',
        label: t('auth:quota.llmMonthly', 'Official AI (Monthly)'),
        valueText: t('auth:quota.llmTokensPair', '{used} / {limit} tokens', {
          used: formatQuotaTokens(monthlyUsed),
          limit: formatQuotaTokens(monthlyLimit),
        }),
        ...(resetLabel
          ? { hint: t('auth:quota.resetsAt', 'Resets {time}', { time: resetLabel }) }
          : {}),
        used: monthlyUsed,
        limit: monthlyLimit,
        startsGroup: !addedLlmRow,
      });
    }
  }

  return (
    <div className={styles.quotaPanel} data-workspace-quota-panel="">
      {/* 3-Column Tabular KPI Summary Strip */}
      <div className={styles.quotaKpiStrip} data-testid="quota-kpi-strip">
        <MagicCard
          className={styles.quotaKpiCard}
          bodyClassName={styles.quotaKpiCardBody}
        >
          <span className={styles.quotaKpiLabel}>
            {t('auth:quota.members', 'Members')}
          </span>
          <span className={styles.quotaKpiValue}>
            {snapshot.usage.members} / {snapshot.limits.maxMembers}
          </span>
          <span className={styles.quotaKpiSub}>
            {snapshot.usage.pendingInvitations > 0
              ? t('auth:quota.pendingInvitesHint', '+{count} pending', {
                  count: snapshot.usage.pendingInvitations,
                })
              : `${snapshot.usage.schedules} / ${snapshot.limits.maxSchedules} ${t('auth:quota.schedules', 'Active schedules')}`}
          </span>
        </MagicCard>

        <MagicCard
          className={styles.quotaKpiCard}
          bodyClassName={styles.quotaKpiCardBody}
        >
          <span className={styles.quotaKpiLabel}>
            {t('auth:quota.storageBytes', 'File storage')}
          </span>
          <span className={styles.quotaKpiValue}>
            {formatWorkspaceQuotaBytes(snapshot.usage.storageBytes)}
          </span>
          <span className={styles.quotaKpiSub}>
            / {formatWorkspaceQuotaBytes(snapshot.limits.maxStorageBytes)}
          </span>
        </MagicCard>

        <MagicCard
          beam={snapshot.plan !== 'free'}
          className={styles.quotaKpiCard}
          bodyClassName={styles.quotaKpiCardBody}
        >
          <div className={styles.quotaKpiTop}>
            <span className={styles.quotaKpiLabel}>
              {t('auth:quota.currentPlan', 'Current plan')}
            </span>
            <span data-quota-plan-badge={snapshot.plan}>
              <Badge tone={snapshot.plan === 'free' ? 'neutral' : 'success'}>{planLabel}</Badge>
            </span>
          </div>
          <span className={styles.quotaKpiValue}>{planLabel}</span>
          <span className={styles.quotaKpiSub}>{statusLabel}</span>
        </MagicCard>
      </div>

      {snapshot.mode === 'off' && (
        <p className={styles.quotaNotice}>
          {t('auth:quota.modeOffNotice', 'Quota enforcement is off on this server (self-hosted mode).')}
        </p>
      )}
      {snapshot.mode === 'shadow' && (
        <p className={styles.quotaNotice}>
          {t('auth:quota.modeShadowNotice', 'Quota monitoring is active in shadow mode.')}
        </p>
      )}

      <MagicCard
        className={styles.quotaMeterCard}
        bodyClassName={styles.quotaMeterCardBody}
      >
        {rows.map((row) => {
          const rawPct = row.limit > 0 ? Math.min(100, (row.used / row.limit) * 100) : 0;
          const pct = row.used > 0 && row.limit > 0 ? Math.max(2, Math.round(rawPct)) : 0;
          const atLimit = row.limit > 0 && row.used >= row.limit;
          return (
            <div
              key={row.resource}
              className={
                row.startsGroup
                  ? `${styles.quotaRow} ${styles.quotaRowGroupDivider}`
                  : styles.quotaRow
              }
              data-quota-row={row.resource}
              data-quota-at-limit={atLimit ? 'true' : 'false'}
            >
              <div className={styles.quotaRowTop}>
                <span className={styles.quotaRowLabel}>{row.label}</span>
                <span className={styles.quotaRowValue}>
                  <span>{row.valueText}</span>
                  {row.hint && <span className="text-caption text-subtle"> · {row.hint}</span>}
                </span>
              </div>
              <div
                className={styles.quotaBarTrack}
                role="progressbar"
                aria-label={row.label}
                aria-valuemin={0}
                aria-valuemax={row.limit}
                aria-valuenow={Math.min(row.used, row.limit)}
              >
                <div
                  className={atLimit ? styles.quotaBarFillDanger : styles.quotaBarFill}
                  style={{ width: `${pct}%` }}
                />
              </div>
            </div>
          );
        })}
      </MagicCard>

      <p className="text-caption text-subtle" style={{ margin: 0 }}>
        {t(
          'auth:quota.unlimitedNote',
          'Channels, IM bridges (Workshop / Feishu), and message history are unlimited on all plans.',
        )}
      </p>

      {waitlistEnabled && snapshot.plan === 'free' && (
        <div className={styles.quotaWaitlistRow}>
          <span className="text-caption text-subtle">
            {t('auth:quota.joinWaitlistPrompt', 'Need more seats, schedules, or storage?')}
          </span>
          <button
            ref={waitlistTriggerRef}
            type="button"
            className={styles.linkButton}
            data-testid="quota-join-waitlist-btn"
            aria-haspopup="dialog"
            aria-expanded={waitlistOpen}
            onClick={() => setWaitlistOpen(true)}
          >
            {t('auth:quota.joinWaitlistAction', 'Join Team Plan Waitlist')}
          </button>
        </div>
      )}

      {waitlistEnabled && (
        <WaitlistDialog
          open={waitlistOpen}
          onClose={() => setWaitlistOpen(false)}
          source="settings_quota"
          initialEmail={userEmail}
          triggerRef={waitlistTriggerRef}
        />
      )}
    </div>
  );
}

export function WorkspaceQuotaPanel({
  activeOrgId,
  refreshKey = 0,
}: {
  activeOrgId: string | null;
  refreshKey?: number;
}) {
  const { t } = useTranslation(['auth', 'common']);
  const { user, waitlistEnabled } = useBubaiAuth();
  const [snapshot, setSnapshot] = useState<WorkspaceQuotaSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);

  useEffect(() => {
    if (!activeOrgId) {
      setSnapshot(null);
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    void (async () => {
      try {
        const res = await apiFetch(`${AUTH_SERVER_HTTP}/api/workspaces/quota`);
        if (!res.ok) {
          if (!cancelled) {
            setError(t('auth:quota.loadFailed', 'Failed to load workspace plan and usage.'));
          }
          return;
        }
        const data = (await res.json()) as WorkspaceQuotaSnapshot;
        if (!cancelled) {
          setSnapshot(data);
        }
      } catch {
        if (!cancelled) {
          setError(t('auth:quota.loadFailed', 'Failed to load workspace plan and usage.'));
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [activeOrgId, refreshKey, retryNonce, t]);

  if (loading && !snapshot) {
    return (
      <div className={styles.quotaPanel} data-workspace-quota-panel="">
        <p className="text-caption text-subtle" style={{ textAlign: 'center', padding: 16, margin: 0 }}>
          {t('common:status.loading', 'Loading...')}
        </p>
      </div>
    );
  }

  if (error || !snapshot) {
    return (
      <div className={styles.quotaPanel} data-workspace-quota-panel="">
        <div className={styles.quotaErrorRow} role="alert">
          <p className={styles.errorText}>
            {error || t('auth:quota.loadFailed', 'Failed to load workspace plan and usage.')}
          </p>
          <Button
            type="button"
            size="xs"
            variant="outline"
            loading={loading}
            data-testid="quota-retry-btn"
            onClick={() => setRetryNonce((n) => n + 1)}
          >
            {t('common:actions.retry', 'Retry')}
          </Button>
        </div>
      </div>
    );
  }

  return (
    <WorkspaceQuotaPanelView
      snapshot={snapshot}
      waitlistEnabled={waitlistEnabled}
      userEmail={user?.email}
    />
  );
}
