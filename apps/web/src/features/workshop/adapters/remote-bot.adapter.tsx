import {
  pluginRequiresEndpointUrl,
  resolveRemoteBotStatus,
} from '@bubx/bot-adapters/workshop';
import {
  CheckIcon,
  CopyIcon,
  PlugIcon,
} from '../../../design-system/icons';
import { Badge } from '../../../design-system/ui/Badge';
import { Button } from '../../../design-system/ui/Button';
import { IconButton } from '../../../design-system/ui/IconButton';
import styles from '../WorkshopPage.module.css';
import type { WorkshopKindAdapter } from './types';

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
    return resolveRemoteBotStatus(installation, plugin, {
      deliveryCount: Math.max(options?.deliveries?.length ?? 0, installation.deliveryCount ?? 0),
    });
  },

  getPrimaryAction(ctx) {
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
    const inboundWebhookUrl = `${serverHttp}/api/workshop/webhooks/${installation.id}`;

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
              testResult.message || (testResult.ok ? 'Check passed.' : 'Check failed.')
            )}
          </div>
        )}
      </div>
    );
  },

  renderDiagnostics(ctx) {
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
    const inboundWebhookUrl = `${serverHttp}/api/workshop/webhooks/${installation.id}`;

    return (
      <>
        <div className={styles.healthCard}>
          <div className={styles.healthMeta}>
            <span className={styles.fieldLabel}>Webhook Endpoint Health</span>
            <span className={styles.healthUrl} title={installation.endpointUrl || inboundWebhookUrl}>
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
              testResult.message || (testResult.ok ? 'Check passed.' : 'Check failed.')
            )}
          </div>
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
              No webhook deliveries yet. Click &ldquo;Send test ping&rdquo; to verify your endpoint.
            </span>
          ) : (
            <div className={styles.deliveryList}>
              {deliveries.slice(0, 10).map((log) => (
                <div className={styles.deliveryRow} key={log.id}>
                  <div className={styles.deliveryRowTop}>
                    <span className={styles.deliveryEvent}>
                      {log.direction === 'inbound' ? '↓' : '↑'} {log.eventType}
                    </span>
                    <Badge tone={log.ok ? 'success' : 'neutral'}>
                      {log.httpStatus ?? (log.ok ? 'OK' : 'ERR')}
                    </Badge>
                  </div>
                  <div className={styles.deliveryMeta}>
                    {log.latencyMs != null ? `${log.latencyMs}ms · ` : ''}
                    attempt {log.attempt} · {new Date(log.createdAt).toLocaleTimeString()}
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
  },
};
