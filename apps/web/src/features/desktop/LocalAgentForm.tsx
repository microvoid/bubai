import { useEffect, useId, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowClockwiseIcon, CaretDownIcon, CpuIcon, FolderOpenIcon } from '../../design-system/icons';
import { Button } from '../../design-system/ui/Button';
import { Field } from '../../design-system/ui/Field';
import { Input } from '../../design-system/ui/Input';
import { LoadingRegion } from '../../design-system/ui/LoadingRegion';
import { Select } from '../../design-system/ui/Select';
import {
  appPickDirectory,
  bridgeAddAgent,
  bridgeDetectClis,
  bridgeListCliModels,
  type CliModelOption,
  type DetectedCli,
  type LocalAgentConfig,
} from '../../shared/desktop-bridge';
import {
  getChannelDisplayTitle,
  type ChannelAutoTitleStatus,
} from '../channel-navigation/channel-display';
import { HarnessIcon } from '../agent-profile/HarnessIcon';
import { ensureDesktopBridgeSession } from '../auth/auth-client';
import { trackEvent } from '../../shared/telemetry';
import { AgentModelFields, AgentRuntimeFields } from './AgentRuntimeFields';
import { defaultBotNameForCli, defaultRuntimeDraft, getCliRuntimeCapabilities } from './cli-runtime-options';
import styles from './DesktopSettings.module.css';

function formatDisplayPath(raw: string): string {
  return raw.replace(/^\/Users\/[^/]+/, '~').replace(/^\/home\/[^/]+/, '~');
}

