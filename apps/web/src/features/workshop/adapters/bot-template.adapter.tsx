import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { resolveBotTemplateStatus } from '@bubx/bot-adapters/workshop';
import {
  ArrowUpRightIcon,
  ChatsCircleIcon,
  CheckCircleIcon,
  DownloadIcon,
  MonitorIcon,
  PlayIcon,
  PlugIcon,
  WarningCircleIcon,
} from '../../../design-system/icons';
import { Badge } from '../../../design-system/ui/Badge';
import { Button } from '../../../design-system/ui/Button';
import {
  BUBAI_DESKTOP_DOWNLOAD_URL,
  bridgeWorkshopApply,
  buildDesktopWorkshopDeepLink,
  isTauriDesktop,
  type WorkshopApplyResult,
  type WorkshopPreflightResult,
} from '../../../shared/desktop-bridge';
import { translate } from '../../../shared/i18n/service';
import styles from '../WorkshopPage.module.css';
import type { WorkshopAdapterContext, WorkshopKindAdapter } from './types';

interface PreflightItem {
  id?: string;
  label?: string;
  check?: {
    type?: string;
    bin?: string;
    cmd?: string;
    name?: string;
    installHint?: string;
    fixHint?: string;
    hint?: string;
  };
}

function getPreflightItems(spec?: Record<string, unknown>): PreflightItem[] {
  const raw = (spec as { preflight?: unknown } | undefined)?.preflight;
  return Array.isArray(raw) ? (raw as PreflightItem[]) : [];
}

function openDesktopDeepLink(url: string): void {
  if (typeof window === 'undefined') return;
  window.location.assign(url);
}

function matchPreflightResult(
  item: PreflightItem,
  idx: number,
  results: readonly WorkshopPreflightResult[],
): WorkshopPreflightResult | null {
  if (results.length === 0) return null;
  if (item.id) {
    const byId = results.find((r) => r.id === item.id);
    if (byId) return byId;
  }
  const target = item.check?.bin || item.check?.cmd || item.check?.name;
  if (target) {
    const byTarget = results.find((r) => r.target === target);
    if (byTarget) return byTarget;
  }
  if (item.label) {
    const byLabel = results.find((r) => r.label === item.label);
    if (byLabel) return byLabel;
  }
  return results[idx] ?? null;
}

function PreflightResultsList({
  results,
  testId,
}: {
  results: readonly WorkshopPreflightResult[];
  testId?: string;
}) {
  const { t } = useTranslation('agents');
  return (
    <div className={styles.preflightList} data-testid={testId}>
      {results.map((item) => (
        <div
          key={item.id || `${item.type}:${item.target}`}
          className={styles.preflightRow}
          data-state={item.ok ? 'pass' : 'fail'}
        >
          <div className={styles.preflightRowTop}>
            <span className={styles.preflightLabelWrap}>
              {item.ok ? (
                <CheckCircleIcon size={14} className={styles.preflightIconPass} />
              ) : (
                <WarningCircleIcon size={14} className={styles.preflightIconFail} />
              )}
              <span className={styles.deliveryEvent}>
                {item.label || item.target || item.id || 'Check'}
              </span>
            </span>
            <span
              className={styles.preflightStatusBadge}
              data-state={item.ok ? 'pass' : 'fail'}
            >
              {item.ok
                ? t('workshop.desktop.passed', 'Passed')
                : t('workshop.desktop.failed', 'Failed')}
            </span>
          </div>
          {!item.ok && item.hint && (
            <div className={styles.preflightHint}>{item.hint}</div>
          )}
          {!item.ok && item.output && item.output !== item.hint && (
            <div className={styles.preflightOutput}>{item.output}</div>
          )}
        </div>
      ))}
    </div>
  );
}

