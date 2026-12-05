import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowClockwiseIcon,
  CheckIcon,
  CopyIcon,
  PlugIcon,
  TerminalWindowIcon,
  TrashIcon,
  XIcon,
} from '../../design-system/icons';
import { Badge } from '../../design-system/ui/Badge';
import { Button } from '../../design-system/ui/Button';
import { IconButton } from '../../design-system/ui/IconButton';
import { Input } from '../../design-system/ui/Input';
import { PanelHeader } from '../../design-system/ui/PanelHeader';
import { writeClipboardText } from '../../shared/clipboard';
import type { Participant } from '../messages/types';
import {
  resolveInstallationStatus,
  type IssuedCredentials,
  type WorkshopDeliveryLog,
  type WorkshopInstallation,
  type WorkshopPluginManifest,
  type WorkshopTestResult,
} from './types';
import {
  createWorkshopInstallation,
  deleteWorkshopInstallation,
  fetchWorkshopDeliveries,
  rotateWorkshopSecret,
  testWorkshopInstallation,
  updateWorkshopInstallation,
} from './workshop-api';
import { WorkshopPluginGlyph } from './WorkshopPluginGlyph';
import styles from './WorkshopPage.module.css';

function buildInitialValues(
  plugin: WorkshopPluginManifest,
  installation: WorkshopInstallation | null,
): {
  name: string;
  config: Record<string, unknown>;
  secrets: Record<string, string>;
  botId: string;
  endpointUrl: string;
} {
  const props = plugin.configSchema?.properties ?? {};
  const config: Record<string, unknown> = {};
  for (const [key, prop] of Object.entries(props)) {
    if (prop['x-secret']) continue;
    if (installation && key in installation.config) {
      config[key] = installation.config[key];
    } else if (prop.default !== undefined) {
      config[key] = prop.default;
    } else if (prop.type === 'boolean') {
      config[key] = false;
    } else {
      config[key] = '';
    }
  }
  return {
    name: installation?.name ?? plugin.name,
    config,
    secrets: {},
    botId: installation?.botId ?? '',
    endpointUrl:
      installation?.endpointUrl ??
      (typeof config.endpointUrl === 'string' ? config.endpointUrl : ''),
  };
}

