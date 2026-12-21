import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CaretDownIcon, GitBranchIcon, TerminalWindowIcon } from '../../design-system/icons';
import { AlertDialog } from '../../design-system/ui/AlertDialog';
import { Button } from '../../design-system/ui/Button';
import {
  bridgeGetStatus,
  bridgeListAgents,
  bridgeRemoveAgent,
  bridgeRestart,
  bridgeStart,
  bridgeStop,
  cliInstallStatus,
  cliInstallToPath,
  onDesktopEvent,
  type BridgeStatus,
  type CliInstallStatus,
  type LocalAgentConfig,
} from '../../shared/desktop-bridge';
import {
  getChannelDisplayTitle,
  type ChannelAutoTitleStatus,
} from '../channel-navigation/channel-display';
import { HarnessIcon } from '../agent-profile/HarnessIcon';
import { trackEvent } from '../../shared/telemetry';
import styles from './DesktopSettings.module.css';
import { LocalAgentForm } from './LocalAgentForm';

function formatDisplayPath(raw: string): string {
  return raw.replace(/^\/Users\/[^/]+/, '~').replace(/^\/home\/[^/]+/, '~');
}

export function isOfficialDefaultAgent(agent: Pick<LocalAgentConfig, 'origin'>): boolean {
  return agent.origin === 'official-default';
}

export function isPiAgent(agent: Pick<LocalAgentConfig, 'cli' | 'kind' | 'origin'>): boolean {
  return agent.kind === 'pi' || agent.cli === 'pi' || isOfficialDefaultAgent(agent);
}

export function getLocalAgentProviderLabel(
  agent: Pick<LocalAgentConfig, 'cli' | 'kind' | 'origin' | 'provider'>,
  t: ReturnType<typeof useTranslation>['t'],
): string {
  if (isOfficialDefaultAgent(agent) || (isPiAgent(agent) && agent.provider === 'bubai')) {
    return t('desktop:localAgents.officialProviderBadge', 'BubAI Official · DeepSeek');
  }
  if (isPiAgent(agent)) {
    const provider = agent.provider?.trim();
    if (provider) {
      return t('desktop:localAgents.piByokProviderBadge', 'Pi · {provider}', { provider });
    }
    return 'pi';
  }
  return agent.cli;
}

export function getRemoveAgentConfirmDescription(
  agent: Pick<LocalAgentConfig, 'origin'>,
  t: ReturnType<typeof useTranslation>['t'],
): string {
  if (isOfficialDefaultAgent(agent)) {
    return t(
      'desktop:localAgents.removeOfficialConfirmDescription',
      'Removing this official default agent disables automatic recreation on future sign-ins. Local files are kept, and you can re-enable it anytime with bub agent add --profile official.',
    );
  }
  return t(
    'desktop:localAgents.removeConfirmDescription',
    'This removes the local agent configuration and restarts the local Bridge. Files in its working directory are kept.',
  );
}