function BotTemplateActivation({ ctx }: { ctx: WorkshopAdapterContext }) {
  const { t } = useTranslation('agents');
  const { installation, plugin, status } = ctx;
  const desktop = isTauriDesktop();
  const deepLink = buildDesktopWorkshopDeepLink({
    installationId: installation.id,
    pluginId: plugin.id,
  });
  const preflightItems = getPreflightItems(plugin.spec);
  const preflightSummary = preflightItems
    .map((item) => item.check?.bin || item.check?.cmd || item.label || '')
    .filter(Boolean);

  const [activating, setActivating] = useState(false);
  const [applyResult, setApplyResult] = useState<WorkshopApplyResult | null>(null);
  const [applyError, setApplyError] = useState<string | null>(null);

  useEffect(() => {
    setActivating(false);
    setApplyResult(null);
    setApplyError(null);
  }, [installation.id]);

  const handleActivate = async () => {
    if (activating) return;
    setActivating(true);
    setApplyError(null);
    try {
      const result = await bridgeWorkshopApply(installation.id);
      setApplyResult(result);
      if (!result) {
        setApplyError('BubAI Desktop bridge is unavailable.');
      }
    } catch (err) {
      setApplyResult(null);
      setApplyError(
        err instanceof Error ? err.message : 'Failed to activate bot locally.',
      );
    } finally {
      setActivating(false);
    }
  };

  if (!desktop) {
    return (
      <div
        className={styles.activationBlock}
        data-testid="workshop-desktop-handoff"
      >
        <div className={styles.activationHeader}>
          <span className={styles.activationTitle}>
            <MonitorIcon size={15} />
            <span>
              {status.state === 'offline'
                ? t('workshop.desktop.reconnectTitle', 'Reconnect in BubAI Desktop')
                : t('workshop.desktop.continueTitle', 'Continue in BubAI Desktop')}
            </span>
          </span>
        </div>

        <p className={styles.activationNote}>
          {t(
            'workshop.desktop.handoffNote',
            'This bot runs locally on your computer. Open BubAI Desktop to check prerequisites and activate with one click.',
          )}
        </p>

        <div className={styles.desktopActionRow}>
          <Button
            variant="primary"
            size="sm"
            data-testid="workshop-open-desktop-btn"
            data-deeplink-url={deepLink}
            onClick={() => openDesktopDeepLink(deepLink)}
          >
            <span>{t('workshop.desktop.openInDesktop', 'Open in BubAI Desktop')}</span>
            <ArrowUpRightIcon size={14} />
          </Button>
          <a
            className={styles.desktopDownloadLink}
            data-testid="workshop-download-desktop-btn"
            href={BUBAI_DESKTOP_DOWNLOAD_URL}
            target="_blank"
            rel="noopener noreferrer"
          >
            <DownloadIcon size={14} />
            <span>{t('workshop.desktop.downloadDesktop', 'Download Desktop')}</span>
          </a>
        </div>

        {preflightSummary.length > 0 && (
          <div className={styles.cliPrereq}>
            {t('workshop.desktop.requires', 'Requires: {items}', {
              items: preflightSummary.join(' · '),
            })}
          </div>
        )}

        <div className={styles.liveDetectRow}>
          <span className={styles.statusDot} data-state={status.state}>
            {status.state === 'offline'
              ? t('workshop.desktop.waitingReconnect', 'Waiting for BubAI Desktop to reconnect…')
              : t('workshop.desktop.listeningDesktop', 'Listening for BubAI Desktop connection…')}
          </span>
        </div>
      </div>
    );
  }

  const activationSucceeded = Boolean(
    !applyError && applyResult?.ok && applyResult.activated && !applyResult.activationError,
  );
  const activationFailed = Boolean(
    applyError || (applyResult && (!applyResult.ok || applyResult.activationError)),
  );
  const failureMessage =
    applyError ||
    applyResult?.activationError ||
    'Local activation could not complete. Review prerequisite checks below.';
  const activateButtonLabel = activating
    ? t('workshop.desktop.activating', 'Activating…')
    : activationFailed
      ? t('workshop.desktop.retryActivation', 'Retry activation')
      : status.state === 'offline'
        ? t('workshop.desktop.reconnect', 'Reconnect')
        : t('workshop.desktop.activateAndStart', 'Activate & Start');

  return (
    <div
      className={styles.activationBlock}
      data-testid="workshop-desktop-activate"
    >
      <div className={styles.activationHeader}>
        <span className={styles.activationTitle}>
          <MonitorIcon size={15} />
          <span>
            {status.state === 'offline'
              ? t('workshop.desktop.reconnectTitle', 'Reconnect in BubAI Desktop')
              : t('workshop.desktop.activateTitle', 'Activate in BubAI Desktop')}
          </span>
        </span>
      </div>

      <p className={styles.activationNote}>
        {t(
          'workshop.desktop.activateNote',
          'Runs locally via your built-in BubAI Desktop bridge—no terminal required.',
        )}
      </p>

      <div className={styles.desktopActionRow}>
        <Button
          variant="primary"
          size="sm"
          data-testid="workshop-desktop-activate-btn"
          disabled={activating}
          onClick={() => void handleActivate()}
        >
          <PlayIcon size={14} />
          <span>{activateButtonLabel}</span>
        </Button>
      </div>

      {activationSucceeded && (
        <div className={styles.statusBanner} data-tone="success">
          {t('workshop.desktop.activatedLocally', 'Activated locally · connecting…')}
        </div>
      )}

      {activationFailed && (
        <>
          <div className={styles.statusBanner} data-tone="error">
            {failureMessage}
          </div>
          {applyResult?.preflight && applyResult.preflight.length > 0 && (
            <PreflightResultsList
              results={applyResult.preflight}
              testId="workshop-preflight-results"
            />
          )}
        </>
      )}

      {preflightSummary.length > 0 && !(activationFailed && applyResult?.preflight?.length) && (
        <div className={styles.cliPrereq}>
          {t('workshop.desktop.requires', 'Requires: {items}', {
            items: preflightSummary.join(' · '),
          })}
        </div>
      )}

      <div className={styles.liveDetectRow}>
        <span className={styles.statusDot} data-state={status.state}>
          {status.state === 'offline'
            ? t('workshop.desktop.waitingReconnect', 'Waiting for BubAI Desktop to reconnect…')
            : t('workshop.desktop.listeningDesktop', 'Listening for BubAI Desktop connection…')}
        </span>
      </div>
    </div>
  );
}

