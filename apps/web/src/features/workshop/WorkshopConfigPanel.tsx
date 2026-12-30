import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ArrowClockwiseIcon,
  ArrowUpRightIcon,
  CaretRightIcon,
  PlusIcon,
  TrashIcon,
  XIcon,
} from '../../design-system/icons';
import { AlertDialog } from '../../design-system/ui/AlertDialog';
import { Badge } from '../../design-system/ui/Badge';
import { Button } from '../../design-system/ui/Button';
import { IconButton } from '../../design-system/ui/IconButton';
import { Input } from '../../design-system/ui/Input';
import { PanelHeader } from '../../design-system/ui/PanelHeader';
import { PreferenceRow } from '../../design-system/ui/PreferenceRow';
import { Select } from '../../design-system/ui/Select';
import { SettingsGroup } from '../../design-system/ui/SettingsGroup';
import { Switch } from '../../design-system/ui/Switch';
import { SwitchPreferenceRow } from '../../design-system/ui/SwitchPreferenceRow';
import { Tabs } from '../../design-system/ui/Tabs';
import { writeClipboardText } from '../../shared/clipboard';
import type { Participant } from '../messages/types';
import {
  getWorkshopKindAdapter,
  resolveWorkshopAdapterLabels,
  type WorkshopAdapterContext,
} from './adapters';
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
import {
  areRequiredCredentialsConfigured,
  buildAdvancedLiveSummaryParts,
  buildCredentialsSummaryTokens,
  countCustomizedAdvancedFields,
  isWorkshopConfigDirty,
  isWorkshopFieldVisible,
  partitionEmbeddedConfigFields,
  supportsWorkshopSecretRotation,
} from './workshop-config-helpers';
import { WorkshopPluginGlyph } from './WorkshopPluginGlyph';
import { StaticServeConfigForm } from './StaticServeConfigForm';
import { TurnUsageConfigForm } from './TurnUsageConfigForm';
import { SiteConfigForm } from './sites/SiteConfigForm';
import styles from './WorkshopPage.module.css';

type InspectorTab = 'overview' | 'config' | 'diagnostics';