export function LocalAgentsPanel({
  channels = [],
  onReplayOnboarding,
  initialAgents = [],
  initialStatus = null,
}: {
  channels?: readonly {
    id: string;
    name: string;
    kind?: string;
    topic?: string;
    autoTitleStatus?: ChannelAutoTitleStatus;
  }[];
  onReplayOnboarding?: () => void;
  initialAgents?: LocalAgentConfig[];
  initialStatus?: BridgeStatus | null;
}) {
  const { t } = useTranslation(['desktop', 'common', 'chat']);
  const [status, setStatus] = useState<BridgeStatus | null>(initialStatus);
  const [cliStatus, setCliStatus] = useState<CliInstallStatus | null>(null);
  const [agents, setAgents] = useState<LocalAgentConfig[]>(initialAgents);
  const [busy, setBusy] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pendingRemove, setPendingRemove] = useState<LocalAgentConfig | null>(null);
  const locked = Boolean(busy) || creating;

  const refresh = useCallback(async () => {
    const [nextStatus, nextAgents, nextCli] = await Promise.all([
      bridgeGetStatus(),
      bridgeListAgents(),
      cliInstallStatus(),
    ]);
    if (nextStatus) setStatus(nextStatus);
    if (nextCli) setCliStatus(nextCli);
    setAgents(nextAgents);
  }, []);

  useEffect(() => {
    let active = true;
    void Promise.all([bridgeGetStatus(), bridgeListAgents(), cliInstallStatus()])
      .then(([nextStatus, nextAgents, nextCli]) => {
        if (!active) return;
        setStatus(nextStatus);
        setAgents(nextAgents);
        if (nextCli) setCliStatus(nextCli);
      })
      .catch(cause => {
        if (active) setError(cause instanceof Error ? cause.message : t('desktop:localAgents.loadStatusFailed', 'Unable to read local agent status'));
      });
    const offStatus = onDesktopEvent<BridgeStatus>('bridge:status', next => {
      if (active) setStatus(next);
    });
    const refreshStatusOnFocus = () => {
      if (document.visibilityState === 'hidden') return;
      void bridgeGetStatus()
        .then(next => {
          if (active && next) setStatus(next);
        })
        .catch(cause => {
          if (active) setError(cause instanceof Error ? cause.message : t('desktop:localAgents.loadBridgeFailed', 'Unable to read Bridge status'));
        });
    };
    window.addEventListener('focus', refreshStatusOnFocus);
    document.addEventListener('visibilitychange', refreshStatusOnFocus);
    return () => {
      active = false;
      offStatus();
      window.removeEventListener('focus', refreshStatusOnFocus);
      document.removeEventListener('visibilitychange', refreshStatusOnFocus);
    };
  }, []);

  async function run(action: string, operation: () => Promise<unknown>) {
    setBusy(action);
    setError(null);
    try {
      const result = await operation();
      if (!result) throw new Error(t('desktop:localAgents.operationFailedLogs', 'Operation failed. Check the Bridge logs and try again.'));
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('desktop:localAgents.operationFailedRetry', 'Operation failed, please try again'));
    } finally {
      setBusy(null);
    }
  }

  const stateLabels: Record<BridgeStatus['state'], string> = {
    stopped: t('desktop:localAgents.stateStopped', 'Stopped'),
    starting: t('desktop:localAgents.stateStarting', 'Starting'),
    running: t('desktop:localAgents.stateRunning', 'Running'),
    error: t('desktop:localAgents.stateError', 'Start failed'),
  };

  const logCount = status?.logs.length ?? 0;

  return (
    <section className={styles.pane} aria-labelledby="local-agents-title" data-local-agents-panel="">
      <div className={styles.paneHeader}>
        <div className={styles.paneHeadingGroup}>
          <h2 id="local-agents-title" className={styles.paneTitle}>{t('desktop:localAgents.title', 'Local Agents')}</h2>
          <p className={styles.paneDescription}>{t('desktop:localAgents.description', 'Manage CLI agents hosted on this machine and the local Bridge process.')}</p>
        </div>
        {onReplayOnboarding && (
          <Button
            variant="quiet"
            size="sm"
            disabled={locked}
            data-local-agent-action="replay-onboarding"
            onClick={onReplayOnboarding}
          >
            {t('desktop:localAgents.setupGuide', 'Setup guide')}
          </Button>
        )}
      </div>

      {/* Bridge & CLI Status */}
      <div className={styles.statusGroup}>
        <div className={styles.statusBar}>
          <div className={styles.statusInfo} role="status">
            <span className={styles.statusDot} data-state={status?.state ?? 'stopped'} aria-hidden="true" />
            <div className={styles.statusText}>
              <span className={styles.statusTitle}>
                Bridge · {status ? stateLabels[status.state] : t('common:status.connecting')}
              </span>
              <span className={styles.statusMeta}>
                {status?.state === 'running'
                  ? status.pid
                    ? t('desktop:localAgents.bridgeRunningMetaWithPid', '{count} online agents · PID {pid} · Shared daemon with BubCLI', {
                        count: status.onlineAgents,
                        pid: status.pid,
                      })
                    : t('desktop:localAgents.bridgeRunningMeta', '{count} online agents · Shared daemon with BubCLI', {
                        count: status.onlineAgents,
                      })
                  : t('desktop:localAgents.bridgeStoppedMeta', 'Runs as an independent CLI background process when started (stays connected after quitting desktop app)')}
              </span>
            </div>
          </div>

          <div className={styles.actions}>
            {status?.state === 'running' || status?.state === 'starting' ? (
              <>
                <Button
                  variant="subtle"
                  size="sm"
                  loading={busy === 'restart'}
                  disabled={locked}
                  onClick={() => void run('restart', bridgeRestart)}
                >
                  {t('desktop:localAgents.restart', 'Restart')}
                </Button>
                <Button
                  variant="subtle"
                  size="sm"
                  loading={busy === 'stop'}
                  disabled={locked}
                  onClick={() => void run('stop', bridgeStop)}
                >
                  {t('desktop:localAgents.stop', 'Stop')}
                </Button>
              </>
            ) : (
              <Button
                variant="primary"
                size="sm"
                loading={busy === 'start'}
                disabled={locked}
                onClick={() => void run('start', bridgeStart)}
              >
                {t('desktop:localAgents.startBridge', 'Start Bridge')}
              </Button>
            )}
          </div>
        </div>

        {cliStatus && (
          <div className={styles.statusBar}>
            <div className={styles.statusInfo}>
              <div className={styles.statusText}>
                <span className={styles.statusTitle}>{t('desktop:localAgents.cliTitle', 'Terminal command · bub CLI')}</span>
                <span className={styles.statusMeta}>
                  {cliStatus.installed && cliStatus.path
                    ? cliStatus.upToDate
                      ? t('desktop:localAgents.cliSynced', 'Synced to {path}', { path: formatDisplayPath(cliStatus.path) })
                      : t('desktop:localAgents.cliNeedsUpdate', 'Synced to {path} (update available)', { path: formatDisplayPath(cliStatus.path) })
                    : cliStatus.conflictPath
                      ? t('desktop:localAgents.cliConflict', 'Existing {path} detected, not overwritten automatically', { path: formatDisplayPath(cliStatus.conflictPath) })
                      : t('desktop:localAgents.cliNotInstalled', 'Not synced to system PATH')}
                </span>
              </div>
            </div>
            {(!cliStatus.installed || !cliStatus.upToDate) && cliStatus.sidecarPath && (
              <div className={styles.actions}>
                <Button
                  variant="subtle"
                  size="sm"
                  loading={busy === 'cli-install'}
                  disabled={locked}
                  onClick={() => void run('cli-install', cliInstallToPath)}
                >
                  {cliStatus.installed ? t('desktop:localAgents.cliUpdateLink', 'Update link') : t('desktop:localAgents.cliInstallPath', 'Install to PATH')}
                </Button>
              </div>
            )}
          </div>
        )}
      </div>

      {status?.lastError && <p role="alert" className={styles.errorBanner}>{status.lastError}</p>}
      {error && <p role="alert" className={styles.errorBanner}>{error}</p>}

      {/* Configured Local Agents List */}
      <div className={styles.section}>
        <div className={styles.groupHeader}>
          <h3 className={styles.groupTitle}>
            {t('desktop:localAgents.configuredTitle', 'Configured local agents')}
            <span className={styles.countBadge}>{agents.length}</span>
          </h3>
        </div>

        {agents.length > 0 ? (
          <ul className={styles.cardList} aria-label={t('desktop:localAgents.configuredTitle', 'Configured local agents')}>
            {agents.map(agent => {
              const boundChannel = agent.channel
                ? channels.find(item => item.id === agent.channel)
                : undefined;
              const channelTitle = boundChannel
                ? getChannelDisplayTitle(boundChannel, t)
                : agent.channel
                  ? `#${agent.channel}`
                  : null;
              const isWorktreeMode =
                agent.workspaceMode === 'worktree' || agent.workspaceMode === 'worktree-auto';
              const worktreeTagLabel =
                agent.workspaceMode === 'worktree-auto'
                  ? t('desktop:runtime.workspaceModeShort.worktreeAuto', 'Worktree Auto')
                  : t('desktop:runtime.workspaceModeShort.worktree', 'Worktree');
              const worktreeBaseDisplay =
                agent.worktreeBase?.trim() ||
                t('desktop:runtime.worktreeBase.head.label', 'Local HEAD');
              const worktreeTagTitle =
                agent.workspaceMode === 'worktree-auto'
                  ? t('desktop:runtime.worktreeTagTitleAuto', 'Worktree Auto · Base: {base}', {
                      base: worktreeBaseDisplay,
                    })
                  : t('desktop:runtime.worktreeTagTitle', 'Worktree (isolated) · Base: {base}', {
                      base: worktreeBaseDisplay,
                    });
              const providerLabel = getLocalAgentProviderLabel(agent, t);
              const isOfficial = isOfficialDefaultAgent(agent);
              const isPi = isPiAgent(agent);
              return (
                <li
                  key={agent.id}
                  className={styles.agentRow}
                  data-agent-id={agent.id}
                  data-agent-origin={agent.origin || undefined}
                  data-agent-kind={agent.kind || (isPi ? 'pi' : undefined)}
                >
                  <div className={styles.agentIdentity}>
                    <div className={styles.agentIconWell} aria-hidden="true">
                      <HarnessIcon cliId={agent.cli} size={18} />
                    </div>
                    <div className={styles.agentMain}>
                      <div className={styles.agentTitleRow}>
                        <span className={styles.agentName} title={agent.name}>{agent.name}</span>
                        <span
                          className={
                            isOfficial ? `${styles.tag} ${styles.tagOfficial}` : styles.tag
                          }
                          data-agent-provider-tag=""
                        >
                          {providerLabel}
                        </span>
                        {isWorktreeMode && (
                          <span
                            className={`${styles.tag} ${styles.tagWorkspace}`}
                            title={worktreeTagTitle}
                            data-agent-workspace-mode={agent.workspaceMode}
                          >
                            <GitBranchIcon size={12} aria-hidden="true" />
                            <span>{worktreeTagLabel}</span>
                          </span>
                        )}
                        {channelTitle && <span className={styles.tag}>{channelTitle}</span>}
                      </div>
                      <p className={styles.agentPath} title={agent.cwd}>
                        {formatDisplayPath(agent.cwd)}
                      </p>
                    </div>
                  </div>
                  <div className={styles.agentActions}>
                    <Button
                      variant="destructive"
                      size="xs"
                      disabled={locked}
                      loading={busy === agent.id}
                      data-local-agent-action="remove"
                      aria-label={t('desktop:localAgents.removeAgentAria', 'Remove {name}', { name: agent.name })}
                      onClick={() => setPendingRemove(agent)}
                    >
                      {t('common:actions.remove')}
                    </Button>
                  </div>
                </li>
              );
            })}
          </ul>
        ) : (
          <div className={styles.cardList}>
            <div className={styles.emptyRow}>
              {t('desktop:localAgents.emptyAgents', 'No agents hosted on this machine yet. Create one below.')}
            </div>
          </div>
        )}
      </div>

      {/* Add Local Agent Form */}
      <div className={styles.sectionDivided}>
        <div className={styles.groupHeader}>
          <h3 className={styles.groupTitle}>{t('desktop:localAgents.addTitle', 'Add local agent')}</h3>
        </div>
        <div className={styles.formCard}>
          <LocalAgentForm
            channels={channels}
            showRuntimeDetails
            disabled={Boolean(busy)}
            onBusyChange={setCreating}
            onCreated={agent =>
              setAgents(current => [...current.filter(item => item.id !== agent.id), agent])
            }
          />
        </div>
      </div>

      {/* Bridge Logs */}
      <details
        className={styles.advanced}
        onToggle={event => {
          if (event.currentTarget.open) {
            void bridgeGetStatus()
              .then(next => {
                if (next) setStatus(next);
              })
              .catch(() => {});
          }
        }}
      >
        <summary className={styles.advancedSummary}>
          <span className={styles.advancedTitle}>
            <CaretDownIcon size={14} className={styles.advancedChevron} aria-hidden="true" />
            <TerminalWindowIcon size={14} aria-hidden="true" />
            <span>{t('desktop:localAgents.bridgeLogsTitle', 'Bridge logs')}</span>
          </span>
          <span className={styles.advancedMeta}>
            {logCount > 0
              ? t('desktop:localAgents.logLinesCount', '{count} lines', { count: logCount })
              : t('desktop:localAgents.noLogs', 'No logs yet')}
          </span>
        </summary>
        <pre className={styles.logs} aria-label={t('desktop:localAgents.bridgeLogsTitle', 'Bridge logs')}>
          {status?.logs.join('\n') || t('desktop:localAgents.noLogs', 'No logs yet')}
        </pre>
      </details>

      {pendingRemove && (
        <AlertDialog
          title={t('desktop:localAgents.removeConfirmTitle', 'Remove {name}?', {
            name: pendingRemove.name,
          })}
          description={getRemoveAgentConfirmDescription(pendingRemove, t)}
          pending={busy === pendingRemove.id}
          onClose={() => setPendingRemove(null)}
          actions={
            <>
              <Button
                variant="subtle"
                size="sm"
                disabled={busy === pendingRemove.id}
                onClick={() => setPendingRemove(null)}
              >
                {t('common:actions.cancel', 'Cancel')}
              </Button>
              <Button
                variant="destructive"
                size="sm"
                loading={busy === pendingRemove.id}
                data-local-agent-action="confirm-remove"
                onClick={() => {
                  const target = pendingRemove;
                  void run(target.id, async () => {
                    const removed = await bridgeRemoveAgent(target.id);
                    if (removed) {
                      trackEvent('local_agent_removed', { cli_id: target.cli });
                      setPendingRemove(null);
                    }
                    return removed;
                  });
                }}
              >
                {t('common:actions.remove')}
              </Button>
            </>
          }
        />
      )}
    </section>
  );
}
