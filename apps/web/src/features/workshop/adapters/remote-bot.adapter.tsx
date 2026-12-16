import { useTranslation } from 'react-i18next';
import { formatDateTime, formatNumber, formatTime } from '@bubai/i18n';
import {
  pluginRequiresEndpointUrl,
  resolveRemoteBotStatus,
} from '@bubx/bot-adapters/workshop';
import {
  CaretRightIcon,
  CheckCircleIcon,
  CheckIcon,
  CopyIcon,
  PlugIcon,
  WarningCircleIcon,
} from '../../../design-system/icons';
import { Button } from '../../../design-system/ui/Button';
import { IconButton } from '../../../design-system/ui/IconButton';
import { translate, useLocale } from '../../../shared/i18n/service';
import type {
  WorkshopInstallation,
  WorkshopRuntimeConnectionStatus,
  WorkshopTestResult,
} from '../types';
import styles from '../WorkshopPage.module.css';
import type { WorkshopAdapterContext, WorkshopKindAdapter } from './types';

function isFeishuLongConnection(installation: WorkshopInstallation): boolean {
  return (
    installation.transportMode === 'feishu_ws' ||
    (installation.pluginId === 'bub.feishu-bridge' &&
      installation.config?.connectionMode === 'long_connection')
  );
}

function hasMissingFeishuCredentials(installation: WorkshopInstallation): boolean {
  const hasAppId =
    typeof installation.config?.appId === 'string' &&
    installation.config.appId.trim().length > 0;
  const hasAppSecret =
    Array.isArray(installation.secrets) &&
    installation.secrets.some((secret) => secret.key === 'appSecret');
  return !hasAppId || !hasAppSecret;
}

type FeishuDisplayState =
  | WorkshopRuntimeConnectionStatus['state']
  | 'needs_setup'
  | 'disabled';

function resolveFeishuDisplayState(
  installation: WorkshopInstallation,
  runtimeConnection?: WorkshopRuntimeConnectionStatus | null,
): FeishuDisplayState {
  if (installation.enabled === false) return 'disabled';
  if (runtimeConnection?.state === 'connected') return 'connected';
  if (
    runtimeConnection?.state === 'connecting' ||
    runtimeConnection?.state === 'reconnecting'
  ) {
    return runtimeConnection.state;
  }
  if (hasMissingFeishuCredentials(installation)) return 'needs_setup';
  if (runtimeConnection?.state === 'error' || installation.status === 'degraded') {
    return 'error';
  }
  return runtimeConnection?.state ?? 'disconnected';
}

function mapFeishuDisplayDotState(
  state: FeishuDisplayState,
): 'active' | 'pending' | 'offline' | 'degraded' {
  switch (state) {
    case 'connected':
      return 'active';
    case 'connecting':
    case 'reconnecting':
    case 'needs_setup':
      return 'pending';
    case 'error':
      return 'degraded';
    default:
      return 'offline';
  }
}

function WorkshopTestChecksList({
  checks,
}: {
  checks: NonNullable<WorkshopTestResult['checks']>;
}) {
  const { t } = useTranslation('agents');

  return (
    <div
      className={styles.preflightList}
      data-testid="workshop-test-checks"
      aria-label={t('workshop.feishuWs.checksTitle', 'Connection checks')}
    >
      {checks.map((item, idx) => {
        const passed = item.status === 'pass';
        return (
          <div
            key={`${item.name}-${idx}`}
            className={styles.preflightRow}
            data-state={passed ? 'pass' : 'fail'}
          >
            <div className={styles.preflightRowTop}>
              <span className={styles.preflightLabelWrap}>
                {passed ? (
                  <CheckCircleIcon size={14} className={styles.preflightIconPass} />
                ) : (
                  <WarningCircleIcon size={14} className={styles.preflightIconFail} />
                )}
                <span className={styles.deliveryEvent}>{item.name}</span>
              </span>
              <span
                className={styles.preflightStatusBadge}
                data-state={passed ? 'pass' : 'fail'}
              >
                {passed
                  ? t('workshop.feishuWs.checkPass', 'Pass')
                  : t('workshop.feishuWs.checkFail', 'Fail')}
              </span>
            </div>
            {item.detail && (
              <div className={styles.preflightHint}>{item.detail}</div>
            )}
          </div>
        );
      })}
    </div>
  );
}