function buildInitialValues(
  plugin: WorkshopPluginManifest,
  installation: WorkshopInstallation | null,
  initialBotId?: string | null,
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
      config[key] = cfgBot || installation?.botId || (!installation && initialBotId ? initialBotId : '');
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
    botId: installation?.botId ?? (!installation && initialBotId ? initialBotId : ''),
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
  initialBotId,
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
  initialBotId?: string | null;
  /** When set, renders the config or diagnostics body directly without drawer chrome. */
  embeddedTab?: 'config' | 'diagnostics';
  onTryAgent?: (agent: Participant, draftPrompt?: string) => void;
  onSelectInstallation?: (installationId: string) => void;
  onInstallAnother?: () => void;
  onClose: () => void;
  onChanged: (nextInstallation: WorkshopInstallation | null) => void;
}) {
  const { t, i18n } = useTranslation('agents');
  const adapter = useMemo(() => getWorkshopKindAdapter(plugin.kind), [plugin.kind]);
  const adapterLabels = resolveWorkshopAdapterLabels(adapter);
  const initial = useMemo(
    () => buildInitialValues(plugin, installation, initialBotId),
    [plugin, installation, initialBotId],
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
  const [confirmUninstallOpen, setConfirmUninstallOpen] = useState(false);
  const [credentialsOpen, setCredentialsOpen] = useState(false);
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
      setWizardStep(adapter.skipActivationWizard ? 1 : 2);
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
  const schemaPropsMap = useMemo(
    () => plugin.configSchema?.properties ?? {},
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

  const {
    basicFields: embeddedBasicFields,
    credentialFields: embeddedCredentialFields,
    policyFields: embeddedPolicyFields,
    advancedFields: embeddedAdvancedFields,
  } = useMemo(() => partitionEmbeddedConfigFields(schemaProps), [schemaProps]);

  const credentialsConfigured = useMemo(
    () =>
      areRequiredCredentialsConfigured({
        credentialFields: embeddedCredentialFields,
        requiredKeys: requiredSet,
        config: initial.config,
        installation,
        secretFieldNames: plugin.secretFields,
      }),
    [embeddedCredentialFields, requiredSet, initial.config, installation, plugin.secretFields],
  );

  useEffect(() => {
    setCredentialsOpen(!credentialsConfigured);
  }, [plugin.id, installation?.id, credentialsConfigured]);

  const visibleBasicProps = useMemo(
    () => basicProps.filter(([, prop]) => isWorkshopFieldVisible(prop, config, schemaPropsMap)),
    [basicProps, config, schemaPropsMap],
  );
  const visibleAdvancedProps = useMemo(
    () => advancedProps.filter(([, prop]) => isWorkshopFieldVisible(prop, config, schemaPropsMap)),
    [advancedProps, config, schemaPropsMap],
  );
  const visibleEmbeddedBasicFields = useMemo(
    () =>
      embeddedBasicFields.filter(([, prop]) =>
        isWorkshopFieldVisible(prop, config, schemaPropsMap),
      ),
    [embeddedBasicFields, config, schemaPropsMap],
  );
  const visibleEmbeddedCredentialFields = useMemo(
    () =>
      embeddedCredentialFields.filter(([, prop]) =>
        isWorkshopFieldVisible(prop, config, schemaPropsMap),
      ),
    [embeddedCredentialFields, config, schemaPropsMap],
  );
  const visibleEmbeddedPolicyFields = useMemo(
    () =>
      embeddedPolicyFields.filter(([, prop]) =>
        isWorkshopFieldVisible(prop, config, schemaPropsMap),
      ),
    [embeddedPolicyFields, config, schemaPropsMap],
  );
  const visibleEmbeddedAdvancedFields = useMemo(
    () =>
      embeddedAdvancedFields.filter(([, prop]) =>
        isWorkshopFieldVisible(prop, config, schemaPropsMap),
      ),
    [embeddedAdvancedFields, config, schemaPropsMap],
  );

  const credentialsSummaryTokens = useMemo(
    () =>
      buildCredentialsSummaryTokens({
        config,
        installation,
        schemaProps: schemaPropsMap,
        labels: {
          longConnection: t('agents:workshop.config.credentialsModeWs'),
          webhook: t('agents:workshop.config.credentialsModeWebhook'),
          notConfigured: t('agents:workshop.config.credentialsUnconfigured'),
        },
      }),
    [config, installation, schemaPropsMap, t],
  );

  const advancedLiveSummary = useMemo(
    () =>
      buildAdvancedLiveSummaryParts({
        config,
        schemaProps: schemaPropsMap,
        labels: {
          historyCount: (count) =>
            t('agents:workshop.config.advancedHistoryCount', { count }),
          historyOff: t('agents:workshop.config.advancedHistoryOff'),
          reactionsOn: t('agents:workshop.config.advancedReactionsOn'),
          reactionsOff: t('agents:workshop.config.advancedReactionsOff'),
          channelLinked: t('agents:workshop.config.advancedChannelLinked'),
          ownerSet: t('agents:workshop.config.advancedOwnerSet'),
        },
      }),
    [config, schemaPropsMap, t],
  );

  const visibleKeySet = useMemo(() => {
    const keys = new Set<string>();
    for (const [key, prop] of schemaProps) {
      if (key === 'displayName') continue;
      if (isWorkshopFieldVisible(prop, config, schemaPropsMap)) {
        keys.add(key);
      }
    }
    return keys;
  }, [schemaProps, config, schemaPropsMap]);

  const customizedAdvancedCount = useMemo(
    () =>
      countCustomizedAdvancedFields(
        embeddedAdvancedFields,
        config,
        secrets,
        installation,
        schemaPropsMap,
        plugin.secretFields,
      ),
    [
      embeddedAdvancedFields,
      config,
      secrets,
      installation,
      schemaPropsMap,
      plugin.secretFields,
    ],
  );

  const isDirty = useMemo(
    () =>
      Boolean(installation) &&
      isWorkshopConfigDirty({
        initial,
        name,
        config,
        secrets,
        endpointUrl,
        schemaProps,
        visibleKeys: visibleKeySet,
        secretFieldNames: plugin.secretFields,
      }),
    [
      installation,
      initial,
      name,
      config,
      secrets,
      endpointUrl,
      schemaProps,
      visibleKeySet,
      plugin.secretFields,
    ],
  );

  const canRotateSecret = useMemo(
    () => supportsWorkshopSecretRotation(plugin, adapter.supportsSecretRotation),
    [plugin, adapter.supportsSecretRotation],
  );

  useEffect(() => {
    if (!feedback || isDirty) return;
    const timer = window.setTimeout(() => setFeedback(null), 3500);
    return () => window.clearTimeout(timer);
  }, [feedback, isDirty]);

  useEffect(() => {
    if (isDirty && feedback) {
      setFeedback(null);
    }
  }, [isDirty, feedback]);

  const handleDiscard = useCallback(() => {
    setName(initial.name);
    setConfig(initial.config);
    setSecrets({});
    setBotId(initial.botId);
    setEndpointUrl(initial.endpointUrl);
    setError(null);
    setFeedback(null);
  }, [initial]);

  const resolvedStatus = useMemo(
    () =>
      installation
        ? adapter.resolveStatus(installation, plugin, agents, { deliveries })
        : null,
    [adapter, installation, plugin, agents, deliveries, i18n.language],
  );

  useEffect(() => {
    if (wizardStep === 2 && installation && resolvedStatus?.state === 'active') {
      setWizardStep(1);
      setDrawerTab('overview');
      setFeedback(
        t('agents:workshop.drawer.connectedReadyFeedback', 'Connected and ready to use.'),
      );
    }
  }, [wizardStep, installation, resolvedStatus?.state, t]);

  const handleSave = useCallback(async () => {
    setError(null);
    setFeedback(null);
    setSaving(true);
    try {
      const cleanedSecrets: Record<string, string> = {};
      for (const [k, v] of Object.entries(secrets)) {
        if (v.trim() && visibleKeySet.has(k)) cleanedSecrets[k] = v.trim();
      }
      const nextConfig = { ...config };
      const effectiveBotId =
        (typeof nextConfig.botId === 'string' && nextConfig.botId.trim()) || botId.trim();
      const allowsWorkspaceScope = plugin.spec?.scopeMode === 'workspace_or_bots';
      if (plugin.kind === 'bot-capability' && !allowsWorkspaceScope && !effectiveBotId) {
        setError(
          t(
            'agents:workshop.staticServe.form.botRequired',
            'Select a target bot before enabling this capability.',
          ),
        );
        return;
      }
      if (
        (plugin.id === 'bub.turn-usage' || plugin.id === 'bub.site') &&
        nextConfig.scope === 'selected_bots' &&
        (!Array.isArray(nextConfig.botIds) || nextConfig.botIds.length === 0)
      ) {
        setError(
          t(
            'agents:workshop.turnUsage.form.selectedBotsRequired',
            'Select at least one bot when scoping to selected bots.',
          ),
        );
        return;
      }
      const matchedAgent = effectiveBotId
        ? agents.find((a) => a.id === effectiveBotId)
        : undefined;
      const trimmedName =
        name.trim() ||
        (plugin.id === 'bub.static-serve' && matchedAgent
          ? `${matchedAgent.name} · ${plugin.name}`
          : plugin.id === 'bub.turn-usage'
            ? t('agents:workshop.turnUsage.title', 'Turn Usage')
            : plugin.id === 'bub.site'
              ? t('agents:workshop.site.title', 'Site Hosting')
              : plugin.name);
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
          ...(plugin.id === 'bub.static-serve'
            ? {
                transportMode:
                  nextConfig.mode === 'upstream_http' ? 'upstream_http' : 'gateway_tunnel',
              }
            : plugin.id === 'bub.turn-usage' || plugin.id === 'bub.site'
              ? { transportMode: 'workspace_plugin' as const }
              : {}),
        });
        setSecrets({});
        setFeedback(t('agents:workshop.config.changesSaved', 'Changes saved.'));
        onChanged(res.installation);
      } else {
        const resolvedTransportMode =
          plugin.id === 'bub.feishu-bridge' &&
          nextConfig.connectionMode === 'long_connection'
            ? 'feishu_ws'
            : plugin.id === 'bub.static-serve'
              ? nextConfig.mode === 'upstream_http'
                ? 'upstream_http'
                : 'gateway_tunnel'
              : plugin.id === 'bub.turn-usage' || plugin.id === 'bub.site'
                ? 'workspace_plugin'
                : adapter.resolveTransportMode(plugin);
        const res = await createWorkshopInstallation(serverHttp, {
          pluginId: plugin.id,
          name: trimmedName,
          config: nextConfig,
          secrets: Object.keys(cleanedSecrets).length > 0 ? cleanedSecrets : undefined,
          botId: effectiveBotId || undefined,
          endpointUrl: endpointUrl.trim() || undefined,
          transportMode: resolvedTransportMode,
        });
        setSecrets({});
        justCreatedIdRef.current = res.installation.id;
        setIssuedCredentials(res.issuedCredentials ?? null);
        if (adapter.skipActivationWizard) {
          setWizardStep(1);
          setDrawerTab('overview');
          setFeedback(
            plugin.id === 'bub.turn-usage'
              ? t('agents:workshop.turnUsage.enabledFeedback', 'Turn Usage enabled for workspace.')
              : plugin.id === 'bub.site'
                ? t('agents:workshop.site.enabledFeedback', 'Site Hosting enabled for workspace.')
                : t('agents:workshop.staticServe.enabledFeedback', 'Enabled and synced to bot.'),
          );
        } else {
          setWizardStep(2);
        }
        onChanged(res.installation);
      }
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : t('agents:workshop.drawer.saveFailed', 'Failed to save installation'),
      );
    } finally {
      setSaving(false);
    }
  }, [
    secrets,
    visibleKeySet,
    name,
    plugin,
    config,
    hasDisplayNameProp,
    endpointUrl,
    schemaPropKeys,
    installation,
    serverHttp,
    t,
    onChanged,
    adapter,
    botId,
  ]);

  useEffect(() => {
    if (embeddedTab !== 'config' || !isDirty || saving) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
        event.preventDefault();
        void handleSave();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [embeddedTab, isDirty, saving, handleSave]);

  const handleTest = useCallback(async () => {
    if (!installation) return;
    setError(null);
    setTesting(true);
    try {
      const res = await testWorkshopInstallation(serverHttp, installation.id);
      setTestResult(res);
      if (res.runtimeConnection || res.syncState !== undefined || res.recentLogs !== undefined) {
        const firstFailure = res.ok
          ? null
          : (res.checks?.find((c) => c.status === 'fail')?.detail ?? installation.lastError);
        onChanged({
          ...installation,
          ...(res.runtimeConnection ? { runtimeConnection: res.runtimeConnection } : {}),
          ...(res.syncState !== undefined || res.recentLogs !== undefined
            ? {
                staticServe: {
                  syncState: res.syncState ?? installation.staticServe?.syncState ?? null,
                  recentLogs: res.recentLogs ?? installation.staticServe?.recentLogs ?? [],
                  staticOrigin: installation.staticServe?.staticOrigin ?? null,
                  openBaseUrl: installation.staticServe?.openBaseUrl ?? null,
                },
              }
            : {}),
          lastTestedAt: new Date().toISOString(),
          lastError: firstFailure,
          status: res.ok ? 'active' : 'degraded',
        });
      }
      await loadDeliveries();
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : t('agents:workshop.drawer.testFailed', 'Connectivity test failed'),
      );
    } finally {
      setTesting(false);
    }
  }, [installation, serverHttp, loadDeliveries, onChanged, t]);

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
      setFeedback(
        t(
          'agents:workshop.drawer.secretRotatedFeedback',
          'Signing secret rotated. Copy and update your remote worker now.',
        ),
      );
      setDrawerTab('overview');
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : t('agents:workshop.drawer.rotateFailed', 'Failed to rotate secret'),
      );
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
      setConfirmUninstallOpen(false);
      onChanged(null);
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : t('agents:workshop.drawer.uninstallFailed', 'Failed to uninstall'),
      );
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
    ? adapter.getDiagnosticsCount?.({ deliveries, installation, plugin }) ?? null
    : null;
  const examples = plugin.onboarding?.examples ?? [];
  const isStaticServePlugin = plugin.id === 'bub.static-serve';
  const isTurnUsagePlugin = plugin.id === 'bub.turn-usage';
  const isSitePlugin = plugin.id === 'bub.site';

  const renderSchemaField = (
    [key, prop]: [string, WorkshopSchemaProperty],
    options: { grid?: boolean; preferenceRow?: boolean; compact?: boolean } = {},
  ) => {
    const label = prop.title || key;
    const isRequired = requiredSet.has(key);
    const maskedSecret = installation?.secrets.find((s) => s.key === key);
    const isSecretField = Boolean(
      prop['x-secret'] ||
        prop.format === 'password' ||
        plugin.secretFields?.includes(key),
    );
    const spanAttr = options.grid ? (prop['x-width'] === 'half' ? 'half' : 'full') : undefined;
    const monoAttr = prop['x-mono'] ? 'true' : undefined;
    const controlSize = options.compact ? 'sm' : 'md';

    if (isSecretField) {
      return (
        <div
          className={styles.field}
          key={key}
          data-testid={`workshop-field-${key}`}
          data-span={spanAttr}
          data-mono={monoAttr}
        >
          <label className={styles.fieldLabel} htmlFor={`ws-secret-${key}`}>
            <span>
              {label}
              {isRequired ? ' *' : ''}
            </span>
            {maskedSecret && (
              <span className={styles.secretSavedBadge}>
                {t('agents:workshop.config.secretSaved', {
                  value: maskedSecret.maskedValue,
                })}
              </span>
            )}
          </label>
          <Input
            id={`ws-secret-${key}`}
            controlSize={controlSize}
            type="password"
            value={secrets[key] ?? ''}
            onChange={(e) =>
              setSecrets((prev) => ({ ...prev, [key]: e.target.value }))
            }
            placeholder={
              maskedSecret
                ? t('agents:workshop.config.secretKeepPlaceholder')
                : prop['x-placeholder'] || t('agents:workshop.config.secretEnterPlaceholder')
            }
          />
          {prop.description && <span className={styles.fieldHint}>{prop.description}</span>}
        </div>
      );
    }

    if (prop['x-widget'] === 'bot-picker') {
      const botValue =
        typeof config[key] === 'string' && config[key].trim()
          ? config[key]
          : botId;
      const botGroups = [
        {
          label: '',
          options: agents.map((a) => ({ value: a.id, label: a.name })),
        },
      ];
      if (options.preferenceRow) {
        return (
          <div key={key} data-testid={`workshop-field-${key}`}>
            <Select
              variant="preference"
              align="end"
              id={`ws-field-${key}`}
              label={label}
              description={prop.description}
              placeholder={t('agents:workshop.config.selectAgentPlaceholder')}
              value={botValue}
              groups={botGroups}
              onValueChange={(next) => {
                setConfig((prev) => ({ ...prev, [key]: next }));
                setBotId(next);
              }}
            />
          </div>
        );
      }
      return (
        <div
          key={key}
          className={styles.fieldControlWrap}
          data-testid={`workshop-field-${key}`}
          data-span={spanAttr}
        >
          <Select
            variant="field"
            id={`ws-field-${key}`}
            label={isRequired ? `${label} *` : label}
            description={prop.description}
            placeholder={t('agents:workshop.config.selectAgentPlaceholder')}
            value={botValue}
            groups={botGroups}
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
      if (options.preferenceRow || options.grid) {
        return (
          <div
            key={key}
            className={options.grid ? styles.switchRowFlat : undefined}
            data-testid={`workshop-field-${key}`}
            data-span={spanAttr}
          >
            <SwitchPreferenceRow
              id={`ws-field-${key}`}
              label={label}
              description={prop.description}
              checked={checked}
              onCheckedChange={(next) =>
                setConfig((prev) => ({ ...prev, [key]: next }))
              }
            />
          </div>
        );
      }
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
      const enumGroups = [
        {
          label: '',
          options: prop.enum.map((opt) => ({
            value: String(opt),
            label: prop['x-enum-labels']?.[String(opt)] ?? String(opt),
          })),
        },
      ];
      if (options.preferenceRow) {
        return (
          <div key={key} data-testid={`workshop-field-${key}`}>
            <Select
              variant="preference"
              align="end"
              id={`ws-field-${key}`}
              label={label}
              description={prop.description}
              value={String(config[key] ?? '')}
              groups={enumGroups}
              onValueChange={(next) =>
                setConfig((prev) => ({ ...prev, [key]: next }))
              }
            />
          </div>
        );
      }
      return (
        <div
          key={key}
          className={styles.fieldControlWrap}
          data-testid={`workshop-field-${key}`}
          data-span={spanAttr}
        >
          <Select
            variant="field"
            id={`ws-field-${key}`}
            label={label}
            description={prop.description}
            value={String(config[key] ?? '')}
            groups={enumGroups}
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
      const numericInput = (
        <Input
          id={`ws-field-${key}`}
          controlSize={controlSize}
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
          placeholder={prop['x-placeholder'] || prop.placeholder || ''}
        />
      );
      if (options.preferenceRow) {
        return (
          <div key={key} data-testid={`workshop-field-${key}`}>
            <PreferenceRow
              title={label}
              subtitle={prop.description}
              controlId={`ws-field-${key}`}
              trailing={<div className={styles.rowNumberControl}>{numericInput}</div>}
            />
          </div>
        );
      }
      return (
        <div
          className={styles.field}
          key={key}
          data-testid={`workshop-field-${key}`}
          data-span={spanAttr}
          data-mono={monoAttr}
        >
          <label className={styles.fieldLabel} htmlFor={`ws-field-${key}`}>
            {label}
            {isRequired ? ' *' : ''}
          </label>
          {numericInput}
          {prop.description && <span className={styles.fieldHint}>{prop.description}</span>}
        </div>
      );
    }

    const value = key === 'endpointUrl' ? endpointUrl : String(config[key] ?? '');

    if (options.preferenceRow) {
      return (
        <div key={key} data-testid={`workshop-field-${key}`} data-mono={monoAttr}>
          <PreferenceRow
            title={label}
            subtitle={prop.description}
            controlId={`ws-field-${key}`}
            trailing={
              <div className={styles.rowInputControl}>
                <Input
                  id={`ws-field-${key}`}
                  controlSize="sm"
                  value={value}
                  onChange={(e) => {
                    const v = e.target.value;
                    if (key === 'endpointUrl') setEndpointUrl(v);
                    setConfig((prev) => ({ ...prev, [key]: v }));
                  }}
                  placeholder={prop['x-placeholder'] || prop.placeholder || ''}
                />
              </div>
            }
          />
        </div>
      );
    }

    return (
      <div
        className={styles.field}
        key={key}
        data-testid={`workshop-field-${key}`}
        data-span={spanAttr}
        data-mono={monoAttr}
      >
        <label className={styles.fieldLabel} htmlFor={`ws-field-${key}`}>
          {label}
          {isRequired ? ' *' : ''}
        </label>
        <Input
          id={`ws-field-${key}`}
          controlSize={controlSize}
          value={value}
          onChange={(e) => {
            const v = e.target.value;
            if (key === 'endpointUrl') setEndpointUrl(v);
            setConfig((prev) => ({ ...prev, [key]: v }));
          }}
          placeholder={prop['x-placeholder'] || prop.placeholder || ''}
        />
        {prop.description && <span className={styles.fieldHint}>{prop.description}</span>}
      </div>
    );
  };

  const renderConfigFields = (collapseAdvanced: boolean) => {
    if (isSitePlugin) {
      return (
        <SiteConfigForm
          isEditing={Boolean(installation)}
          name={name}
          onNameChange={setName}
          config={config}
          onConfigChange={(patch) => setConfig((prev) => ({ ...prev, ...patch }))}
          agents={agents}
        />
      );
    }
    if (isTurnUsagePlugin) {
      return (
        <TurnUsageConfigForm
          isEditing={Boolean(installation)}
          name={name}
          onNameChange={setName}
          config={config}
          onConfigChange={(patch) => setConfig((prev) => ({ ...prev, ...patch }))}
          agents={agents}
        />
      );
    }
    if (isStaticServePlugin) {
      return (
        <StaticServeConfigForm
          isEditing={Boolean(installation)}
          name={name}
          onNameChange={setName}
          config={config}
          onConfigChange={(patch) => setConfig((prev) => ({ ...prev, ...patch }))}
          secrets={secrets}
          onSecretChange={(k, v) => setSecrets((prev) => ({ ...prev, [k]: v }))}
          maskedSecrets={installation?.secrets ?? []}
          botId={botId}
          onBotIdChange={setBotId}
          agents={agents}
        />
      );
    }
    return (
    <div className={styles.section}>
      <div className={styles.field}>
        <label className={styles.fieldLabel} htmlFor="ws-field-name">
          {displayNameSchemaProp?.title || t('agents:workshop.drawer.displayName', 'Display Name')}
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
            {t('agents:workshop.drawer.webhookEndpointUrl', 'Webhook Endpoint URL')}
          </label>
          <Input
            id="ws-field-endpoint"
            value={endpointUrl}
            onChange={(e) => setEndpointUrl(e.target.value)}
            placeholder="https://my-worker.workers.dev/bub/webhook"
          />
        </div>
      )}

      {visibleBasicProps.map((entry) => renderSchemaField(entry))}

      {visibleAdvancedProps.length > 0 &&
        (collapseAdvanced ? (
          <details className={styles.advancedDisclosure}>
            <summary className={styles.advancedSummary}>
              <CaretRightIcon
                size={13}
                className={styles.disclosureChevron}
                aria-hidden="true"
              />
              <span>
                {t('agents:workshop.config.advancedSectionTitle')} ({visibleAdvancedProps.length})
              </span>
            </summary>
            <div className={styles.advancedBody}>
              {visibleAdvancedProps.map((entry) => renderSchemaField(entry))}
            </div>
          </details>
        ) : (
          visibleAdvancedProps.map((entry) => renderSchemaField(entry))
        ))}
    </div>
    );
  };

  const isInstallWizardStep1 = !installation;
  const isInstallWizardStep2 = Boolean(installation && wizardStep === 2);

  const localizedPluginName = isTurnUsagePlugin
    ? t('agents:workshop.turnUsage.title', 'Turn Usage')
    : isSitePlugin
      ? t('agents:workshop.site.title', 'Site Hosting')
      : plugin.name;
  const localizedPluginTagline = isTurnUsagePlugin
    ? t(
        'agents:workshop.turnUsage.tagline',
        'Show per-turn token usage, cache hit rate, latency, and model breakdown beneath bot replies',
      )
    : isSitePlugin
      ? t(
          'agents:workshop.site.tagline',
          'Publish persistent bot websites on site.bubai.app with isolated SQLite databases and 3-tier access controls',
        )
      : plugin.tagline;
  const localizedPluginDescription = isTurnUsagePlugin
    ? t(
        'agents:workshop.turnUsage.description',
        'Displays a lightweight usage chip beneath each completed bot reply. Hover or click to inspect provider/model, cache hit rate, uncached input, cache read/write, output tokens, duration/speed, and estimated cost.',
      )
    : isSitePlugin
      ? t(
          'agents:workshop.site.description',
          'Lets bots publish versioned web apps with per-site isolated SQLite databases, declarative REST/SQL Data APIs, R2 snapshots, an interactive Database Studio, and Only me / Workspace / Link visibility controls.',
        )
      : plugin.description || plugin.tagline;
  const localizedInstallationName =
    installation &&
    isTurnUsagePlugin &&
    (installation.name === '对话用量 (Turn Usage)' ||
      installation.name === 'Turn Usage' ||
      installation.name === '对话用量')
      ? localizedPluginName
      : installation &&
          isSitePlugin &&
          (installation.name === '站点托管 (Site Hosting)' ||
            installation.name === 'Site Hosting' ||
            installation.name === '站点托管')
        ? localizedPluginName
        : installation?.name ?? localizedPluginName;

  const panelTitle = isInstallWizardStep1
    ? t('agents:workshop.drawer.installTitle', 'Install · {name}', { name: localizedPluginName })
    : isInstallWizardStep2
      ? t('agents:workshop.drawer.activateTitle', 'Activate · {name}', { name: localizedInstallationName })
      : localizedInstallationName;

  if (embeddedTab && installation && adapterCtx && resolvedStatus) {
    const showStickySaveBar = isDirty || saving || Boolean(error) || Boolean(feedback);

    // Group contiguous compact grid fields inside Advanced so PreferenceRows (numbers, toggles, enums)
    // and paired compact text fields (emoji pair, channel+owner pair) flow with one unified hairline rhythm.
    const advancedBlocks: Array<
      | { kind: 'row'; entry: [string, WorkshopSchemaProperty] }
      | { kind: 'grid'; entries: Array<[string, WorkshopSchemaProperty]> }
    > = [];
    for (const entry of visibleEmbeddedAdvancedFields) {
      const [, prop] = entry;
      const isRowControl =
        prop.type === 'boolean' ||
        prop.type === 'integer' ||
        prop.type === 'number' ||
        (Array.isArray(prop.enum) && prop.enum.length > 0);
      if (isRowControl) {
        advancedBlocks.push({ kind: 'row', entry });
      } else {
        const last = advancedBlocks[advancedBlocks.length - 1];
        if (last && last.kind === 'grid') {
          last.entries.push(entry);
        } else {
          advancedBlocks.push({ kind: 'grid', entries: [entry] });
        }
      }
    }

    const hasInlineCredentials = visibleEmbeddedCredentialFields.length > 0;
    const basicPreferenceFields = visibleEmbeddedBasicFields.filter(
      ([, prop]) =>
        prop['x-widget'] === 'bot-picker' ||
        prop.type === 'boolean' ||
        (Array.isArray(prop.enum) && prop.enum.length > 0),
    );
    const basicOtherFields = visibleEmbeddedBasicFields.filter(
      (entry) => !basicPreferenceFields.includes(entry),
    );

    const advancedSummaryText =
      advancedLiveSummary.length > 0
        ? advancedLiveSummary.join(' · ')
        : t('agents:workshop.config.advancedSectionSummary');

    return (
      <div className={styles.embeddedBody} data-workshop-embedded-tab={embeddedTab}>
        {embeddedTab === 'config' && (
          <>
            {issuedCredentials?.signingSecret && adapter.renderActivation(adapterCtx)}

            {/* Group 1: Identity, Agent Routing & Collapsible Platform Credentials */}
            <section
              className={styles.configGroup}
              data-testid="workshop-config-basic"
            >
              <div className={styles.configGroupHeaderRow}>
                <h3 className={styles.configGroupTitle}>
                  {t('agents:workshop.config.basicSectionTitle')}
                </h3>
              </div>

              <div className={styles.settingsGroupContainer}>
                <SettingsGroup layout="rows">
                  <PreferenceRow
                    title={
                      displayNameSchemaProp?.title ||
                      t('agents:workshop.drawer.displayName', 'Display Name')
                    }
                    controlId="ws-field-name"
                    trailing={
                      <div className={styles.rowInputControl}>
                        <Input
                          id="ws-field-name"
                          controlSize="sm"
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
                    }
                  />

                  {basicPreferenceFields.map((entry) =>
                    renderSchemaField(entry, { preferenceRow: true }),
                  )}

                  {adapter.requiresEndpointField?.(plugin, schemaPropKeys) && (
                    <PreferenceRow
                      title="Webhook Endpoint URL"
                      controlId="ws-field-endpoint"
                      trailing={
                        <div className={styles.rowInputControl} data-mono="true">
                          <Input
                            id="ws-field-endpoint"
                            controlSize="sm"
                            value={endpointUrl}
                            onChange={(e) => setEndpointUrl(e.target.value)}
                            placeholder="https://my-worker.workers.dev/bub/webhook"
                          />
                        </div>
                      }
                    />
                  )}

                  {basicOtherFields.length > 0 && (
                    <div className={styles.inlineGridBand}>
                      <div className={styles.configGrid}>
                        {basicOtherFields.map((entry) =>
                          renderSchemaField(entry, { grid: true, compact: true }),
                        )}
                      </div>
                    </div>
                  )}

                  {hasInlineCredentials && (
                    <div className={styles.credentialsBlock}>
                      <PreferenceRow
                        title={t('agents:workshop.config.credentialsTitle')}
                        subtitle={
                          <span className={styles.credentialSummary}>
                            {credentialsSummaryTokens.map((token, idx) => (
                              <Fragment key={`${token.text}-${idx}`}>
                                {idx > 0 && (
                                  <span className={styles.summaryDot} aria-hidden="true">
                                    ·
                                  </span>
                                )}
                                <span
                                  className={
                                    token.mono ? styles.credentialMonoToken : undefined
                                  }
                                >
                                  {token.text}
                                </span>
                              </Fragment>
                            ))}
                          </span>
                        }
                        trailing={
                          <Button
                            variant="outline-subtle"
                            size="sm"
                            data-testid="workshop-config-credentials-toggle"
                            aria-expanded={credentialsOpen}
                            onClick={() => setCredentialsOpen((prev) => !prev)}
                          >
                            {credentialsOpen
                              ? t('agents:workshop.config.credentialsCollapse')
                              : t('agents:workshop.config.credentialsEdit')}
                          </Button>
                        }
                      />

                      {credentialsOpen && (
                        <div
                          className={styles.inlineRevealPanel}
                          data-testid="workshop-config-credentials"
                        >
                          <div className={styles.configGrid}>
                            {visibleEmbeddedCredentialFields.map((entry) =>
                              renderSchemaField(entry, { grid: true }),
                            )}
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                </SettingsGroup>
              </div>
            </section>

            {/* Group 2: Default chat policy (unified SettingsGroup preference rows) */}
            {visibleEmbeddedPolicyFields.length > 0 && (
              <section
                className={styles.configGroup}
                data-testid="workshop-config-defaults"
              >
                <div className={styles.configGroupHeaderRow}>
                  <h3 className={styles.configGroupTitle}>
                    {t('agents:workshop.config.defaultsSectionTitle')}
                  </h3>
                  <span className={styles.configGroupScope}>
                    {t('agents:workshop.config.defaultsSectionDescription')}
                  </span>
                </div>

                <div className={styles.settingsGroupContainer}>
                  <SettingsGroup layout="rows">
                    {visibleEmbeddedPolicyFields.map((entry) =>
                      renderSchemaField(entry, { preferenceRow: true }),
                    )}
                  </SettingsGroup>
                </div>
              </section>
            )}

            {/* Group 3: Collapsed progressive disclosure with live current-value summary */}
            {visibleEmbeddedAdvancedFields.length > 0 && (
              <section className={styles.configGroup}>
                <div className={styles.settingsGroupContainer}>
                  <SettingsGroup layout="rows">
                    <details
                      className={styles.configAdvanced}
                      data-testid="workshop-config-advanced"
                    >
                      <summary className={styles.configAdvancedSummary}>
                        <span className={styles.configAdvancedCopy}>
                          <span className={styles.configAdvancedTitle}>
                            {t('agents:workshop.config.advancedSectionTitle')}
                          </span>
                          <span className={styles.configAdvancedPreview}>
                            {advancedSummaryText}
                          </span>
                        </span>
                        <span className={styles.configAdvancedMeta}>
                          {customizedAdvancedCount > 0 ? (
                            <span className={styles.configCustomizedBadge}>
                              <span
                                className={styles.configCustomizedDot}
                                aria-hidden="true"
                              />
                              {t('agents:workshop.config.advancedCustomized', {
                                count: customizedAdvancedCount,
                              })}
                            </span>
                          ) : (
                            <span className={styles.configAdvancedCount}>
                              {t('agents:workshop.config.advancedFieldCount', {
                                count: visibleEmbeddedAdvancedFields.length,
                              })}
                            </span>
                          )}
                          <CaretRightIcon
                            size={15}
                            className={styles.configAdvancedChevron}
                            aria-hidden="true"
                          />
                        </span>
                      </summary>

                      <div className={styles.configAdvancedBody}>
                        {advancedBlocks.map((block, idx) =>
                          block.kind === 'row' ? (
                            <div
                              key={block.entry[0]}
                              className={styles.advancedBlockItem}
                            >
                              {renderSchemaField(block.entry, {
                                preferenceRow: true,
                                compact: true,
                              })}
                            </div>
                          ) : (
                            <div
                              key={`grid-${idx}`}
                              className={styles.advancedGridBand}
                            >
                              <div className={styles.configGrid}>
                                {block.entries.map((entry) =>
                                  renderSchemaField(entry, {
                                    grid: true,
                                    compact: true,
                                  }),
                                )}
                              </div>
                            </div>
                          ),
                        )}
                      </div>
                    </details>
                  </SettingsGroup>
                </div>
              </section>
            )}

            {/* Group 4: Danger zone (protected by AlertDialog confirmation) */}
            <section
              className={styles.configGroup}
              data-testid="workshop-config-danger"
            >
              <div className={styles.configGroupHeaderRow}>
                <h3 className={styles.dangerTitle}>
                  {t('agents:workshop.config.dangerSectionTitle')}
                </h3>
              </div>

              <div className={styles.settingsGroupContainer}>
                <SettingsGroup layout="rows">
                  {canRotateSecret && (
                    <PreferenceRow
                      title={t('agents:workshop.config.rotateSecret')}
                      subtitle={t('agents:workshop.config.rotateSecretHint')}
                      trailing={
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
                      }
                    />
                  )}

                  <PreferenceRow
                    title={t('agents:workshop.config.uninstallTitle')}
                    subtitle={t('agents:workshop.config.uninstallHint')}
                    trailing={
                      <Button
                        variant="destructive"
                        size="sm"
                        data-testid="workshop-config-uninstall-btn"
                        disabled={deleting}
                        onClick={() => setConfirmUninstallOpen(true)}
                      >
                        <TrashIcon size={14} aria-hidden="true" />
                        {deleting
                          ? t('agents:workshop.config.removing')
                          : t('agents:workshop.config.uninstall')}
                      </Button>
                    }
                  />
                </SettingsGroup>
              </div>
            </section>

            {/* Sticky footer: rendered only when dirty, saving, or reporting feedback */}
            {showStickySaveBar && (
              <div
                className={styles.configSaveBar}
                data-testid="workshop-config-save-bar"
              >
                <div className={styles.configSaveBarInner}>
                  <div className={styles.configSaveStatus}>
                    {error ? (
                      <span
                        className={styles.configSaveMessage}
                        data-tone="error"
                        role="alert"
                      >
                        {error}
                      </span>
                    ) : isDirty || saving ? (
                      <span className={styles.configDirtyIndicator}>
                        <span className={styles.configDirtyDot} aria-hidden="true" />
                        <span>{t('agents:workshop.config.unsavedChanges')}</span>
                      </span>
                    ) : feedback ? (
                      <span
                        className={styles.configSaveMessage}
                        data-tone="success"
                        role="status"
                      >
                        {feedback}
                      </span>
                    ) : null}
                  </div>

                  {(isDirty || saving) && (
                    <div className={styles.configSaveActions}>
                      <Button
                        variant="quiet"
                        size="sm"
                        disabled={saving}
                        onClick={handleDiscard}
                      >
                        {t('agents:workshop.config.discardChanges')}
                      </Button>
                      <Button
                        variant="primary"
                        size="sm"
                        loading={saving}
                        disabled={saving}
                        onClick={() => void handleSave()}
                      >
                        {saving
                          ? t('agents:workshop.config.saving')
                          : t('agents:workshop.config.saveChanges')}
                      </Button>
                    </div>
                  )}
                </div>
              </div>
            )}

            {confirmUninstallOpen && (
              <AlertDialog
                title={t('agents:workshop.config.uninstallConfirmTitle', {
                  name: installation.name,
                })}
                description={t('agents:workshop.config.uninstallConfirmDescription')}
                pending={deleting}
                onClose={() => setConfirmUninstallOpen(false)}
                actions={
                  <>
                    <Button
                      variant="subtle"
                      size="sm"
                      disabled={deleting}
                      onClick={() => setConfirmUninstallOpen(false)}
                    >
                      {t('agents:workshop.config.cancel')}
                    </Button>
                    <Button
                      variant="destructive"
                      size="sm"
                      loading={deleting}
                      data-testid="workshop-config-uninstall-confirm"
                      onClick={() => void handleDelete()}
                    >
                      {t('agents:workshop.config.uninstallConfirmAction')}
                    </Button>
                  </>
                }
              />
            )}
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
    <aside
      className={styles.drawer}
      aria-label={t('agents:workshop.drawer.inspectorAria', '{name} inspector', {
        name: plugin.name,
      })}
    >
      <PanelHeader
        title={panelTitle}
        actions={
          <div className={styles.drawerHeaderActions}>
            {!adapter.skipActivationWizard && (isInstallWizardStep1 || isInstallWizardStep2) && (
              <span className={styles.wizardStepBadge}>
                {isInstallWizardStep1 ? '1 / 2' : '2 / 2'}
              </span>
            )}
            {installation && !isInstallWizardStep2 && onInstallAnother && !isTurnUsagePlugin && !isSitePlugin && (
              <IconButton
                aria-label={t('agents:workshop.drawer.addAnotherInstance', 'Add another instance')}
                title={t('agents:workshop.drawer.addAnotherInstance', 'Add another instance')}
                icon={<PlusIcon size={15} />}
                onClick={onInstallAnother}
              />
            )}
            <IconButton
              aria-label={t('agents:workshop.drawer.closePanel', 'Close panel')}
              title={t('agents:workshop.drawer.close', 'Close')}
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
            label={t('agents:workshop.drawer.tabsAria', 'Installation inspector')}
            value={drawerTab}
            onValueChange={setDrawerTab}
            items={[
              { value: 'overview', label: t('agents:workshop.drawer.tabs.overview', 'Overview') },
              { value: 'config', label: t('agents:workshop.drawer.tabs.config', 'Config') },
              ...(!isTurnUsagePlugin && !isSitePlugin
                ? [
                    {
                      value: 'diagnostics' as const,
                      label: t('agents:workshop.drawer.tabs.diagnostics', 'Diagnostics'),
                      trailing:
                        diagnosticsCount !== null ? (
                          <span className={styles.segmentCount}>{diagnosticsCount}</span>
                        ) : undefined,
                    },
                  ]
                : []),
            ]}
          />
        </div>
      )}

      {installation && !isInstallWizardStep2 && pluginInstallations.length > 1 && onSelectInstallation && (
        <div className={styles.instanceBar}>
          <span className={styles.fieldHint}>
            {t('agents:workshop.drawer.instanceCount', 'Instance ({count})', {
              count: pluginInstallations.length,
            })}
          </span>
          <Select
            variant="compact"
            size="sm"
            id="ws-instance-switcher"
            label={t('agents:workshop.drawer.instanceCount', 'Instance ({count})', {
              count: pluginInstallations.length,
            })}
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
                <h3 className={styles.heroTitle}>{localizedPluginName}</h3>
                <p className={styles.heroSub}>{localizedPluginDescription}</p>
                <div className={styles.heroBadges}>
                  <Badge tone="neutral">{adapterLabels.kindLabel}</Badge>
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
              <Button
                variant="primary"
                disabled={saving}
                onClick={() => void handleSave()}
                data-testid={
                  isStaticServePlugin
                    ? 'workshop-enable-on-bot'
                    : isTurnUsagePlugin
                      ? 'workshop-enable-turn-usage'
                      : isSitePlugin
                        ? 'workshop-enable-site'
                        : undefined
                }
              >
                {saving
                  ? isStaticServePlugin || isTurnUsagePlugin || isSitePlugin
                    ? t('agents:workshop.staticServe.enabling', 'Enabling…')
                    : t('agents:workshop.drawer.creating', 'Creating…')
                  : isStaticServePlugin
                    ? t('agents:workshop.staticServe.enableOnBot', 'Enable on Bot')
                    : isTurnUsagePlugin
                      ? t('agents:workshop.turnUsage.enableAction', 'Enable Turn Usage')
                      : isSitePlugin
                        ? t('agents:workshop.site.enableAction', 'Enable Site Hosting')
                        : t('agents:workshop.drawer.saveAndContinue', 'Save & continue →')}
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
                {t('agents:workshop.drawer.finishLater', 'Finish later')}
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
                    <h3 className={styles.heroTitle}>{localizedInstallationName}</h3>
                    <p className={styles.heroSub}>{localizedPluginTagline}</p>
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

                {adapter.renderOverview
                  ? adapter.renderOverview(adapterCtx)
                  : (resolvedStatus.state !== 'active' || issuedCredentials?.signingSecret) &&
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
                    <h4 className={styles.sectionTitle}>
                      {t('agents:workshop.drawer.trySaying', 'Try saying')}
                    </h4>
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
                            title={
                              canTry
                                ? ex.prompt
                                : t(
                                    'agents:workshop.drawer.connectFirstHint',
                                    'Connect this plugin first to try',
                                  )
                            }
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
                    {saving
                      ? t('agents:workshop.config.saving', 'Saving…')
                      : t('agents:workshop.config.saveChanges', 'Save changes')}
                  </Button>
                  {canRotateSecret && (
                    <Button
                      variant="quiet"
                      disabled={rotating}
                      onClick={() => void handleRotateSecret()}
                    >
                      <ArrowClockwiseIcon size={14} />
                      {rotating
                        ? t('agents:workshop.config.rotating', 'Rotating…')
                        : t('agents:workshop.config.rotateSecret', 'Rotate secret')}
                    </Button>
                  )}
                  <Button
                    variant="destructive"
                    disabled={deleting}
                    data-testid="workshop-config-uninstall-trigger"
                    onClick={() => setConfirmUninstallOpen(true)}
                  >
                    <TrashIcon size={14} />
                    {deleting
                      ? t('agents:workshop.config.removing', 'Removing…')
                      : t('agents:workshop.config.uninstall', 'Uninstall')}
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

            {confirmUninstallOpen && (
              <AlertDialog
                title={t('agents:workshop.config.uninstallConfirmTitle', {
                  name: installation.name,
                })}
                description={t('agents:workshop.config.uninstallConfirmDescription')}
                pending={deleting}
                onClose={() => setConfirmUninstallOpen(false)}
                actions={
                  <>
                    <Button
                      variant="subtle"
                      size="sm"
                      disabled={deleting}
                      onClick={() => setConfirmUninstallOpen(false)}
                    >
                      {t('agents:workshop.config.cancel')}
                    </Button>
                    <Button
                      variant="destructive"
                      size="sm"
                      loading={deleting}
                      data-testid="workshop-config-uninstall-confirm"
                      onClick={() => void handleDelete()}
                    >
                      {t('agents:workshop.config.uninstallConfirmAction')}
                    </Button>
                  </>
                }
              />
            )}
          </>
        )}
      </div>
    </aside>
  );
}
