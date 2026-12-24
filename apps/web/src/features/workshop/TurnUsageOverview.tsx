import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  formatCacheHitRate,
  formatCompactTokens,
  formatExactTokens,
  formatUsdCost,
  normalizeTurnUsageConfig,
} from '@bubai/chat-client';
import { PlugIcon } from '../../design-system/icons';
import { Button } from '../../design-system/ui/Button';
import type { WorkshopTurnUsageOverview } from './types';
import { fetchTurnUsageOverview } from './workshop-api';
import type { WorkshopAdapterContext } from './adapters/types';
import { WorkshopTestChecksList } from './adapters/WorkshopTestChecksList';
import styles from './WorkshopPage.module.css';

export function TurnUsageOverview({ ctx }: { ctx: WorkshopAdapterContext }) {
  const { t } = useTranslation('agents');
  const { serverHttp, installation, testResult, testing, onTest } = ctx;
  const cfg = normalizeTurnUsageConfig(installation.config);

  const [overview, setOverview] = useState<WorkshopTurnUsageOverview | null>(
    testResult?.turnUsageOverview ?? null,
  );
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (testResult?.turnUsageOverview) {
      setOverview(testResult.turnUsageOverview);
    }
  }, [testResult?.turnUsageOverview]);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    void fetchTurnUsageOverview(serverHttp, installation.id, 7, controller.signal)
      .then((data) => {
        if (!controller.signal.aborted) setOverview(data);
      })
      .catch(() => {
        // Non-blocking overview fetch
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [serverHttp, installation.id, installation.updatedAt]);

  const scopeText =
    cfg.scope === 'workspace'
      ? t('workshop.turnUsage.overview.scopeAll', 'All workspace bots')
      : t('workshop.turnUsage.overview.scopeSelected', '{count} selected bots', {
          count: cfg.botIds.length,
        });

  const audienceText =
    cfg.audience === 'admins'
      ? t('workshop.turnUsage.overview.audienceAdmins', 'Admins only')
      : t('workshop.turnUsage.overview.audienceAll', 'All members');

  return (
    <div className={styles.staticOverviewStack} data-testid="workshop-turn-usage-overview">
      <dl className={styles.staticMetaGrid}>
        <div className={styles.staticMetaItem}>
          <dt className={styles.staticMetaLabel}>
            {t('workshop.turnUsage.overview.scopeLabel', 'Scope')}
          </dt>
          <dd className={styles.staticMetaValue}>{scopeText}</dd>
        </div>
        <div className={styles.staticMetaItem}>
          <dt className={styles.staticMetaLabel}>
            {t('workshop.turnUsage.overview.audienceLabel', 'Visibility')}
          </dt>
          <dd className={styles.staticMetaValue}>{audienceText}</dd>
        </div>
      </dl>

      <div className={styles.section}>
        <div className={styles.sectionHeaderRow}>
          <h4 className={styles.sectionTitle}>
            {t('workshop.turnUsage.overview.recentHeading', 'Last 7 days')}
          </h4>
          {overview && overview.totalTurns > 0 && (
            <span className={styles.segmentCount}>
              {t('workshop.turnUsage.overview.turnsCount', '{count} turns', {
                count: overview.totalTurns,
              })}
            </span>
          )}
        </div>

        {loading && !overview ? (
          <span className={styles.fieldHint}>
            {t('workshop.turnUsage.overview.loading', 'Loading usage summary…')}
          </span>
        ) : !overview || overview.totalTurns === 0 ? (
          <span className={styles.fieldHint}>
            {t(
              'workshop.turnUsage.overview.empty',
              'No turn usage recorded in the last 7 days yet. Send a message to a supported bot to see per-turn breakdowns.',
            )}
          </span>
        ) : (
          <>
            <dl className={styles.turnUsageSummaryGrid} data-testid="workshop-turn-usage-summary-stats">
              <div className={styles.staticMetaItem}>
                <dt className={styles.staticMetaLabel}>
                  {t('workshop.turnUsage.overview.totalTokens', 'Total tokens')}
                </dt>
                <dd
                  className={styles.staticMetaValue}
                  title={`${formatExactTokens(overview.totalTokens)} tok`}
                >
                  {formatCompactTokens(overview.totalTokens)} tok
                </dd>
              </div>
              <div className={styles.staticMetaItem}>
                <dt className={styles.staticMetaLabel}>
                  {t('workshop.turnUsage.overview.avgCacheHit', 'Avg cache hit')}
                </dt>
                <dd className={styles.staticMetaValue}>
                  {overview.avgCacheHitRate !== undefined
                    ? formatCacheHitRate(overview.avgCacheHitRate)
                    : '—'}
                </dd>
              </div>
              {overview.totalCostUsd !== undefined && overview.totalCostUsd > 0 && (
                <div className={styles.staticMetaItem}>
                  <dt className={styles.staticMetaLabel}>
                    {t('workshop.turnUsage.overview.totalCost', 'Reported cost')}
                  </dt>
                  <dd className={styles.staticMetaValue}>
                    {formatUsdCost(overview.totalCostUsd)}
                  </dd>
                </div>
              )}
            </dl>

            <div className={styles.deliveryList} data-testid="workshop-turn-usage-bot-stats">
              {overview.byBot.map((item) => (
                <div key={item.botId} className={styles.deliveryRow}>
                  <div className={styles.deliveryRowTop}>
                    <span className={styles.deliveryEvent}>{item.botName}</span>
                    <span className={styles.deliveryRightMeta}>
                      <span>
                        {t('workshop.turnUsage.overview.turnsCount', '{count} turns', {
                          count: item.turns,
                        })}
                      </span>
                      <span className={styles.deliveryStatus} data-ok="true">
                        {formatCompactTokens(item.totalTokens)} tok
                      </span>
                      {item.avgCacheHitRate !== undefined && (
                        <span>{formatCacheHitRate(item.avgCacheHitRate)}</span>
                      )}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          </>
        )}
      </div>

      <div className={styles.actionsRow}>
        <Button
          variant="primary"
          size="sm"
          disabled={testing}
          onClick={onTest}
          data-testid="workshop-turn-usage-test-btn"
        >
          <PlugIcon size={14} aria-hidden="true" />
          {testing
            ? t('workshop.turnUsage.testing', 'Checking…')
            : t('workshop.turnUsage.runCheck', 'Run check')}
        </Button>
      </div>

      {testResult?.checks && testResult.checks.length > 0 && (
        <WorkshopTestChecksList
          checks={testResult.checks.map((c) => {
            let localizedName = c.name;
            let localizedDetail = c.detail;
            if (c.name === 'Plugin status') {
              localizedName = t('workshop.turnUsage.checks.pluginStatus', 'Plugin status');
              localizedDetail = !installation.enabled
                ? t('workshop.turnUsage.checks.pluginPaused', 'Plugin is currently paused')
                : cfg.scope === 'workspace'
                  ? t(
                      'workshop.turnUsage.checks.pluginActiveAll',
                      'Active across all bots in this workspace',
                    )
                  : t(
                      'workshop.turnUsage.checks.pluginActiveSelected',
                      'Scoped to {count} selected bot(s)',
                      { count: cfg.botIds.length },
                    );
            } else if (c.name === 'Visibility policy') {
              localizedName = t('workshop.turnUsage.checks.visibilityPolicy', 'Visibility policy');
              localizedDetail =
                cfg.audience === 'admins'
                  ? t(
                      'workshop.turnUsage.checks.visibilityAdmins',
                      'Admins only (server-side stripped for standard members)',
                    )
                  : t(
                      'workshop.turnUsage.checks.visibilityAll',
                      'Visible to all workspace members',
                    );
            } else if (c.name === 'Recent usage telemetry') {
              localizedName = t(
                'workshop.turnUsage.checks.recentTelemetry',
                'Recent usage telemetry',
              );
              const stats = testResult.turnUsageOverview ?? overview;
              localizedDetail =
                stats && stats.totalTurns > 0
                  ? t(
                      'workshop.turnUsage.checks.telemetryRecorded',
                      'Recorded {turns} turn(s) totaling {tokens} tokens in the last 7 days',
                      {
                        turns: stats.totalTurns,
                        tokens: formatExactTokens(stats.totalTokens),
                      },
                    )
                  : t(
                      'workshop.turnUsage.checks.telemetryReady',
                      'Ready; send a message to any supported bot (Pi / Claude / Codex / DSH) to record turn usage',
                    );
            }
            return {
              ...c,
              name: localizedName,
              detail: localizedDetail,
              status: c.status === 'pass' ? 'pass' : 'fail',
            };
          })}
        />
      )}
    </div>
  );
}