function FeishuWsStatusCard({
  installation,
  runtimeConnection,
  testing,
  onTest,
}: {
  installation: WorkshopInstallation;
  runtimeConnection?: WorkshopRuntimeConnectionStatus | null;
  testing: boolean;
  onTest: () => void;
}) {
  const { t } = useTranslation('agents');
  const { locale } = useLocale();
  const displayState = resolveFeishuDisplayState(installation, runtimeConnection);
  const dotState = mapFeishuDisplayDotState(displayState);

  const stateLabels: Record<FeishuDisplayState, string> = {
    connected: t('workshop.feishuWs.state.connected', 'Connected'),
    connecting: t('workshop.feishuWs.state.connecting', 'Connecting'),
    reconnecting: t('workshop.feishuWs.state.reconnecting', 'Reconnecting'),
    needs_setup: t('workshop.feishuWs.state.needsSetup', 'Needs setup'),
    disabled: t('workshop.feishuWs.state.disabled', 'Disabled'),
    disconnected: t('workshop.feishuWs.state.disconnected', 'Disconnected'),
    error: t('workshop.feishuWs.state.error', 'Connection error'),
  };

  const notYet = t('workshop.feishuWs.notYet', '—');
  const connectedAtText = runtimeConnection?.connectedAt
    ? formatDateTime(locale, runtimeConnection.connectedAt) || notYet
    : notYet;
  const lastEventAtText = runtimeConnection?.lastEventAt
    ? formatDateTime(locale, runtimeConnection.lastEventAt) || notYet
    : notYet;
  const reconnectCount = runtimeConnection?.reconnectCount ?? 0;

  return (
    <div className={styles.feishuWsCard} data-testid="workshop-feishu-ws-card">
      <div className={styles.feishuWsHeader}>
        <span className={styles.activationTitle}>
          {t('workshop.feishuWs.title', 'Feishu Long Connection')}
        </span>
        <div className={styles.feishuWsHeaderRight}>
          <span
            className={styles.statusDot}
            data-state={dotState}
            data-testid="workshop-feishu-ws-state"
          >
            {stateLabels[displayState]}
          </span>
          <Button
            variant="primary"
            size="sm"
            disabled={testing}
            onClick={onTest}
            data-testid="workshop-feishu-test-btn"
          >
            <PlugIcon size={14} aria-hidden="true" />
            {testing
              ? t('workshop.feishuWs.testing', 'Testing…')
              : t('workshop.feishuWs.testAndReconnect', 'Test & reconnect')}
          </Button>
        </div>
      </div>

      <dl className={styles.feishuWsMetaList}>
        <div className={styles.feishuWsMetaItem}>
          <dt className={styles.feishuWsMetaLabel}>
            {t('workshop.feishuWs.connectedAt', 'Connected at')}
          </dt>
          <dd className={styles.feishuWsMetaValue} title={connectedAtText}>
            {connectedAtText}
          </dd>
        </div>
        <div className={styles.feishuWsMetaItem}>
          <dt className={styles.feishuWsMetaLabel}>
            {t('workshop.feishuWs.lastEventAt', 'Last event')}
          </dt>
          <dd className={styles.feishuWsMetaValue} title={lastEventAtText}>
            {lastEventAtText}
          </dd>
        </div>
        <div className={styles.feishuWsMetaItem}>
          <dt className={styles.feishuWsMetaLabel}>
            {t('workshop.feishuWs.reconnectCount', 'Reconnects')}
          </dt>
          <dd className={styles.feishuWsMetaValue}>
            {formatNumber(locale, reconnectCount)}
          </dd>
        </div>
      </dl>

      {runtimeConnection?.lastError && (
        <div className={styles.feishuWsError}>
          <span className={styles.feishuWsErrorLabel}>
            {t('workshop.feishuWs.lastError', 'Last error')}:
          </span>{' '}
          {runtimeConnection.lastError}
        </div>
      )}

      <details className={styles.feishuWsGuide}>
        <summary className={styles.feishuWsGuideSummary}>
          <CaretRightIcon
            size={13}
            className={styles.disclosureChevron}
            aria-hidden="true"
          />
          <span>{t('workshop.feishuWs.guideTitle', 'Feishu console setup')}</span>
        </summary>
        <ol className={styles.feishuWsSteps}>
          <li>
            {t(
              'workshop.feishuWs.guideStep1',
              'In Feishu Open Platform → Events & Callbacks, choose "Receive events via persistent connection".',
            )}
          </li>
          <li>
            {t(
              'workshop.feishuWs.guideStep2',
              'Subscribe to the im.message.receive_v1 event and publish the app version.',
            )}
          </li>
          <li>
            {t(
              'workshop.feishuWs.guideStep3',
              'No public Webhook URL is needed — BubAI connects outbound automatically.',
            )}
          </li>
          <li data-testid="workshop-feishu-guide-context">
            {t(
              'workshop.feishuWs.guideStep4',
              'Optional: enable im:message.group_msg and im:resource permissions to auto-backfill recent group history and image attachments.',
            )}
          </li>
        </ol>
      </details>
    </div>
  );
}

