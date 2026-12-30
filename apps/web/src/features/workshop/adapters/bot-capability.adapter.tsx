import { normalizeTurnUsageConfig } from '@bubai/chat-client';
import { normalizeSitePluginConfig } from '@bubx/bot-adapters/workshop';
import { useTranslation } from 'react-i18next';
import { formatTime } from '@bubai/i18n';
import { CheckIcon, CopyIcon, PlugIcon } from '../../../design-system/icons';
import { Button } from '../../../design-system/ui/Button';
import { IconButton } from '../../../design-system/ui/IconButton';
import { translate, useLocale } from '../../../shared/i18n/service';
import type {
  StaticServeAuditLog,
  StaticServeSyncState,
  WorkshopInstallation,
} from '../types';
import { TurnUsageOverview } from '../TurnUsageOverview';
import styles from '../WorkshopPage.module.css';
import type { WorkshopAdapterContext, WorkshopKindAdapter } from './types';
import { WorkshopTestChecksList } from './WorkshopTestChecksList';

function resolveConfiguredMounts(
  installation: WorkshopInstallation,
): Array<{ prefix: string; readOnly: boolean; enabled: boolean }> {
  const cfg = installation.config ?? {};
  if (Array.isArray(cfg.mounts) && cfg.mounts.length > 0) {
    return (cfg.mounts as Array<Record<string, unknown>>)
      .filter((m) => typeof m.prefix === 'string' && m.prefix.trim())
      .map((m) => ({
        prefix: String(m.prefix).trim(),
        readOnly: m.readOnly !== false,
        enabled: m.enabled !== false,
      }));
  }
  const outEnabled = cfg.enableOutMount !== false;
  const workspaceEnabled = cfg.enableWorkspaceMount !== false;
  return [
    { prefix: 'out', readOnly: false, enabled: outEnabled },
    { prefix: 'workspace', readOnly: true, enabled: workspaceEnabled },
  ].filter((m) => m.enabled);
}

function resolveStaticServeMode(installation: WorkshopInstallation): 'gateway_tunnel' | 'upstream_http' {
  const cfgMode = installation.config?.mode;
  if (cfgMode === 'upstream_http' || installation.transportMode === 'upstream_http') {
    return 'upstream_http';
  }
  return 'gateway_tunnel';
}

export function localizeStaticServeError(rawError: string | null | undefined): string | undefined {
  const trimmed = rawError?.trim();
  if (!trimmed) return undefined;
  if (/does not advertise static_serve capability/i.test(trimmed)) {
    return translate('agents:workshop.staticServe.checks.protocolV1Unsupported', trimmed);
  }
  if (/BUBAI_STATIC_ORIGIN\s*\/\s*BUBAI_STATIC_PORT/i.test(trimmed)) {
    return translate('agents:workshop.staticServe.checks.isolatedOriginMissing', trimmed);
  }
  if (/cannot verify protocol v1/i.test(trimmed)) {
    return translate('agents:workshop.staticServe.checks.protocolV1Offline', trimmed);
  }
  const offlineMatch = /^Bot\s+(.+?)\s+is offline\b/i.exec(trimmed);
  if (offlineMatch) {
    return translate('agents:workshop.staticServe.checks.botOnlineOffline', trimmed, {
      botId: offlineMatch[1],
    });
  }
  const probeOfflineMatch = /^Cannot probe \/([^:]+):/i.exec(trimmed);
  if (probeOfflineMatch) {
    return translate('agents:workshop.staticServe.checks.mountBotOffline', trimmed, {
      mount: probeOfflineMatch[1],
    });
  }
  return trimmed;
}

function formatAuditBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function BotCapabilityOverview({ ctx }: { ctx: WorkshopAdapterContext }) {
  const { t } = useTranslation('agents');
  const {
    serverHttp,
    installation,
    status,
    testResult,
    testing,
    copiedKey,
    copyText,
    onTest,
  } = ctx;

  const mode = resolveStaticServeMode(installation);
  const syncState: StaticServeSyncState | null =
    testResult?.syncState ?? installation.staticServe?.syncState ?? null;
  const configuredMounts = resolveConfiguredMounts(installation);
  const appliedByPrefix = new Map(
    (syncState?.appliedMounts ?? []).map((m) => [m.prefix, m]),
  );
  const rejectedByPrefix = new Map(
    (syncState?.rejectedMounts ?? []).map((m) => [m.prefix, m]),
  );

  const staticOrigin = installation.staticServe?.staticOrigin;
  const openBaseUrl =
    installation.staticServe?.openBaseUrl ||
    `${serverHttp.replace(/\/+$/, '')}/api/static/open/${installation.id}`;
  const displayBasePath = staticOrigin
    ? `${staticOrigin.replace(/\/+$/, '')}/s/${installation.id}/`
    : openBaseUrl;

  // Combine configured mounts with any extra rejected/applied mounts reported by bot
  const mountPrefixes = Array.from(
    new Set([
      ...configuredMounts.map((m) => m.prefix),
      ...(syncState?.appliedMounts ?? []).map((m) => m.prefix),
      ...(syncState?.rejectedMounts ?? []).map((m) => m.prefix),
    ]),
  );

  return (
    <div className={styles.staticOverviewStack} data-testid="workshop-static-overview">
      <dl className={styles.staticMetaGrid}>
        <div className={styles.staticMetaItem}>
          <dt className={styles.staticMetaLabel}>
            {t('workshop.staticServe.overview.modeLabel', 'Serving mode')}
          </dt>
          <dd className={styles.staticMetaValue}>
            {mode === 'upstream_http'
              ? t('workshop.staticServe.modes.upstreamHttp', 'Upstream HTTP')
              : t('workshop.staticServe.modes.gatewayTunnel', 'Gateway Tunnel')}
          </dd>
        </div>
        <div className={styles.staticMetaItem}>
          <dt className={styles.staticMetaLabel}>
            {t('workshop.staticServe.overview.targetBotLabel', 'Target bot')}
          </dt>
          <dd className={styles.staticMetaValue}>
            {status.matchedAgent?.name || installation.botId || '—'}
          </dd>
        </div>
      </dl>

      <div className={styles.field}>
        <span className={styles.fieldLabel}>
          {t('workshop.staticServe.overview.basePathLabel', 'Isolated base path')}
        </span>
        <div className={styles.codeRow}>
          <span className={styles.codeText} data-testid="workshop-static-base-path">
            {displayBasePath}
          </span>
          <IconButton
            size="xs"
            aria-label={t('workshop.staticServe.overview.copyBasePath', 'Copy base path')}
            title={
              copiedKey === 'static-base-path'
                ? t('workshop.bridge.copiedChatId', 'Copied')
                : t('workshop.staticServe.overview.copyBasePath', 'Copy base path')
            }
            icon={copiedKey === 'static-base-path' ? <CheckIcon size={14} /> : <CopyIcon size={14} />}
            onClick={() => copyText('static-base-path', openBaseUrl)}
          />
        </div>
      </div>

      <div className={styles.section}>
        <h4 className={styles.sectionTitle}>
          {t('workshop.staticServe.overview.mountsHeading', 'Mount sync status')}
        </h4>
        {mountPrefixes.length === 0 ? (
          <span className={styles.fieldHint}>
            {t('workshop.staticServe.overview.noMounts', 'No mounts enabled.')}
          </span>
        ) : (
          <div className={styles.deliveryList} data-testid="workshop-static-mounts">
            {mountPrefixes.map((prefix) => {
              const configured = configuredMounts.find((m) => m.prefix === prefix);
              const applied = appliedByPrefix.get(prefix);
              const rejected = rejectedByPrefix.get(prefix);
              const readOnly = applied ? applied.readOnly : (configured?.readOnly ?? true);
              const syncLabel = rejected
                ? t('workshop.staticServe.sync.rejected', 'Rejected')
                : applied
                  ? t('workshop.staticServe.sync.synced', 'Synced')
                  : mode === 'upstream_http'
                    ? t('workshop.staticServe.sync.upstream', 'Upstream')
                    : t('workshop.staticServe.sync.pending', 'Pending');

              return (
                <div
                  key={prefix}
                  className={styles.deliveryRow}
                  data-state={rejected ? 'fail' : undefined}
                  data-mount-prefix={prefix}
                >
                  <div className={styles.deliveryRowTop}>
                    <span className={styles.deliveryEvent}>/{prefix}</span>
                    <span className={styles.deliveryRightMeta}>
                      <span>
                        {readOnly
                          ? t('workshop.staticServe.roots.readOnly', 'Read-only')
                          : t('workshop.staticServe.roots.writable', 'Writable')}
                      </span>
                      <span
                        className={styles.deliveryStatus}
                        data-ok={rejected ? 'false' : applied || mode === 'upstream_http' ? 'true' : undefined}
                      >
                        {syncLabel}
                      </span>
                    </span>
                  </div>
                  {rejected && (
                    <div className={styles.deliveryError}>
                      {rejected.code}: {rejected.error}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      <div className={styles.actionsRow}>
        <Button
          variant="primary"
          size="sm"
          disabled={testing}
          onClick={onTest}
          data-testid="workshop-static-test-btn"
        >
          <PlugIcon size={14} aria-hidden="true" />
          {testing
            ? t('workshop.staticServe.testing', 'Testing…')
            : t('workshop.staticServe.testConnection', 'Test connection')}
        </Button>
      </div>

      {testResult?.checks && testResult.checks.length > 0 && (
        <WorkshopTestChecksList checks={testResult.checks} />
      )}
    </div>
  );
}

function BotCapabilityDiagnostics({ ctx }: { ctx: WorkshopAdapterContext }) {
  const { t } = useTranslation('agents');
  const { locale } = useLocale();
  const { installation, testResult, testing, onTest } = ctx;

  const recentLogs: StaticServeAuditLog[] =
    testResult?.recentLogs ?? installation.staticServe?.recentLogs ?? [];

  return (
    <>
      <div className={styles.actionsRow}>
        <Button
          variant="primary"
          size="sm"
          disabled={testing}
          onClick={onTest}
          data-testid="workshop-static-diag-test-btn"
        >
          <PlugIcon size={14} aria-hidden="true" />
          {testing
            ? t('workshop.staticServe.testing', 'Testing…')
            : t('workshop.staticServe.testConnection', 'Test connection')}
        </Button>
      </div>

      {testResult && (
        <div
          className={styles.statusBanner}
          data-tone={testResult.ok ? 'success' : 'error'}
        >
          {testResult.ok
            ? t('workshop.staticServe.diagnostics.allPassed', 'All 5 static server checks passed.')
            : t('workshop.staticServe.diagnostics.someFailed', 'One or more checks need attention.')}
        </div>
      )}

      {testResult?.checks && testResult.checks.length > 0 ? (
        <WorkshopTestChecksList checks={testResult.checks} />
      ) : (
        <span className={styles.fieldHint}>
          {t(
            'workshop.staticServe.diagnostics.runChecksHint',
            'Run "Test connection" to verify bot reachability, protocol v1, mount readability, and origin isolation.',
          )}
        </span>
      )}

      <div className={styles.section}>
        <div className={styles.sectionHeaderRow}>
          <h4 className={styles.sectionTitle}>
            {t('workshop.staticServe.diagnostics.auditLogsTitle', 'Recent access & block log')}
          </h4>
          <span className={styles.segmentCount}>{recentLogs.length} / 20</span>
        </div>

        {recentLogs.length === 0 ? (
          <span className={styles.fieldHint}>
            {t(
              'workshop.staticServe.diagnostics.emptyLogs',
              'No static file requests recorded yet.',
            )}
          </span>
        ) : (
          <div className={styles.deliveryList} data-testid="workshop-static-audit-logs">
            {recentLogs.slice(0, 20).map((entry, idx) => {
              const ok = entry.status >= 200 && entry.status < 400;
              return (
                <div
                  key={`${entry.ts}-${idx}`}
                  className={styles.deliveryRow}
                  data-state={ok ? undefined : 'fail'}
                >
                  <div className={styles.deliveryRowTop}>
                    <span
                      className={styles.deliveryEvent}
                      title={`${entry.method} /${entry.mount}/${entry.path}`}
                    >
                      {entry.method} /{entry.mount}/{entry.path || ''}
                    </span>
                    <span className={styles.deliveryRightMeta}>
                      <span
                        className={styles.deliveryStatus}
                        data-ok={ok ? 'true' : 'false'}
                      >
                        {entry.status}
                      </span>
                      <span className={styles.deliveryLatency}>{entry.latencyMs}ms</span>
                      {entry.bytes > 0 && (
                        <span className={styles.deliveryAttempt}>
                          {formatAuditBytes(entry.bytes)}
                        </span>
                      )}
                      <time className={styles.deliveryTime}>
                        {formatTime(locale, entry.ts, {
                          hour: '2-digit',
                          minute: '2-digit',
                          second: '2-digit',
                        })}
                      </time>
                    </span>
                  </div>
                  {entry.code && !ok && (
                    <div className={styles.deliveryError}>{entry.code}</div>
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

export const botCapabilityAdapter: WorkshopKindAdapter = {
  kind: 'bot-capability',
  kindLabel: 'Bot Capability',
  filterLabel: 'Bot Capabilities',
  sectionTitle: 'Bot Capabilities',
  sectionSubtitle: 'Extend existing bots without using extra member seats',
  order: 15,
  supportsSecretRotation: false,
  skipActivationWizard: true,

  getLabels() {
    return {
      kindLabel: translate('agents:workshop.kinds.botCapability.kindLabel', 'Bot Capability'),
      filterLabel: translate('agents:workshop.kinds.botCapability.filterLabel', 'Bot Capabilities'),
      sectionTitle: translate('agents:workshop.kinds.botCapability.sectionTitle', 'Bot Capabilities'),
      sectionSubtitle: translate(
        'agents:workshop.kinds.botCapability.sectionSubtitle',
        'Extend existing bots without using extra member seats',
      ),
    };
  },

  resolveTransportMode(plugin) {
    if (plugin?.id === 'bub.turn-usage' || plugin?.id === 'bub.site') return 'workspace_plugin';
    return 'gateway_tunnel';
  },

  resolveStatus(installation, _plugin, agents) {
    if (installation.pluginId === 'bub.site') {
      const cfg = normalizeSitePluginConfig(installation.config);
      if (installation.enabled === false) {
        return {
          state: 'offline',
          label: translate('agents:workshop.site.status.disabled', 'Disabled'),
          matchedAgent: null,
        };
      }
      return {
        state: 'active',
        label:
          cfg.scope === 'workspace'
            ? translate('agents:workshop.site.status.activeAll', 'Active · All bots')
            : translate('agents:workshop.site.status.activeSelected', 'Active · {count} bots', {
                count: cfg.botIds.length,
              }),
        matchedAgent: null,
      };
    }

    if (installation.pluginId === 'bub.turn-usage') {
      const cfg = normalizeTurnUsageConfig(installation.config);
      if (installation.enabled === false) {
        return {
          state: 'offline',
          label: translate('agents:workshop.turnUsage.status.disabled', 'Disabled'),
          matchedAgent: null,
        };
      }
      return {
        state: 'active',
        label:
          cfg.scope === 'workspace'
            ? translate('agents:workshop.turnUsage.status.activeAll', 'Active · All bots')
            : translate('agents:workshop.turnUsage.status.activeSelected', 'Active · {count} bots', {
                count: cfg.botIds.length,
              }),
        detail:
          cfg.audience === 'admins'
            ? translate('agents:workshop.turnUsage.overview.audienceAdmins', 'Admins only')
            : undefined,
        matchedAgent: null,
      };
    }

    const matchedAgent = installation.botId
      ? agents.find((a) => a.id === installation.botId) ?? null
      : null;
    const mode = resolveStaticServeMode(installation);
    const mounts = resolveConfiguredMounts(installation);
    const mountCount = mounts.length;
    const syncState = installation.staticServe?.syncState ?? null;

    if (installation.enabled === false) {
      return {
        state: 'offline',
        label: translate('agents:workshop.staticServe.status.disabled', 'Disabled'),
        matchedAgent,
      };
    }

    if (
      installation.status === 'degraded' ||
      (syncState && (!syncState.ok || syncState.rejectedMounts.length > 0))
    ) {
      const rejectedMount = syncState?.rejectedMounts[0];
      const localizedRejection = rejectedMount
        ? translate(
            'agents:workshop.staticServe.checks.mountRejected',
            `${rejectedMount.code}: ${rejectedMount.error}`,
            { code: rejectedMount.code, error: rejectedMount.error },
          )
        : undefined;
      return {
        state: 'degraded',
        label: translate('agents:workshop.staticServe.status.degraded', 'Degraded'),
        detail:
          localizeStaticServeError(installation.lastError) ||
          localizedRejection ||
          matchedAgent?.name,
        matchedAgent,
      };
    }

    if (mode === 'gateway_tunnel' && matchedAgent && matchedAgent.status === 'offline') {
      return {
        state: 'offline',
        label: translate('agents:workshop.staticServe.status.botOffline', 'Bot offline'),
        detail: translate('agents:workshop.staticServe.status.mountCount', '{count} mounts', {
          count: mountCount,
        }),
        matchedAgent,
      };
    }

    return {
      state: 'active',
      label: translate('agents:workshop.staticServe.status.activeMounts', 'Active · {count} mounts', {
        count: mountCount,
      }),
      detail: matchedAgent?.name,
      matchedAgent,
    };
  },

  getPrimaryAction() {
    // Primary action ("Test connection") is rendered inside BotCapabilityOverview
    // to keep a single non-competing CTA in Overview.
    return null;
  },

  getDiagnosticsCount({ installation }) {
    if (installation?.pluginId === 'bub.turn-usage' || installation?.pluginId === 'bub.site') return null;
    const count = installation?.staticServe?.recentLogs?.length ?? 0;
    return count > 0 ? count : null;
  },

  renderOverview(ctx) {
    if (ctx.installation.pluginId === 'bub.turn-usage') {
      return <TurnUsageOverview ctx={ctx} />;
    }
    return <BotCapabilityOverview ctx={ctx} />;
  },

  renderActivation(ctx) {
    if (ctx.installation.pluginId === 'bub.turn-usage') {
      return <TurnUsageOverview ctx={ctx} />;
    }
    return <BotCapabilityOverview ctx={ctx} />;
  },

  renderDiagnostics(ctx) {
    if (ctx.installation.pluginId === 'bub.turn-usage') {
      return <TurnUsageOverview ctx={ctx} />;
    }
    return <BotCapabilityDiagnostics ctx={ctx} />;
  },
};
