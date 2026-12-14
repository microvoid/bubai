import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ArrowClockwiseIcon,
  ArrowUpRightIcon,
  PlusIcon,
  TrashIcon,
  XIcon,
} from '../../design-system/icons';
import { Badge } from '../../design-system/ui/Badge';
import { Button } from '../../design-system/ui/Button';
import { IconButton } from '../../design-system/ui/IconButton';
import { Input } from '../../design-system/ui/Input';
import { PanelHeader } from '../../design-system/ui/PanelHeader';
import { Select } from '../../design-system/ui/Select';
import { Switch } from '../../design-system/ui/Switch';
import { Tabs } from '../../design-system/ui/Tabs';
import { writeClipboardText } from '../../shared/clipboard';
import type { Participant } from '../messages/types';
import { getWorkshopKindAdapter, type WorkshopAdapterContext } from './adapters';
import type {
  IssuedCredentials,
  WorkshopDeliveryLog,
  WorkshopInstallation,
  WorkshopPluginManifest,
  WorkshopSchemaProperty,
  WorkshopTestResult,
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

type InspectorTab = 'overview' | 'config' | 'diagnostics';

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
    if (prop['x-widget'] === 'bot-picker') {
      const cfgBot =
        installation && typeof installation.config[key] === 'string'
          ? installation.config[key].trim()
          : '';
      config[key] = cfgBot || installation?.botId || '';
    } else if (installation && key in installation.config) {
      config[key] = installation.config[key];
    } else if (prop.default !== undefined) {
      config[key] = prop.default;
    } else if (prop.type === 'boolean') {
      config[key] = false;
    } else {
      config[key] = '';
    }
  }
  const defaultDisplayName =
    typeof config.displayName === 'string' && config.displayName.trim()
      ? config.displayName
      : plugin.name;

  return {
    name: installation?.name ?? defaultDisplayName,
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
  pluginInstallations = [],
  agents,
  embeddedTab,
  onTryAgent,
  onSelectInstallation,
  onInstallAnother,
  onClose,
  onChanged,
}: {
  serverHttp: string;
  plugin: WorkshopPluginManifest;
  installation: WorkshopInstallation | null;
  pluginInstallations?: readonly WorkshopInstallation[];
  agents: readonly Participant[];
  /** When set, renders the config or diagnostics body directly without drawer chrome. */
  embeddedTab?: 'config' | 'diagnostics';
  onTryAgent?: (agent: Participant, draftPrompt?: string) => void;
  onSelectInstallation?: (installationId: string) => void;
  onInstallAnother?: () => void;
  onClose: () => void;
  onChanged: (nextInstallation: WorkshopInstallation | null) => void;
}) {
  const { t } = useTranslation('agents');
  const adapter = useMemo(() => getWorkshopKindAdapter(plugin.kind), [plugin.kind]);
  const initial = useMemo(
    () => buildInitialValues(plugin, installation),
    [plugin, installation],
  );

  const [drawerTab, setDrawerTab] = useState<InspectorTab>('overview');
  const [wizardStep, setWizardStep] = useState<1 | 2>(1);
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
      setWizardStep(2);
      setDrawerTab('overview');
    }

    setName(initial.name);
    setConfig(initial.config);
    setSecrets({});
    setBotId(initial.botId);
    setEndpointUrl(initial.endpointUrl);

    if (!isSameTarget && !isJustCreated) {
      setDrawerTab('overview');
      setWizardStep(1);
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

  const copyText = useCallback((key: string, value: string) => {
    void writeClipboardText(value);
    setCopiedKey(key);
    window.setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 1500);
  }, []);

  const schemaProps = useMemo(
    () => Object.entries(plugin.configSchema?.properties ?? {}),
    [plugin.configSchema],
  );
  const schemaPropKeys = useMemo(() => schemaProps.map(([k]) => k), [schemaProps]);
  const hasDisplayNameProp = schemaPropKeys.includes('displayName');
  const displayNameSchemaProp = plugin.configSchema?.properties?.displayName;

  const requiredSet = useMemo(
    () => new Set(plugin.configSchema?.required ?? []),
    [plugin.configSchema],
  );

  // Deduplicate displayName: it is bound directly to the single top Name input
  const { basicProps, advancedProps } = useMemo(() => {
    const basic: Array<[string, WorkshopSchemaProperty]> = [];
    const advanced: Array<[string, WorkshopSchemaProperty]> = [];
    for (const entry of schemaProps) {
      if (entry[0] === 'displayName') continue;
      if (entry[1]['x-group'] === 'advanced') {
        advanced.push(entry);
      } else {
        basic.push(entry);
      }
    }
    return { basicProps: basic, advancedProps: advanced };
  }, [schemaProps]);

  const resolvedStatus = useMemo(
    () =>
      installation
        ? adapter.resolveStatus(installation, plugin, agents, { deliveries })
        : null,
    [adapter, installation, plugin, agents, deliveries],
  );

  useEffect(() => {
    if (wizardStep === 2 && installation && resolvedStatus?.state === 'active') {
      setWizardStep(1);
      setDrawerTab('overview');
      setFeedback('Connected and ready to use.');
    }
  }, [wizardStep, installation, resolvedStatus?.state]);

  const handleSave = async () => {
    setError(null);
    setFeedback(null);
    setSaving(true);
    try {
      const cleanedSecrets: Record<string, string> = {};
      for (const [k, v] of Object.entries(secrets)) {
        if (v.trim()) cleanedSecrets[k] = v.trim();
      }
      const trimmedName = name.trim() || plugin.name;
      const nextConfig = { ...config };
      if (hasDisplayNameProp) {
        nextConfig.displayName = trimmedName;
      }
      if (endpointUrl.trim() && schemaPropKeys.includes('endpointUrl')) {
        nextConfig.endpointUrl = endpointUrl.trim();
      }

      if (installation) {
        const res = await updateWorkshopInstallation(serverHttp, installation.id, {
          name: trimmedName,
          config: nextConfig,
          secrets: Object.keys(cleanedSecrets).length > 0 ? cleanedSecrets : undefined,
          endpointUrl: endpointUrl.trim() || null,
        });
        setSecrets({});
        setFeedback('Changes saved.');
        onChanged(res.installation);
      } else {
        const resolvedTransportMode =
          plugin.id === 'bub.feishu-bridge' &&
          nextConfig.connectionMode === 'long_connection'
            ? 'feishu_ws'
            : adapter.resolveTransportMode(plugin);
        const res = await createWorkshopInstallation(serverHttp, {
          pluginId: plugin.id,
          name: trimmedName,
          config: nextConfig,
          secrets: Object.keys(cleanedSecrets).length > 0 ? cleanedSecrets : undefined,
          botId: botId || undefined,
          endpointUrl: endpointUrl.trim() || undefined,
          transportMode: resolvedTransportMode,
        });
        setSecrets({});
        justCreatedIdRef.current = res.installation.id;
        setIssuedCredentials(res.issuedCredentials ?? null);
        setWizardStep(2);
        onChanged(res.installation);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save installation');
    } finally {
      setSaving(false);
    }
  };

  const handleTest = useCallback(async () => {
    if (!installation) return;
    setError(null);
    setTesting(true);
    try {
      const res = await testWorkshopInstallation(serverHttp, installation.id);
      setTestResult(res);
      if (res.runtimeConnection) {
        onChanged({
          ...installation,
          runtimeConnection: res.runtimeConnection,
          lastTestedAt: new Date().toISOString(),
          status: res.ok ? 'active' : 'degraded',
        });
      }
      await loadDeliveries();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Connectivity test failed');
    } finally {
      setTesting(false);
    }
  }, [installation, serverHttp, loadDeliveries, onChanged]);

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
      setDrawerTab('overview');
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

  const adapterCtx: WorkshopAdapterContext | null =
    installation && resolvedStatus
      ? {
          serverHttp,
          plugin,
          installation,
          agents,
          status: resolvedStatus,
          issuedCredentials,
          testResult,
          testing,
          deliveries,
          copiedKey,
          copyText,
          onTest: () => void handleTest(),
          onRefreshDeliveries: () => void loadDeliveries(),
          onTryAgent,
        }
      : null;

  const primaryAction = adapterCtx ? adapter.getPrimaryAction(adapterCtx) : null;
  const diagnosticsCount = installation
    ? adapter.getDiagnosticsCount?.({ deliveries, plugin }) ?? null
    : null;
  const examples = plugin.onboarding?.examples ?? [];

  const renderSchemaField = ([key, prop]: [string, WorkshopSchemaProperty]) => {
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
        <div
          className={styles.field}
          key={key}
          data-testid={`workshop-field-${key}`}
        >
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
        <div key={key} data-testid={`workshop-field-${key}`}>
          <Select
            variant="field"
            id={`ws-field-${key}`}
            label={label}
            description={prop.description}
            placeholder="Select an agent…"
            value={
              typeof config[key] === 'string' && config[key].trim()
                ? config[key]
                : botId
            }
            groups={[
              {
                label: '',
                options: agents.map((a) => ({ value: a.id, label: a.name })),
              },
            ]}
            onValueChange={(next) => {
              setConfig((prev) => ({ ...prev, [key]: next }));
              setBotId(next);
            }}
          />
        </div>
      );
    }

    if (prop.type === 'boolean') {
      const checked = Boolean(config[key]);
      return (
        <div
          className={styles.checkboxRow}
          key={key}
          data-testid={`workshop-field-${key}`}
        >
          <span>
            <span className={styles.fieldLabel}>{label}</span>
            {prop.description && (
              <span className={styles.fieldHint}>{prop.description}</span>
            )}
          </span>
          <Switch
            aria-label={label}
            checked={checked}
            onCheckedChange={(next) =>
              setConfig((prev) => ({ ...prev, [key]: next }))
            }
          />
        </div>
      );
    }

    if (Array.isArray(prop.enum) && prop.enum.length > 0) {
      return (
        <div key={key} data-testid={`workshop-field-${key}`}>
          <Select
            variant="field"
            id={`ws-field-${key}`}
            label={label}
            description={prop.description}
            value={String(config[key] ?? '')}
            groups={[
              {
                label: '',
                options: prop.enum.map((opt) => ({
                  value: String(opt),
                  label: prop['x-enum-labels']?.[String(opt)] ?? String(opt),
                })),
              },
            ]}
            onValueChange={(next) =>
              setConfig((prev) => ({ ...prev, [key]: next }))
            }
          />
        </div>
      );
    }

    if (prop.type === 'integer' || prop.type === 'number') {
      const numericValue =
        config[key] === undefined || config[key] === null ? '' : String(config[key]);
      return (
        <div
          className={styles.field}
          key={key}
          data-testid={`workshop-field-${key}`}
        >
          <label className={styles.fieldLabel} htmlFor={`ws-field-${key}`}>
            {label}
            {isRequired ? ' *' : ''}
          </label>
          <Input
            id={`ws-field-${key}`}
            type="number"
            inputMode="numeric"
            step={prop.type === 'integer' ? 1 : 'any'}
            min={prop.minimum ?? (prop.type === 'integer' ? 0 : undefined)}
            max={prop.maximum}
            value={numericValue}
            onChange={(e) => {
              const raw = e.target.value;
              if (raw === '') {
                setConfig((prev) => ({ ...prev, [key]: undefined }));
                return;
              }
              const parsed =
                prop.type === 'integer' ? Number.parseInt(raw, 10) : Number(raw);
              if (Number.isFinite(parsed)) {
                setConfig((prev) => ({ ...prev, [key]: parsed }));
              }
            }}
            placeholder={prop['x-placeholder'] || prop.placeholder || prop.description || ''}
          />
          {prop.description && <span className={styles.fieldHint}>{prop.description}</span>}
        </div>
      );
    }

    const value = key === 'endpointUrl' ? endpointUrl : String(config[key] ?? '');

    return (
      <div
        className={styles.field}
        key={key}
        data-testid={`workshop-field-${key}`}
      >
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
          placeholder={prop['x-placeholder'] || prop.placeholder || prop.description || ''}
        />
        {prop.description && <span className={styles.fieldHint}>{prop.description}</span>}
      </div>
    );
  };

  const renderConfigFields = (collapseAdvanced: boolean) => (
    <div className={styles.section}>
      <div className={styles.field}>
        <label className={styles.fieldLabel} htmlFor="ws-field-name">
          {displayNameSchemaProp?.title || 'Display Name'}
          {hasDisplayNameProp && requiredSet.has('displayName') ? ' *' : ''}
        </label>
        <Input
          id="ws-field-name"
          value={name}
          onChange={(e) => {
            const v = e.target.value;
            setName(v);
            if (hasDisplayNameProp) {
              setConfig((prev) => ({ ...prev, displayName: v }));
            }
          }}
          placeholder={plugin.name}
        />
      </div>

      {adapter.requiresEndpointField?.(plugin, schemaPropKeys) && (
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

      {basicProps.map(renderSchemaField)}

      {advancedProps.length > 0 &&
        (collapseAdvanced ? (
          <details className={styles.advancedDisclosure}>
            <summary className={styles.advancedSummary}>
              Advanced settings ({advancedProps.length})
            </summary>
            <div className={styles.advancedBody}>
              {advancedProps.map(renderSchemaField)}
            </div>
          </details>
        ) : (
          advancedProps.map(renderSchemaField)
        ))}
    </div>
  );

  const isInstallWizardStep1 = !installation;
  const isInstallWizardStep2 = Boolean(installation && wizardStep === 2);

  const panelTitle = isInstallWizardStep1
    ? `Install · ${plugin.name}`
    : isInstallWizardStep2
      ? `Activate · ${installation!.name}`
      : installation!.name;

  if (embeddedTab && installation && adapterCtx && resolvedStatus) {
    return (
      <div className={styles.embeddedBody} data-workshop-embedded-tab={embeddedTab}>
        {embeddedTab === 'config' && (
          <>
            {issuedCredentials?.signingSecret && adapter.renderActivation(adapterCtx)}

            {/* Group 1: Basic & connection */}
            <section
              className={styles.configGroup}
              data-testid="workshop-config-basic"
            >
              <div className={styles.configGroupHeader}>
                <h3 className={styles.configGroupTitle}>
                  {t('agents:workshop.config.basicSectionTitle')}
                </h3>
                <p className={styles.configGroupDesc}>
                  {t('agents:workshop.config.basicSectionDescription')}
                </p>
              </div>

              <div className={styles.field}>
                <label className={styles.fieldLabel} htmlFor="ws-field-name">
                  {displayNameSchemaProp?.title || 'Display Name'}
                  {hasDisplayNameProp && requiredSet.has('displayName') ? ' *' : ''}
                </label>
                <Input
                  id="ws-field-name"
                  value={name}
                  onChange={(e) => {
                    const v = e.target.value;
                    setName(v);
                    if (hasDisplayNameProp) {
                      setConfig((prev) => ({ ...prev, displayName: v }));
                    }
                  }}
                  placeholder={plugin.name}
                />
              </div>

              {adapter.requiresEndpointField?.(plugin, schemaPropKeys) && (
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

              {basicProps.map(renderSchemaField)}
            </section>

            {/* Group 2: Instance default policy */}
            {advancedProps.length > 0 && (
              <section
                className={styles.configGroup}
                data-testid="workshop-config-defaults"
              >
                <div className={styles.configGroupHeader}>
                  <h3 className={styles.configGroupTitle}>
                    {t('agents:workshop.config.defaultsSectionTitle')}
                  </h3>
                  <p className={styles.configGroupDesc}>
                    {t('agents:workshop.config.defaultsSectionDescription')}
                  </p>
                </div>

                {advancedProps.map(renderSchemaField)}
              </section>
            )}

            <div className={styles.configSaveBar}>
              {error && (
                <div className={styles.statusBanner} data-tone="error" role="alert">
                  {error}
                </div>
              )}
              {feedback && (
                <div className={styles.statusBanner} data-tone="success" role="status">
                  {feedback}
                </div>
              )}

              <div className={styles.actionsRow}>
                <Button variant="primary" disabled={saving} onClick={() => void handleSave()}>
                  {saving
                    ? t('agents:workshop.config.saving')
                    : t('agents:workshop.config.saveChanges')}
                </Button>
              </div>
            </div>

            {/* Group 3: Danger zone (separated at bottom with hairline) */}
            <section
              className={styles.dangerSection}
              data-testid="workshop-config-danger"
            >
              <div className={styles.configGroupHeader}>
                <h3 className={styles.dangerTitle}>
                  {t('agents:workshop.config.dangerSectionTitle')}
                </h3>
                <p className={styles.configGroupDesc}>
                  {t('agents:workshop.config.dangerSectionDescription')}
                </p>
              </div>

              <div className={styles.dangerList}>
                {adapter.supportsSecretRotation && (
                  <div className={styles.dangerRow}>
                    <div className={styles.dangerRowMeta}>
                      <span className={styles.dangerRowTitle}>
                        {t('agents:workshop.config.rotateSecret')}
                      </span>
                      <span className={styles.dangerRowHint}>
                        {t('agents:workshop.config.rotateSecretHint')}
                      </span>
                    </div>
                    <Button
                      variant="outline-subtle"
                      size="sm"
                      disabled={rotating}
                      onClick={() => void handleRotateSecret()}
                    >
                      <ArrowClockwiseIcon size={14} aria-hidden="true" />
                      {rotating
                        ? t('agents:workshop.config.rotating')
                        : t('agents:workshop.config.rotateSecret')}
                    </Button>
                  </div>
                )}

                <div className={styles.dangerRow}>
                  <div className={styles.dangerRowMeta}>
                    <span className={styles.dangerRowTitle}>
                      {t('agents:workshop.config.uninstall')}
                    </span>
                    <span className={styles.dangerRowHint}>
                      {t('agents:workshop.config.uninstallHint')}
                    </span>
                  </div>
                  <Button
                    variant="destructive"
                    size="sm"
                    disabled={deleting}
                    onClick={() => void handleDelete()}
                  >
                    <TrashIcon size={14} aria-hidden="true" />
                    {deleting
                      ? t('agents:workshop.config.removing')
                      : t('agents:workshop.config.uninstall')}
                  </Button>
                </div>
              </div>
            </section>
          </>
        )}

        {embeddedTab === 'diagnostics' && (
          <>
            {((!(
              installation.transportMode === 'feishu_ws' ||
              (installation.pluginId === 'bub.feishu-bridge' &&
                installation.config?.connectionMode === 'long_connection')
            ) &&
              resolvedStatus.state !== 'active') ||
              issuedCredentials?.signingSecret) &&
              adapter.renderActivation(adapterCtx)}
            {adapter.renderDiagnostics(adapterCtx)}
            {error && (
              <div className={styles.statusBanner} data-tone="error" role="alert">
                {error}
              </div>
            )}
          </>
        )}
      </div>
    );
  }

  return (
    <aside className={styles.drawer} aria-label={`${plugin.name} inspector`}>
      <PanelHeader
        title={panelTitle}
        actions={
          <div className={styles.drawerHeaderActions}>
            {(isInstallWizardStep1 || isInstallWizardStep2) && (
              <span className={styles.wizardStepBadge}>
                {isInstallWizardStep1 ? '1 / 2' : '2 / 2'}
              </span>
            )}
            {installation && !isInstallWizardStep2 && onInstallAnother && (
              <IconButton
                aria-label="Add another instance"
                title="Add another instance"
                icon={<PlusIcon size={15} />}
                onClick={onInstallAnother}
              />
            )}
            <IconButton
              aria-label="Close panel"
              title="Close"
              icon={<XIcon size={16} />}
              onClick={onClose}
            />
          </div>
        }
      />

      {installation && !isInstallWizardStep2 && (
        <div className={styles.drawerTabs}>
          <Tabs
            variant="segmented"
            size="sm"
            fitContent
            label="Installation inspector"
            value={drawerTab}
            onValueChange={setDrawerTab}
            items={[
              { value: 'overview', label: 'Overview' },
              { value: 'config', label: 'Config' },
              {
                value: 'diagnostics',
                label: 'Diagnostics',
                trailing:
                  diagnosticsCount !== null ? (
                    <span className={styles.segmentCount}>{diagnosticsCount}</span>
                  ) : undefined,
              },
            ]}
          />
        </div>
      )}

      {installation && !isInstallWizardStep2 && pluginInstallations.length > 1 && onSelectInstallation && (
        <div className={styles.instanceBar}>
          <span className={styles.fieldHint}>
            Instance ({pluginInstallations.length})
          </span>
          <Select
            variant="compact"
            size="sm"
            id="ws-instance-switcher"
            label={`Instance (${pluginInstallations.length})`}
            value={installation.id}
            groups={[
              {
                label: '',
                options: pluginInstallations.map((item) => ({
                  value: item.id,
                  label: item.name,
                })),
              },
            ]}
            onValueChange={onSelectInstallation}
          />
        </div>
      )}

      <div className={styles.drawerBody}>
        {/* Mode A: Uninstalled — Step 1 Config Wizard */}
        {isInstallWizardStep1 && (
          <>
            <div className={styles.hero}>
              <WorkshopPluginGlyph
                icon={plugin.icon}
                kind={plugin.kind}
                category={plugin.category}
              />
              <div className={styles.heroMeta}>
                <h3 className={styles.heroTitle}>{plugin.name}</h3>
                <p className={styles.heroSub}>{plugin.description || plugin.tagline}</p>
                <div className={styles.heroBadges}>
                  <Badge tone="neutral">{adapter.kindLabel}</Badge>
                  <Badge tone="neutral">v{plugin.version}</Badge>
                </div>
              </div>
            </div>

            {renderConfigFields(true)}

            {error && (
              <div className={styles.statusBanner} data-tone="error" role="alert">
                {error}
              </div>
            )}

            <div className={styles.actionsRow}>
              <Button variant="primary" disabled={saving} onClick={() => void handleSave()}>
                {saving ? 'Creating…' : 'Save & continue →'}
              </Button>
            </div>
          </>
        )}

        {/* Mode B: Just Created — Step 2 Activation Wizard */}
        {isInstallWizardStep2 && adapterCtx && resolvedStatus && (
          <>
            <div className={styles.overviewStatusRow}>
              <span className={styles.statusDot} data-state={resolvedStatus.state}>
                {resolvedStatus.label}
              </span>
              <span className={styles.segmentCount}>v{plugin.version}</span>
            </div>

            {adapter.renderActivation(adapterCtx)}

            {error && (
              <div className={styles.statusBanner} data-tone="error" role="alert">
                {error}
              </div>
            )}

            <div className={styles.actionsRow}>
              <Button
                variant="quiet"
                onClick={() => {
                  setWizardStep(1);
                  setDrawerTab('overview');
                }}
              >
                Finish later
              </Button>
            </div>
          </>
        )}

        {/* Mode C: Installed — 3-Tab Inspector */}
        {installation && !isInstallWizardStep2 && adapterCtx && resolvedStatus && (
          <>
            {drawerTab === 'overview' && (
              <>
                <div className={styles.hero}>
                  <WorkshopPluginGlyph
                    icon={plugin.icon}
                    kind={plugin.kind}
                    category={plugin.category}
                  />
                  <div className={styles.heroMeta}>
                    <h3 className={styles.heroTitle}>{installation.name}</h3>
                    <p className={styles.heroSub}>{plugin.tagline}</p>
                  </div>
                </div>

                <div className={styles.overviewStatusRow}>
                  <span className={styles.statusDot} data-state={resolvedStatus.state}>
                    {resolvedStatus.label}
                  </span>
                  {resolvedStatus.detail && (
                    <span className={styles.overviewDetail}>{resolvedStatus.detail}</span>
                  )}
                  <span className={styles.segmentCount}>v{plugin.version}</span>
                </div>

                {(resolvedStatus.state !== 'active' || issuedCredentials?.signingSecret) &&
                  adapter.renderActivation(adapterCtx)}

                {resolvedStatus.state === 'active' && primaryAction && (
                  <div className={styles.actionsRow}>
                    <Button
                      variant="primary"
                      disabled={primaryAction.disabled}
                      onClick={primaryAction.onClick}
                    >
                      {primaryAction.icon}
                      {primaryAction.label}
                    </Button>
                  </div>
                )}

                {examples.length > 0 && (
                  <div className={styles.section}>
                    <h4 className={styles.sectionTitle}>Try saying</h4>
                    <div className={styles.exampleList}>
                      {examples.map((ex, idx) => {
                        const canTry =
                          resolvedStatus.state === 'active' &&
                          Boolean(resolvedStatus.matchedAgent) &&
                          Boolean(onTryAgent);
                        return (
                          <button
                            key={idx}
                            type="button"
                            className={styles.exampleRow}
                            disabled={!canTry}
                            title={canTry ? ex.prompt : 'Connect this plugin first to try'}
                            onClick={() => {
                              if (resolvedStatus.matchedAgent && onTryAgent) {
                                onTryAgent(resolvedStatus.matchedAgent, ex.prompt);
                              }
                            }}
                          >
                            <span className={styles.exampleLabel}>{ex.label}</span>
                            <ArrowUpRightIcon size={14} />
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                {error && (
                  <div className={styles.statusBanner} data-tone="error" role="alert">
                    {error}
                  </div>
                )}
                {feedback && (
                  <div className={styles.statusBanner} data-tone="success" role="status">
                    {feedback}
                  </div>
                )}
              </>
            )}

            {drawerTab === 'config' && (
              <>
                {renderConfigFields(false)}

                {error && (
                  <div className={styles.statusBanner} data-tone="error" role="alert">
                    {error}
                  </div>
                )}
                {feedback && (
                  <div className={styles.statusBanner} data-tone="success" role="status">
                    {feedback}
                  </div>
                )}

                <div className={styles.actionsRow}>
                  <Button variant="primary" disabled={saving} onClick={() => void handleSave()}>
                    {saving ? 'Saving…' : 'Save changes'}
                  </Button>
                  {adapter.supportsSecretRotation && (
                    <Button
                      variant="quiet"
                      disabled={rotating}
                      onClick={() => void handleRotateSecret()}
                    >
                      <ArrowClockwiseIcon size={14} />
                      {rotating ? 'Rotating…' : 'Rotate secret'}
                    </Button>
                  )}
                  <Button
                    variant="quiet"
                    disabled={deleting}
                    onClick={() => void handleDelete()}
                  >
                    <TrashIcon size={14} />
                    {deleting ? 'Removing…' : 'Uninstall'}
                  </Button>
                </div>
              </>
            )}

            {drawerTab === 'diagnostics' && (
              <>
                {adapter.renderDiagnostics(adapterCtx)}
                {error && (
                  <div className={styles.statusBanner} data-tone="error" role="alert">
                    {error}
                  </div>
                )}
              </>
            )}
          </>
        )}
      </div>
    </aside>
  );
}