function RemoteBotActivation({ ctx }: { ctx: WorkshopAdapterContext }) {
  const { t } = useTranslation('agents');
  const {
    serverHttp,
    installation,
    issuedCredentials,
    copiedKey,
    copyText,
    testing,
    onTest,
    testResult,
  } = ctx;
  const isFeishuLongConn = isFeishuLongConnection(installation);
  const runtimeConnection =
    testResult?.runtimeConnection ?? installation.runtimeConnection;
  const inboundWebhookUrl = `${serverHttp}/api/workshop/webhooks/${installation.id}`;

  if (isFeishuLongConn) {
    return (
      <div className={styles.feishuWsStack}>
        <FeishuWsStatusCard
          installation={installation}
          runtimeConnection={runtimeConnection}
          testing={testing}
          onTest={onTest}
        />

        {testResult && (
          <div
            className={styles.statusBanner}
            data-tone={testResult.ok ? 'success' : 'error'}
          >
            {testResult.message ||
              (testResult.ok
                ? t('workshop.feishuWs.checkPassed', 'Check passed.')
                : t('workshop.feishuWs.checkFailed', 'Check failed.'))}
          </div>
        )}

        {testResult?.checks && testResult.checks.length > 0 && (
          <WorkshopTestChecksList checks={testResult.checks} />
        )}
      </div>
    );
  }

  return (
    <div className={styles.activationBlock}>
      {issuedCredentials?.signingSecret && (
        <div className={styles.credentialBox}>
          <span className={styles.credentialTitle}>
            One-time Signing Secret (save now — never shown again)
          </span>
          <div className={styles.codeRow}>
            <span className={styles.codeText}>{issuedCredentials.signingSecret}</span>
            <IconButton
              aria-label="Copy signing secret"
              title={copiedKey === 'secret' ? 'Copied' : 'Copy'}
              icon={copiedKey === 'secret' ? <CheckIcon size={14} /> : <CopyIcon size={14} />}
              onClick={() => copyText('secret', issuedCredentials.signingSecret ?? '')}
            />
          </div>
        </div>
      )}

      <div className={styles.field}>
        <span className={styles.fieldLabel}>Inbound Webhook URL</span>
        <div className={styles.codeRow}>
          <span className={styles.codeText}>{inboundWebhookUrl}</span>
          <IconButton
            aria-label="Copy inbound webhook URL"
            title={copiedKey === 'inbound' ? 'Copied' : 'Copy'}
            icon={copiedKey === 'inbound' ? <CheckIcon size={14} /> : <CopyIcon size={14} />}
            onClick={() => copyText('inbound', inboundWebhookUrl)}
          />
        </div>
      </div>

      <div className={styles.actionsRow}>
        <Button variant="primary" size="sm" disabled={testing} onClick={onTest}>
          <PlugIcon size={14} />
          {testing ? 'Testing…' : 'Send test ping'}
        </Button>
      </div>

      {testResult && (
        <div
          className={styles.statusBanner}
          data-tone={testResult.ok ? 'success' : 'error'}
        >
          {testResult.delivery ? (
            <>
              <strong>{testResult.ok ? 'Ping succeeded' : 'Ping failed'}</strong>
              {' · '}
              HTTP {testResult.delivery.httpStatus ?? 'N/A'} ({testResult.delivery.latencyMs}ms)
              {testResult.delivery.error ? ` — ${testResult.delivery.error}` : ''}
            </>
          ) : (
            testResult.message ||
            (testResult.ok
              ? t('workshop.feishuWs.checkPassed', 'Check passed.')
              : t('workshop.feishuWs.checkFailed', 'Check failed.'))
          )}
        </div>
      )}

      {testResult?.checks && testResult.checks.length > 0 && (
        <WorkshopTestChecksList checks={testResult.checks} />
      )}
    </div>
  );
}