export function LocalAgentForm({
  userId,
  channels = [],
  onCreated,
  onBusyChange,
  cancelAction,
  disabled = false,
  showRuntimeDetails = false,
}: {
  userId?: string;
  channels?: readonly {
    id: string;
    name: string;
    kind?: string;
    topic?: string;
    autoTitleStatus?: ChannelAutoTitleStatus;
  }[];
  onCreated?: (agent: LocalAgentConfig) => void;
  onBusyChange?: (busy: boolean) => void;
  cancelAction?: { label: string; onClick: () => void };
  disabled?: boolean;
  showRuntimeDetails?: boolean;
}) {
  const { t } = useTranslation(['desktop', 'common', 'chat']);
  const [clis, setClis] = useState<DetectedCli[]>([]);
  const [detectionAttempt, setDetectionAttempt] = useState(0);
  const [detecting, setDetecting] = useState(true);
  const [detectionError, setDetectionError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [pickingDirectory, setPickingDirectory] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [cliId, setCliId] = useState('');
  const [customName, setCustomName] = useState<string | null>(null);
  const [cwd, setCwd] = useState('');
  const [channel, setChannel] = useState('');
  const [runtime, setRuntime] = useState(defaultRuntimeDraft);
  const [cliModels, setCliModels] = useState<CliModelOption[]>([]);
  const [loadingModels, setLoadingModels] = useState(false);
  const directoryLabelId = useId();
  const availableClis = clis.filter(item => item.installed && item.supported !== false);
  const selectedCli = availableClis.find(item => item.id === cliId) ?? availableClis[0];
  const name = customName ?? (selectedCli ? defaultBotNameForCli(selectedCli.id, selectedCli.name) : '');
  const locked = disabled || busy || pickingDirectory;

  useEffect(() => {
    let active = true;
    void bridgeDetectClis()
      .then(result => {
        if (!active) return;
        setClis(result);
      })
      .catch(cause => {
        if (active) setDetectionError(cause instanceof Error ? cause.message : t('desktop:localAgentForm.detectFailed', 'Failed to detect local runtimes'));
      })
      .finally(() => {
        if (active) setDetecting(false);
      });
    return () => {
      active = false;
    };
  }, [detectionAttempt]);

  useEffect(() => {
    setRuntime(defaultRuntimeDraft());
    const id = selectedCli?.id;
    if (!id || !getCliRuntimeCapabilities(id).supportsModel) {
      setCliModels([]);
      setLoadingModels(false);
      return;
    }
    let active = true;
    setCliModels([]);
    setLoadingModels(true);
    void bridgeListCliModels(id)
      .then(models => {
        if (active) setCliModels(models);
      })
      .catch(() => {
        if (active) setCliModels([]);
      })
      .finally(() => {
        if (active) setLoadingModels(false);
      });
    return () => {
      active = false;
    };
  }, [selectedCli?.id]);

  function detectAgain() {
    setDetecting(true);
    setDetectionError(null);
    setDetectionAttempt(attempt => attempt + 1);
  }

  async function pickDirectory() {
    setPickingDirectory(true);
    setError(null);
    try {
      const directory = await appPickDirectory();
      if (directory) setCwd(directory);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('desktop:localAgentForm.pickDirectoryFailed', 'Unable to select working directory, please try again'));
    } finally {
      setPickingDirectory(false);
    }
  }

  async function add(event: FormEvent) {
    event.preventDefault();
    if (locked || detecting || detectionError || !selectedCli || !name.trim() || !cwd) return;
    setBusy(true);
    onBusyChange?.(true);
    setError(null);
    let agent: LocalAgentConfig | null = null;
    try {
      await ensureDesktopBridgeSession(userId);
      const caps = getCliRuntimeCapabilities(selectedCli.id);
      agent = await bridgeAddAgent({
        name: name.trim(),
        cli: selectedCli.id,
        cwd,
        permission: runtime.permission,
        ...(channel.trim() ? { channel: channel.trim() } : {}),
        ...(caps.supportsModel && runtime.model.trim() ? { model: runtime.model.trim() } : {}),
        ...(caps.efforts.length && runtime.reasoningEffort ? { reasoningEffort: runtime.reasoningEffort } : {}),
        ...(caps.serviceTiers.length && runtime.serviceTier ? { serviceTier: runtime.serviceTier } : {}),
        ...(runtime.workspaceMode !== 'local' ? { workspaceMode: runtime.workspaceMode } : {}),
        ...(runtime.workspaceMode !== 'local' && runtime.worktreeBase.trim()
          ? { worktreeBase: runtime.worktreeBase.trim() }
          : {}),
        ...(runtime.responseStyle !== 'balanced' ? { responseStyle: runtime.responseStyle } : {}),
        ...(runtime.delegateVisibility !== 'progress-only'
          ? { delegateVisibility: runtime.delegateVisibility }
          : {}),
      });
      if (!agent) throw new Error(t('desktop:localAgentForm.createFailed', 'Failed to create local agent, please try again'));
      trackEvent('local_agent_added', {
        cli_id: agent.cli,
        has_channel_binding: Boolean(agent.channel),
      });
      setCustomName(null);
      setCwd('');
      setRuntime(defaultRuntimeDraft());
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('desktop:localAgentForm.createFailed', 'Failed to create local agent, please try again'));
    } finally {
      setBusy(false);
      onBusyChange?.(false);
    }
    if (agent) onCreated?.(agent);
  }

  const workspaceModeSummary =
    runtime.workspaceMode === 'worktree'
      ? t('desktop:runtime.workspaceModeShort.worktree', 'Worktree')
      : runtime.workspaceMode === 'worktree-auto'
        ? t('desktop:runtime.workspaceModeShort.worktreeAuto', 'Worktree Auto')
        : null;
  const responseStyleSummary =
    runtime.responseStyle === 'concise'
      ? t('desktop:runtime.responseStyleShort.concise', 'Concise')
      : runtime.responseStyle === 'detailed'
        ? t('desktop:runtime.responseStyleShort.detailed', 'Detailed')
        : null;
  const delegateVisibilitySummary =
    runtime.delegateVisibility === 'thread'
      ? t('desktop:runtime.delegateVisibilityShort.thread', 'Mirror in thread')
      : null;
  const selectedChannelName = channels.find(item => item.id === channel)?.name ?? channel.trim();
  const advancedSummary = [
    runtime.permission,
    runtime.serviceTier || null,
    workspaceModeSummary,
    responseStyleSummary,
    delegateVisibilitySummary,
    selectedChannelName ? `#${selectedChannelName}` : null,
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <form className={styles.form} onSubmit={event => void add(event)} aria-label={t('desktop:localAgentForm.formAria', 'Create local agent')} data-local-agent-form="">
      {detecting && <LoadingRegion pending label={t('desktop:localAgentForm.detecting', 'Detecting local runtimes...')}>{null}</LoadingRegion>}
      {detectionError && (
        <p role="alert" className={styles.errorBanner}>
          {t('desktop:localAgentForm.detectErrorBanner', 'Failed to detect local runtimes. {error}', { error: detectionError })}
        </p>
      )}

      {!detecting && !selectedCli && !detectionError && (
        <div className={styles.runtimeNotice}>
          <strong className="text-body">{t('desktop:localAgentForm.noRuntimeTitle', 'No supported local runtime detected')}</strong>
          <p className="text-body-sm text-subtle" style={{ margin: 0 }}>
            {t('desktop:localAgentForm.noRuntimeDescription', 'Install and configure a supported runtime on this computer (such as Codex CLI, Claude Code, or Antigravity), then detect again.')}
          </p>
          <div className={styles.actions} style={{ marginBlockStart: 6 }}>
            <Button
              type="button"
              variant="subtle"
              size="sm"
              disabled={locked}
              loading={detecting}
              data-local-agent-action="detect"
              onClick={detectAgain}
            >
              <ArrowClockwiseIcon size={14} aria-hidden="true" />
              {t('desktop:localAgentForm.redetectRuntimes', 'Detect local runtimes again')}
            </Button>
          </div>
        </div>
      )}

      {selectedCli && !detectionError && (
        <>
          <div className={styles.fieldGrid}>
            <Select
              label={t('desktop:localAgentForm.runtimeLabel', 'Runtime')}
              variant="field"
              value={selectedCli.id}
              disabled={locked || detecting}
              leading={<HarnessIcon cliId={selectedCli.id} size={16} />}
              onValueChange={setCliId}
              groups={[{
                label: '',
                options: availableClis.map(item => ({
                  value: item.id,
                  label: item.name,
                  leading: <HarnessIcon cliId={item.id} size={16} />,
                })),
              }]}
            />
            <Field label={t('desktop:localAgentForm.agentNameLabel', 'Agent name')}>
              <Input
                data-local-agent-name=""
                value={name}
                onChange={event => setCustomName(event.target.value)}
                disabled={locked}
                required
              />
            </Field>
          </div>

          <AgentModelFields
            cliId={selectedCli.id}
            value={runtime}
            onChange={setRuntime}
            models={cliModels}
            loadingModels={loadingModels}
            disabled={locked}
          />

          <Field label={t('desktop:localAgentForm.workingDirLabel', 'Working directory')}>
            <div className={styles.directoryPicker} data-has-value={cwd ? '' : undefined}>
              <span
                id={directoryLabelId}
                className={cwd ? styles.directoryValue : styles.directoryPlaceholder}
                title={cwd || undefined}
              >
                {cwd ? formatDisplayPath(cwd) : t('desktop:localAgentForm.workingDirPlaceholder', 'Choose the project root directory for the agent')}
              </span>
              <Button
                type="button"
                variant="subtle"
                size="xs"
                disabled={locked}
                data-local-agent-action="directory"
                aria-describedby={directoryLabelId}
                onClick={() => void pickDirectory()}
              >
                <FolderOpenIcon size={14} /> {cwd ? t('desktop:localAgentForm.changeDirectory', 'Change') : t('desktop:localAgentForm.chooseDirectory', 'Choose directory')}
              </Button>
            </div>
          </Field>

          <details className={styles.advanced}>
            <summary className={styles.advancedSummary}>
              <span className={styles.advancedTitle}>
                <CaretDownIcon size={14} className={styles.advancedChevron} />
                <span>{t('desktop:localAgentForm.advancedOptions', 'Advanced options')}</span>
              </span>
              <span className={styles.advancedMeta} title={advancedSummary}>{advancedSummary}</span>
            </summary>
            <div className={styles.advancedBody}>
              <AgentRuntimeFields
                cliId={selectedCli.id}
                value={runtime}
                onChange={setRuntime}
                disabled={locked}
              />
              {channels.length ? (
                <Select
                  label={t('desktop:localAgentForm.bindChannelLabel', 'Bound channel')}
                  variant="field"
                  value={channel}
                  onValueChange={setChannel}
                  disabled={locked}
                  groups={[{
                    label: '',
                    options: [
                      { value: '', label: t('desktop:localAgentForm.noBoundChannel', 'Do not bind channel') },
                      ...channels.map(item => ({
                        value: item.id,
                        label: getChannelDisplayTitle(item, t),
                      })),
                    ],
                  }]}
                />
              ) : (
                <Field label={t('desktop:localAgentForm.bindChannelIdLabel', 'Bound channel ID (optional)')}>
                  <Input value={channel} onChange={event => setChannel(event.target.value)} disabled={locked} />
                </Field>
              )}
            </div>
          </details>
        </>
      )}

      {showRuntimeDetails && (clis.length > 0 || detectionError) && (
        <div className={styles.runtimeDisclosureWrap}>
          <details className={styles.advanced}>
            <summary className={`${styles.advancedSummary} ${styles.runtimeSummary}`}>
              <span className={styles.advancedTitle}>
                <CaretDownIcon size={14} className={styles.advancedChevron} aria-hidden="true" />
                <CpuIcon size={14} aria-hidden="true" />
                <span>{t('desktop:localAgentForm.localRuntimesSection', 'Local runtime environment')}</span>
                <span className={styles.countBadge}>
                  {detecting ? '…' : `${availableClis.length}/${clis.length}`}
                </span>
              </span>
            </summary>
            <div className={styles.runtimeBody}>
              {clis.length > 0 && (
                <ul className={styles.runtimeList} aria-label={t('desktop:localAgentForm.localRuntimesAria', 'Local runtimes')}>
                  {clis.map(item => (
                    <li key={item.id} className={styles.runtimeRow}>
                      <div className={styles.agentIdentity}>
                        <div className={styles.agentIconWell} aria-hidden="true">
                          <HarnessIcon cliId={item.id} size={16} />
                        </div>
                        <div className={styles.agentMain}>
                          <div className={styles.agentTitleRow}>
                            <span className={styles.agentName}>{item.name}</span>
                            {item.installed && item.version && (
                              <span className={styles.tag}>{item.version}</span>
                            )}
                          </div>
                          {item.supported === false && (
                            <p className={styles.agentPath}>{item.reason || t('desktop:localAgentForm.unsupportedDesktopHost', 'Desktop hosting not yet supported')}</p>
                          )}
                          {item.path && (
                            <p className={styles.agentPath} title={item.path}>
                              {formatDisplayPath(item.path)}
                            </p>
                          )}
                        </div>
                      </div>
                      <span className={`${styles.tag} ${item.installed ? styles.tagOk : ''}`}>
                        {item.installed ? t('desktop:localAgentForm.installed', 'Installed') : t('desktop:localAgentForm.notInstalled', 'Not installed')}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </details>
          <div className={styles.runtimeRedetectAction}>
            <Button
              type="button"
              variant="quiet"
              size="xs"
              disabled={locked}
              loading={detecting}
              data-local-agent-action="detect"
              onClick={detectAgain}
            >
              <ArrowClockwiseIcon size={13} aria-hidden="true" />
              {t('desktop:localAgentForm.redetectShort', 'Re-detect')}
            </Button>
          </div>
        </div>
      )}

      {error && <p role="alert" className={styles.errorBanner}>{error}</p>}

      {(cancelAction || selectedCli) && (
        <div className={styles.formActions}>
          {cancelAction && (
            <Button
              type="button"
              size="sm"
              variant="quiet"
              disabled={locked}
              data-local-agent-action="cancel"
              onClick={cancelAction.onClick}
            >
              {cancelAction.label}
            </Button>
          )}
          {selectedCli && !detectionError && (
            <Button
              data-local-agent-action="add"
              type="submit"
              size="sm"
              variant="primary"
              loading={busy}
              disabled={disabled || pickingDirectory || detecting || !cwd || !name.trim()}
            >
              {busy ? t('common:status.creating', 'Creating...') : t('desktop:localAgentForm.createAndOnline', 'Create & bring online')}
            </Button>
          )}
        </div>
      )}
    </form>
  );
}