export function WorkshopConfigPanel({
  serverHttp,
  plugin,
  installation,
  agents,
  onClose,
  onChanged,
}: {
  serverHttp: string;
  plugin: WorkshopPluginManifest;
  installation: WorkshopInstallation | null;
  agents: readonly Participant[];
  onClose: () => void;
  onChanged: (nextInstallation: WorkshopInstallation | null) => void;
}) {
  const initial = useMemo(
    () => buildInitialValues(plugin, installation),
    [plugin, installation],
  );
  const [drawerTab, setDrawerTab] = useState<'setup' | 'diagnostics'>('setup');
  const [name, setName] = useState(initial.name);
  const [config, setConfig] = useState<Record<string, unknown>>(initial.config);
  const [secrets, setSecrets] = useState<Record<string, string>>(initial.secrets);
  const [botId, setBotId] = useState(initial.botId);
  const [endpointUrl, setEndpointUrl] = useState(initial.endpointUrl);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [rotating, setRotating] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [issuedCredentials, setIssuedCredentials] = useState<IssuedCredentials | null>(null);
  const [testResult, setTestResult] = useState<WorkshopTestResult | null>(null);
  const [deliveries, setDeliveries] = useState<WorkshopDeliveryLog[]>([]);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const justCreatedIdRef = useRef<string | null>(null);
  const prevTargetRef = useRef<{ pluginId: string; installationId: string | null }>({
    pluginId: plugin.id,
    installationId: installation?.id ?? null,
  });

  useEffect(() => {
    const nextInstId = installation?.id ?? null;
    const prev = prevTargetRef.current;
    const isSameTarget = prev.pluginId === plugin.id && prev.installationId === nextInstId;
    const isJustCreated =
      prev.pluginId === plugin.id &&
      prev.installationId === null &&
      nextInstId !== null &&
      justCreatedIdRef.current === nextInstId;

    prevTargetRef.current = { pluginId: plugin.id, installationId: nextInstId };
    if (isJustCreated) {
      justCreatedIdRef.current = null;
    }

    setName(initial.name);
    setConfig(initial.config);
    setSecrets({});
    setBotId(initial.botId);
    setEndpointUrl(initial.endpointUrl);

    if (!isSameTarget && !isJustCreated) {
      setDrawerTab('setup');
      setError(null);
      setFeedback(null);
      setTestResult(null);
      setIssuedCredentials(null);
    }
  }, [initial, plugin.id, installation?.id]);

  const loadDeliveries = useCallback(async () => {
    if (!installation) {
      setDeliveries([]);
      return;
    }
    try {
      const list = await fetchWorkshopDeliveries(serverHttp, installation.id);
      setDeliveries(list);
    } catch {
      // Ignore transient delivery log errors
    }
  }, [installation, serverHttp]);

  useEffect(() => {
    void loadDeliveries();
  }, [loadDeliveries]);

  const copyText = (key: string, value: string) => {
    void writeClipboardText(value);
    setCopiedKey(key);
    window.setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 1500);
  };

  const schemaProps = Object.entries(plugin.configSchema?.properties ?? {});
  const requiredSet = new Set(plugin.configSchema?.required ?? []);

  const handleSave = async () => {
    setError(null);
    setFeedback(null);
    setSaving(true);
    try {
      const cleanedSecrets: Record<string, string> = {};
      for (const [k, v] of Object.entries(secrets)) {
        if (v.trim()) cleanedSecrets[k] = v.trim();
      }
      const nextConfig = { ...config };
      if (endpointUrl.trim() && 'endpointUrl' in (plugin.configSchema?.properties ?? {})) {
        nextConfig.endpointUrl = endpointUrl.trim();
      }

      if (installation) {
        const res = await updateWorkshopInstallation(serverHttp, installation.id, {
          name: name.trim() || plugin.name,
          config: nextConfig,
          secrets: Object.keys(cleanedSecrets).length > 0 ? cleanedSecrets : undefined,
          endpointUrl: endpointUrl.trim() || null,
        });
        setSecrets({});
        setFeedback('Installation updated.');
        onChanged(res.installation);
      } else {
        const res = await createWorkshopInstallation(serverHttp, {
          pluginId: plugin.id,
          name: name.trim() || plugin.name,
          config: nextConfig,
          secrets: Object.keys(cleanedSecrets).length > 0 ? cleanedSecrets : undefined,
          botId: botId || undefined,
          endpointUrl: endpointUrl.trim() || undefined,
          transportMode:
            plugin.kind === 'bot-template'
              ? 'cli'
              : (plugin.spec?.transport as string | undefined) === 'gateway_ws'
                ? 'gateway_ws'
                : 'webhook',
        });
        setSecrets({});
        justCreatedIdRef.current = res.installation.id;
        setIssuedCredentials(res.issuedCredentials ?? null);
        setFeedback('Installed successfully.');
        onChanged(res.installation);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save installation');
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async () => {
    if (!installation) return;
    setError(null);
    setTesting(true);
    try {
      const res = await testWorkshopInstallation(serverHttp, installation.id);
      setTestResult(res);
      if (plugin.kind === 'remote-bot') {
        setDrawerTab('diagnostics');
      }
      await loadDeliveries();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Connectivity test failed');
    } finally {
      setTesting(false);
    }
  };

  const handleRotateSecret = async () => {
    if (!installation) return;
    setError(null);
    setRotating(true);
    try {
      const res = await rotateWorkshopSecret(serverHttp, installation.id);
      setIssuedCredentials((prev) => ({
        ...prev,
        signingSecret: res.signingSecret,
      }));
      setFeedback('Signing secret rotated. Copy and update your remote worker now.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to rotate secret');
    } finally {
      setRotating(false);
    }
  };

  const handleDelete = async () => {
    if (!installation) return;
    setError(null);
    setDeleting(true);
    try {
      await deleteWorkshopInstallation(serverHttp, installation.id);
      onChanged(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to uninstall');
    } finally {
      setDeleting(false);
    }
  };

  const inboundWebhookUrl = installation
    ? `${serverHttp}/api/workshop/webhooks/${installation.id}`
    : null;

  const connectionStatus = useMemo(
    () => (installation ? resolveInstallationStatus(installation, agents) : null),
    [installation, agents],
  );

  const preflightHints = useMemo(() => {
    const raw = (plugin.spec as { preflight?: Array<{ label?: string; check?: { bin?: string; cmd?: string } }> } | undefined)
      ?.preflight;
    if (!Array.isArray(raw)) return [];
    return raw
      .map((item) => item.check?.bin || item.check?.cmd || item.label || '')
      .filter(Boolean);
  }, [plugin.spec]);

  return (
    <aside className={styles.drawer} aria-label={`${plugin.name} configuration`}>
      <PanelHeader
        title={installation ? installation.name : `Install ${plugin.name}`}
        actions={
          <IconButton
            aria-label="Close panel"
            title="Close"
            icon={<XIcon size={16} />}
            onClick={onClose}
          />
        }
      />

      {installation && plugin.kind === 'remote-bot' && (
        <div className={styles.drawerTabs}>
          <div className={styles.segmented} role="tablist" aria-label="Installation inspector">
            <button
              type="button"
              role="tab"
              aria-selected={drawerTab === 'setup'}
              className={styles.segmentBtn}
              data-active={drawerTab === 'setup' ? 'true' : undefined}
              onClick={() => setDrawerTab('setup')}
            >
              Setup
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={drawerTab === 'diagnostics'}
              className={styles.segmentBtn}
              data-active={drawerTab === 'diagnostics' ? 'true' : undefined}
              onClick={() => setDrawerTab('diagnostics')}
            >
              <span>Diagnostics</span>
              <span className={styles.segmentCount}>{deliveries.length}</span>
            </button>
          </div>
          <span
            className={styles.statusDot}
            data-state={installation.status === 'active' ? 'active' : 'degraded'}
          >
            {installation.status}
          </span>
        </div>
      )}

      <div className={styles.drawerBody}>
        {(!installation || plugin.kind !== 'remote-bot' || drawerTab === 'setup') ? (
          <>
        <div className={styles.hero}>
          <WorkshopPluginGlyph
            pluginId={plugin.id}
            kind={plugin.kind}
            category={plugin.category}
          />
          <div className={styles.heroMeta}>
            <h3 className={styles.heroTitle}>{plugin.name}</h3>
            <p className={styles.heroSub}>{plugin.description || plugin.tagline}</p>
            <div className={styles.heroBadges}>
              <Badge tone="neutral">
                {plugin.kind === 'bot-template' ? 'CLI Template' : 'Remote Bot'}
              </Badge>
              <Badge tone="neutral">v{plugin.version}</Badge>
            </div>
          </div>
        </div>

        {issuedCredentials?.signingSecret && (
          <div className={styles.credentialBox}>
            <span className={styles.credentialTitle}>
              One-time Signing Secret (save now — never shown again)
            </span>
            <div className={styles.codeRow}>
              <span className={styles.codeText}>{issuedCredentials.signingSecret}</span>
              <IconButton
                aria-label="Copy signing secret"
                title="Copy"
                icon={copiedKey === 'secret' ? <CheckIcon size={14} /> : <CopyIcon size={14} />}
                onClick={() => copyText('secret', issuedCredentials.signingSecret ?? '')}
              />
            </div>
          </div>
        )}

        {inboundWebhookUrl && plugin.kind === 'remote-bot' && (
          <div className={styles.field}>
            <span className={styles.fieldLabel}>Inbound Webhook URL (for external IM / Worker)</span>
            <div className={styles.codeRow}>
              <span className={styles.codeText}>{inboundWebhookUrl}</span>
              <IconButton
                aria-label="Copy inbound webhook URL"
                title="Copy"
                icon={copiedKey === 'inbound' ? <CheckIcon size={14} /> : <CopyIcon size={14} />}
                onClick={() => copyText('inbound', inboundWebhookUrl)}
              />
            </div>
          </div>
        )}

        {installation && plugin.kind === 'bot-template' && (
          <div className={styles.cliSetupCard}>
            <div className={styles.cliSetupHeader}>
              <span className={styles.cliSetupTitle}>
                <TerminalWindowIcon size={15} />
                <span>
                  {connectionStatus?.state === 'active'
                    ? 'Connected on this machine'
                    : 'Next: hydrate & connect via CLI'}
                </span>
              </span>
              {connectionStatus && (
                <span className={styles.statusDot} data-state={connectionStatus.state}>
                  {connectionStatus.label}
                </span>
              )}
            </div>
            <div className={styles.codeRow}>
              <span className={styles.codeText}>{`bub workshop apply ${installation.id}`}</span>
              <IconButton
                aria-label="Copy CLI apply command"
                title={copiedKey === 'cli' ? 'Copied' : 'Copy command'}
                icon={copiedKey === 'cli' ? <CheckIcon size={14} /> : <CopyIcon size={14} />}
                onClick={() => copyText('cli', `bub workshop apply ${installation.id}`)}
              />
            </div>
            <ol className={styles.cliSteps}>
              <li>
                Run the command above in your terminal to verify prerequisites, hydrate skills, and connect this agent automatically.
              </li>
              <li>
                Mention <strong>@{installation.name}</strong> in any channel once connected.
              </li>
            </ol>
            {preflightHints.length > 0 && (
              <div className={styles.cliPrereq}>
                Requires: {preflightHints.join(' · ')}
              </div>
            )}
          </div>
        )}

        <div className={styles.section}>
          <h4 className={styles.sectionTitle}>Configuration</h4>
          <div className={styles.field}>
            <label className={styles.fieldLabel} htmlFor="ws-field-name">
              Display Name
            </label>
            <Input
              id="ws-field-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={plugin.name}
            />
          </div>

          {plugin.kind === 'remote-bot' &&
            plugin.id !== 'bub.feishu-bridge' &&
            !schemaProps.some(([key]) => key === 'endpointUrl') && (
              <div className={styles.field}>
                <label className={styles.fieldLabel} htmlFor="ws-field-endpoint">
                  Webhook Endpoint URL
                </label>
                <Input
                  id="ws-field-endpoint"
                  value={endpointUrl}
                  onChange={(e) => setEndpointUrl(e.target.value)}
                  placeholder="https://my-worker.workers.dev/bub/webhook"
                />
              </div>
            )}

          {schemaProps.map(([key, prop]) => {
            const label = prop.title || key;
            const isRequired = requiredSet.has(key);
            const maskedSecret = installation?.secrets.find((s) => s.key === key);
            const isSecretField = Boolean(
              prop['x-secret'] ||
                prop.format === 'password' ||
                plugin.secretFields?.includes(key),
            );

            if (isSecretField) {
              return (
                <div className={styles.field} key={key}>
                  <label className={styles.fieldLabel} htmlFor={`ws-secret-${key}`}>
                    <span>
                      {label}
                      {isRequired ? ' *' : ''}
                    </span>
                    {maskedSecret && (
                      <span className={styles.fieldHint}>Saved: {maskedSecret.maskedValue}</span>
                    )}
                  </label>
                  <Input
                    id={`ws-secret-${key}`}
                    type="password"
                    value={secrets[key] ?? ''}
                    onChange={(e) =>
                      setSecrets((prev) => ({ ...prev, [key]: e.target.value }))
                    }
                    placeholder={
                      maskedSecret
                        ? 'Leave blank to keep existing secret'
                        : prop['x-placeholder'] || 'Enter secret…'
                    }
                  />
                  {prop.description && <span className={styles.fieldHint}>{prop.description}</span>}
                </div>
              );
            }

            if (prop['x-widget'] === 'bot-picker') {
              return (
                <div className={styles.field} key={key}>
                  <label className={styles.fieldLabel} htmlFor={`ws-field-${key}`}>
                    {label}
                  </label>
                  <select
                    id={`ws-field-${key}`}
                    className={styles.select}
                    value={String(config[key] ?? botId ?? '')}
                    onChange={(e) => {
                      setConfig((prev) => ({ ...prev, [key]: e.target.value }));
                      setBotId(e.target.value);
                    }}
                  >
                    <option value="">Select an agent…</option>
                    {agents.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.name}
                      </option>
                    ))}
                  </select>
                  {prop.description && <span className={styles.fieldHint}>{prop.description}</span>}
                </div>
              );
            }

            if (prop.type === 'boolean') {
              const checked = Boolean(config[key]);
              return (
                <label className={styles.checkboxRow} key={key}>
                  <span>
                    <span className={styles.fieldLabel}>{label}</span>
                    {prop.description && (
                      <span className={styles.fieldHint}>{prop.description}</span>
                    )}
                  </span>
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={(e) =>
                      setConfig((prev) => ({ ...prev, [key]: e.target.checked }))
                    }
                  />
                </label>
              );
            }

            if (Array.isArray(prop.enum) && prop.enum.length > 0) {
              return (
                <div className={styles.field} key={key}>
                  <label className={styles.fieldLabel} htmlFor={`ws-field-${key}`}>
                    {label}
                  </label>
                  <select
                    id={`ws-field-${key}`}
                    className={styles.select}
                    value={String(config[key] ?? '')}
                    onChange={(e) =>
                      setConfig((prev) => ({ ...prev, [key]: e.target.value }))
                    }
                  >
                    {prop.enum.map((opt) => (
                      <option key={String(opt)} value={String(opt)}>
                        {String(opt)}
                      </option>
                    ))}
                  </select>
                  {prop.description && <span className={styles.fieldHint}>{prop.description}</span>}
                </div>
              );
            }

            const value =
              key === 'endpointUrl'
                ? endpointUrl
                : String(config[key] ?? '');

            return (
              <div className={styles.field} key={key}>
                <label className={styles.fieldLabel} htmlFor={`ws-field-${key}`}>
                  {label}
                  {isRequired ? ' *' : ''}
                </label>
                <Input
                  id={`ws-field-${key}`}
                  value={value}
                  onChange={(e) => {
                    const v = e.target.value;
                    if (key === 'endpointUrl') setEndpointUrl(v);
                    setConfig((prev) => ({ ...prev, [key]: v }));
                  }}
                  placeholder={prop['x-placeholder'] || prop.description || ''}
                />
                {prop.description && <span className={styles.fieldHint}>{prop.description}</span>}
              </div>
            );
          })}
        </div>

        {error && (
          <div className={styles.statusBanner} data-tone="error">
            {error}
          </div>
        )}
        {feedback && (
          <div className={styles.statusBanner} data-tone="success">
            {feedback}
          </div>
        )}

        <div className={styles.actionsRow}>
          <Button variant="primary" disabled={saving} onClick={() => void handleSave()}>
            {saving ? 'Saving…' : installation ? 'Save changes' : 'Install'}
          </Button>
          {installation && (
            <Button
              disabled={testing}
              onClick={() => void handleTest()}
            >
              <PlugIcon size={14} />
              {testing
                ? 'Testing…'
                : plugin.kind === 'remote-bot'
                  ? 'Send Test Ping'
                  : 'Preflight Check'}
            </Button>
          )}
          {installation && plugin.kind === 'remote-bot' && (
            <Button
              variant="quiet"
              disabled={rotating}
              onClick={() => void handleRotateSecret()}
            >
              <ArrowClockwiseIcon size={14} />
              {rotating ? 'Rotating…' : 'Rotate Secret'}
            </Button>
          )}
          {installation && (
            <Button
              variant="quiet"
              disabled={deleting}
              onClick={() => void handleDelete()}
            >
              <TrashIcon size={14} />
              {deleting ? 'Removing…' : 'Uninstall'}
            </Button>
          )}
        </div>

        {testResult && plugin.kind !== 'remote-bot' && (
          <div
            className={styles.statusBanner}
            data-tone={testResult.ok ? 'success' : 'error'}
          >
            {testResult.message || (testResult.ok ? 'Preflight check passed.' : 'Preflight failed.')}
          </div>
        )}
          </>
        ) : (
          <>
            <div className={styles.healthCard}>
              <div className={styles.healthMeta}>
                <span className={styles.fieldLabel}>Webhook Endpoint Health</span>
                <span className={styles.healthUrl} title={installation.endpointUrl || undefined}>
                  {installation.endpointUrl || 'No endpoint URL configured'}
                </span>
              </div>
              <Button
                variant="primary"
                size="sm"
                disabled={testing}
                onClick={() => void handleTest()}
              >
                <PlugIcon size={14} />
                {testing ? 'Testing…' : 'Send Test Ping'}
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

            <div className={styles.section}>
              <div className={styles.sectionHeaderRow}>
                <h4 className={styles.sectionTitle}>Delivery Inspector</h4>
                <Button variant="quiet" size="xs" onClick={() => void loadDeliveries()}>
                  Refresh
                </Button>
              </div>
              {deliveries.length === 0 ? (
                <span className={styles.fieldHint}>
                  No webhook deliveries yet. Click &ldquo;Send Test Ping&rdquo; to verify your endpoint.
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
        )}
      </div>
    </aside>
  );
}