function RemoteBotDiagnostics({ ctx }: { ctx: WorkshopAdapterContext }) {
  const { t } = useTranslation('agents');
  const { locale } = useLocale();
  const {
    serverHttp,
    installation,
    deliveries,
    testResult,
    testing,
    copiedKey,
    copyText,
    onTest,
    onRefreshDeliveries,
  } = ctx;
  const isFeishuLongConn = isFeishuLongConnection(installation);
  const runtimeConnection =
    testResult?.runtimeConnection ?? installation.runtimeConnection;
  const inboundWebhookUrl = `${serverHttp}/api/workshop/webhooks/${installation.id}`;

  return (
    <>
      {isFeishuLongConn ? (
        <FeishuWsStatusCard
          installation={installation}
          runtimeConnection={runtimeConnection}
          testing={testing}
          onTest={onTest}
        />
      ) : (
        <>
          <div className={styles.healthCard}>
            <div className={styles.healthMeta}>
              <span className={styles.fieldLabel}>Webhook Endpoint Health</span>
              <span
                className={styles.healthUrl}
                title={installation.endpointUrl || inboundWebhookUrl}
              >
                {installation.endpointUrl || inboundWebhookUrl}
              </span>
            </div>
            <Button
              variant="primary"
              size="sm"
              disabled={testing}
              onClick={onTest}
            >
              <PlugIcon size={14} />
              {testing ? 'Testing…' : 'Send test ping'}
            </Button>
          </div>

          <div className={styles.field}>
            <span className={styles.fieldLabel}>Inbound Webhook URL</span>
            <div className={styles.codeRow}>
              <span className={styles.codeText}>{inboundWebhookUrl}</span>
              <IconButton
                aria-label="Copy inbound webhook URL"
                title={copiedKey === 'inbound-diag' ? 'Copied' : 'Copy'}
                icon={copiedKey === 'inbound-diag' ? <CheckIcon size={14} /> : <CopyIcon size={14} />}
                onClick={() => copyText('inbound-diag', inboundWebhookUrl)}
              />
            </div>
          </div>
        </>
      )}

      {testResult && (
        <div
          className={styles.statusBanner}
          data-tone={testResult.ok ? 'success' : 'error'}
        >
          {testResult.delivery ? (
            <>
              <strong>{testResult.ok ? 'Ping succeeded' : 'Ping failed'}</strong>
              {' · '}
              HTTP {testResult.delivery.httpStatus ?? 'N/A'} ({testResult.delivery.latencyMs}ms)
              {testResult.delivery.error ? ` — ${testResult.delivery.error}` : ''}
            </>
          ) : (
            testResult.message ||
            (testResult.ok
              ? t('workshop.feishuWs.checkPassed', 'Check passed.')
              : t('workshop.feishuWs.checkFailed', 'Check failed.'))
          )}
        </div>
      )}

      {testResult?.checks && testResult.checks.length > 0 && (
        <WorkshopTestChecksList checks={testResult.checks} />
      )}

      <div className={styles.section}>
        <div className={styles.sectionHeaderRow}>
          <h4 className={styles.sectionTitle}>Delivery Inspector</h4>
          <Button variant="quiet" size="xs" onClick={onRefreshDeliveries}>
            Refresh
          </Button>
        </div>
        {deliveries.length === 0 ? (
          <span className={styles.fieldHint}>
            {isFeishuLongConn
              ? t(
                  'workshop.feishuWs.emptyDeliveries',
                  'No connection events yet. Click "Test & reconnect" to verify.',
                )
              : 'No webhook deliveries yet. Click “Send test ping” to verify your endpoint.'}
          </span>
        ) : (
          <div className={styles.deliveryList}>
            {deliveries.slice(0, 10).map((log) => (
              <div
                className={styles.deliveryRow}
                data-state={log.ok ? undefined : 'fail'}
                key={log.id}
              >
                <div className={styles.deliveryRowTop}>
                  <span className={styles.deliveryEvent} title={log.eventType}>
                    {log.direction === 'inbound' ? '↓' : '↑'} {log.eventType}
                  </span>
                  <span className={styles.deliveryRightMeta}>
                    <span
                      className={styles.deliveryStatus}
                      data-ok={log.ok ? 'true' : 'false'}
                    >
                      {log.httpStatus ?? (log.ok ? 'OK' : 'ERR')}
                    </span>
                    {log.latencyMs != null && (
                      <span className={styles.deliveryLatency}>
                        {log.latencyMs}ms
                      </span>
                    )}
                    {log.attempt > 1 && (
                      <span className={styles.deliveryAttempt}>
                        #{log.attempt}
                      </span>
                    )}
                    <time className={styles.deliveryTime}>
                      {formatTime(locale, log.createdAt, {
                        hour: '2-digit',
                        minute: '2-digit',
                        second: '2-digit',
                      })}
                    </time>
                  </span>
                </div>
                {log.error && (
                  <div className={styles.deliveryError}>{log.error}</div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </>
  );
}

export const remoteBotAdapter: WorkshopKindAdapter = {
  kind: 'remote-bot',
  kindLabel: 'Remote Bot',
  filterLabel: 'Remote & Bridges',
  sectionTitle: 'Remote Bots & IM Bridges',
  sectionSubtitle: 'Stateless HTTPS webhooks for Workers, VPS, Feishu, Slack & Telegram',
  order: 20,
  supportsSecretRotation: true,

  resolveTransportMode(plugin) {
    return (plugin.spec?.transport as string | undefined) === 'gateway_ws'
      ? 'gateway_ws'
      : 'webhook';
  },

  requiresEndpointField(plugin, schemaPropKeys) {
    if (!pluginRequiresEndpointUrl(plugin.spec)) return false;
    return !schemaPropKeys.includes('endpointUrl');
  },

  resolveStatus(installation, plugin, _agents, options) {
    const resolved = resolveRemoteBotStatus(installation, plugin, {
      deliveryCount: Math.max(options?.deliveries?.length ?? 0, installation.deliveryCount ?? 0),
    });
    if (!isFeishuLongConnection(installation)) return resolved;
    const displayState = resolveFeishuDisplayState(installation, installation.runtimeConnection);
    const labelMap: Record<FeishuDisplayState, [string, string]> = {
      connected: ['agents:workshop.feishuWs.state.connected', 'Connected'],
      connecting: ['agents:workshop.feishuWs.state.connecting', 'Connecting'],
      reconnecting: ['agents:workshop.feishuWs.state.reconnecting', 'Reconnecting'],
      needs_setup: ['agents:workshop.feishuWs.state.needsSetup', 'Needs setup'],
      disabled: ['agents:workshop.feishuWs.state.disabled', 'Disabled'],
      disconnected: ['agents:workshop.feishuWs.state.disconnected', 'Disconnected'],
      error: ['agents:workshop.feishuWs.state.error', 'Connection error'],
    };
    const [key, fallback] = labelMap[displayState];
    return {
      ...resolved,
      state: mapFeishuDisplayDotState(displayState),
      label: translate(key, fallback),
    };
  },

  getPrimaryAction(ctx) {
    if (isFeishuLongConnection(ctx.installation)) {
      return {
        label: ctx.testing
          ? translate('agents:workshop.feishuWs.testing', 'Testing…')
          : translate('agents:workshop.feishuWs.testAndReconnect', 'Test & reconnect'),
        icon: <PlugIcon size={15} />,
        disabled: ctx.testing,
        onClick: ctx.onTest,
      };
    }
    return {
      label: ctx.testing ? 'Testing…' : 'Send test ping',
      icon: <PlugIcon size={15} />,
      disabled: ctx.testing,
      onClick: ctx.onTest,
    };
  },

  getDiagnosticsCount({ deliveries }) {
    return deliveries.length;
  },

  renderActivation(ctx) {
    return <RemoteBotActivation ctx={ctx} />;
  },

  renderDiagnostics(ctx) {
    return <RemoteBotDiagnostics ctx={ctx} />;
  },
};