function BotTemplateDiagnostics({ ctx }: { ctx: WorkshopAdapterContext }) {
  const { t } = useTranslation('agents');
  const { installation, plugin, status } = ctx;
  const desktop = isTauriDesktop();
  const deepLink = buildDesktopWorkshopDeepLink({
    installationId: installation.id,
    pluginId: plugin.id,
  });
  const preflightItems = getPreflightItems(plugin.spec);

  const [checking, setChecking] = useState(false);
  const [checkResult, setCheckResult] = useState<WorkshopApplyResult | null>(null);
  const [checkError, setCheckError] = useState<string | null>(null);

  useEffect(() => {
    setChecking(false);
    setCheckResult(null);
    setCheckError(null);
  }, [installation.id]);

  const handlePreflightCheck = async () => {
    if (checking) return;
    setChecking(true);
    setCheckError(null);
    try {
      const result = await bridgeWorkshopApply(installation.id, { dryRun: true });
      setCheckResult(result);
      if (!result) {
        setCheckError('BubAI Desktop bridge is unavailable.');
      }
    } catch (err) {
      setCheckResult(null);
      setCheckError(
        err instanceof Error ? err.message : 'Preflight check failed.',
      );
    } finally {
      setChecking(false);
    }
  };

  if (!desktop) {
    return (
      <>
        <div className={styles.healthCard}>
          <div className={styles.healthMeta}>
            <span className={styles.fieldLabel}>
              {t('workshop.desktop.localEnvironment', 'Local environment')}
            </span>
            <span className={styles.healthDesc}>
              {t(
                'workshop.desktop.localEnvDesc',
                'Local environment checks run in BubAI Desktop.',
              )}
            </span>
          </div>
          <Button
            variant="primary"
            size="sm"
            data-testid="workshop-diagnostics-open-desktop-btn"
            data-deeplink-url={deepLink}
            onClick={() => openDesktopDeepLink(deepLink)}
          >
            <span>{t('workshop.desktop.openInDesktop', 'Open in BubAI Desktop')}</span>
            <ArrowUpRightIcon size={14} />
          </Button>
        </div>

        <div className={styles.section}>
          <h4 className={styles.sectionTitle}>
            {t('workshop.desktop.prerequisites', 'Prerequisites')}
          </h4>
          {preflightItems.length === 0 ? (
            <span className={styles.fieldHint}>
              {t(
                'workshop.desktop.noPrerequisites',
                'No extra local prerequisites declared.',
              )}
            </span>
          ) : (
            <div className={styles.deliveryList}>
              {preflightItems.map((item, idx) => {
                const staticHint = item.check?.installHint || item.check?.fixHint || item.check?.hint;
                return (
                  <div className={styles.deliveryRow} key={item.id ?? idx}>
                    <div className={styles.deliveryRowTop}>
                      <span className={styles.deliveryEvent}>
                        {item.label || item.check?.bin || item.check?.cmd || 'Check'}
                      </span>
                      <Badge tone="neutral">{item.check?.type ?? 'check'}</Badge>
                    </div>
                    {staticHint && (
                      <div className={styles.deliveryMeta}>{staticHint}</div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </>
    );
  }

  const liveResults = checkResult?.preflight ?? [];
  const failedCount = liveResults.filter((r) => !r.ok).length;
  const checkPassed = Boolean(
    checkResult && checkResult.ok && failedCount === 0 && !checkResult.activationError,
  );

  return (
    <>
      <div className={styles.healthCard}>
        <div className={styles.healthMeta}>
          <span className={styles.fieldLabel}>
            {t('workshop.desktop.localRuntime', 'Local runtime')}
          </span>
          <span className={styles.healthUrl}>
            {status.detail || status.label}
          </span>
        </div>
        <Button
          variant="primary"
          size="sm"
          data-testid="workshop-desktop-preflight-btn"
          disabled={checking}
          onClick={() => void handlePreflightCheck()}
        >
          <PlugIcon size={14} />
          <span>
            {checking
              ? t('workshop.desktop.checking', 'Checking…')
              : t('workshop.desktop.preflightCheck', 'Preflight check')}
          </span>
        </Button>
      </div>

      {checkError && (
        <div className={styles.statusBanner} data-tone="error">
          {checkError}
        </div>
      )}

      {!checkError && checkResult && (
        <div
          className={styles.statusBanner}
          data-tone={checkPassed ? 'success' : 'error'}
        >
          {checkPassed
            ? t('workshop.desktop.allPreflightPassed', 'All local prerequisite checks passed.')
            : checkResult.activationError ||
              `${failedCount || 1} prerequisite check${failedCount === 1 ? '' : 's'} failed.`}
        </div>
      )}

      <div className={styles.section}>
        <h4 className={styles.sectionTitle}>
          {t('workshop.desktop.prerequisites', 'Prerequisites')}
        </h4>
        {preflightItems.length === 0 && liveResults.length === 0 ? (
          <span className={styles.fieldHint}>
            {t('workshop.desktop.noPrerequisites', 'No extra local prerequisites declared.')}
          </span>
        ) : preflightItems.length === 0 ? (
          <PreflightResultsList results={liveResults} />
        ) : (
          <div className={styles.deliveryList}>
            {preflightItems.map((item, idx) => {
              const matched = matchPreflightResult(item, idx, liveResults);
              const staticHint = item.check?.installHint || item.check?.fixHint || item.check?.hint;
              const detailHint = matched ? matched.hint || staticHint : staticHint;
              return (
                <div
                  className={styles.deliveryRow}
                  data-state={matched ? (matched.ok ? 'pass' : 'fail') : undefined}
                  key={item.id ?? idx}
                >
                  <div className={styles.deliveryRowTop}>
                    <span className={styles.preflightLabelWrap}>
                      {matched &&
                        (matched.ok ? (
                          <CheckCircleIcon size={14} className={styles.preflightIconPass} />
                        ) : (
                          <WarningCircleIcon size={14} className={styles.preflightIconFail} />
                        ))}
                      <span className={styles.deliveryEvent}>
                        {item.label || item.check?.bin || item.check?.cmd || 'Check'}
                      </span>
                    </span>
                    {matched ? (
                      <span
                        className={styles.preflightStatusBadge}
                        data-state={matched.ok ? 'pass' : 'fail'}
                      >
                        {matched.ok
                          ? t('workshop.desktop.passed', 'Passed')
                          : t('workshop.desktop.failed', 'Failed')}
                      </span>
                    ) : (
                      <Badge tone="neutral">{item.check?.type ?? 'check'}</Badge>
                    )}
                  </div>
                  {detailHint && (
                    <div
                      className={matched ? styles.preflightHint : styles.deliveryMeta}
                    >
                      {detailHint}
                    </div>
                  )}
                  {matched && !matched.ok && matched.output && matched.output !== detailHint && (
                    <div className={styles.preflightOutput}>{matched.output}</div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </>
  );
}

export const botTemplateAdapter: WorkshopKindAdapter = {
  kind: 'bot-template',
  kindLabel: 'Desktop App',
  filterLabel: 'Desktop Bots',
  sectionTitle: 'Desktop Bot Templates',
  sectionSubtitle: 'Runs locally on your computer via BubAI Desktop',
  order: 10,
  supportsSecretRotation: false,

  getLabels() {
    return {
      kindLabel: translate('agents:workshop.kinds.botTemplate.kindLabel', 'Desktop App'),
      filterLabel: translate('agents:workshop.kinds.botTemplate.filterLabel', 'Desktop Bots'),
      sectionTitle: translate(
        'agents:workshop.kinds.botTemplate.sectionTitle',
        'Desktop Bot Templates',
      ),
      sectionSubtitle: translate(
        'agents:workshop.kinds.botTemplate.sectionSubtitle',
        'Runs locally on your computer via BubAI Desktop',
      ),
    };
  },

  resolveTransportMode: () => 'cli',

  resolveStatus(installation, _plugin, agents) {
    const resolved = resolveBotTemplateStatus(installation, agents);
    if (resolved.state === 'active') {
      return {
        ...resolved,
        label: translate('agents:workshop.desktop.statusConnected', 'Connected'),
        detail: resolved.matchedAgent
          ? translate('agents:workshop.desktop.detailRunningLocally', 'Running locally ({name})', {
              name: resolved.matchedAgent.name,
            })
          : resolved.detail,
      };
    }
    if (resolved.state === 'offline') {
      return {
        ...resolved,
        label: translate('agents:workshop.desktop.statusOffline', 'Offline'),
        detail: translate(
          'agents:workshop.desktop.detailReconnectDesktop',
          'Open BubAI Desktop to reconnect',
        ),
      };
    }
    return {
      ...resolved,
      label: translate('agents:workshop.desktop.statusNeedsDesktop', 'Needs Desktop'),
      detail: translate(
        'agents:workshop.desktop.detailOpenDesktop',
        'Open in BubAI Desktop to activate',
      ),
    };
  },

  getPrimaryAction(ctx) {
    const agent = ctx.status.matchedAgent;
    if (ctx.status.state !== 'active' || !agent || !ctx.onTryAgent) {
      return null;
    }
    return {
      label: translate('agents:workshop.desktop.tryInDm', 'Try in DM'),
      icon: <ChatsCircleIcon size={15} />,
      onClick: () => ctx.onTryAgent?.(agent),
    };
  },

  getDiagnosticsCount({ plugin }) {
    const items = getPreflightItems(plugin.spec);
    return items.length > 0 ? items.length : null;
  },

  renderActivation(ctx) {
    return <BotTemplateActivation ctx={ctx} />;
  },

  renderDiagnostics(ctx) {
    return <BotTemplateDiagnostics ctx={ctx} />;
  },
};
