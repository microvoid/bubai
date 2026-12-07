import { useCallback, useEffect, useState } from 'react';
import { CaretDownIcon, TerminalWindowIcon } from '../../design-system/icons';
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
import { HarnessIcon } from '../agent-profile/HarnessIcon';
import styles from './DesktopSettings.module.css';
import { LocalAgentForm } from './LocalAgentForm';

const stateLabels: Record<BridgeStatus['state'], string> = {
  stopped: '已停止',
  starting: '正在启动',
  running: '运行中',
  error: '启动失败',
};

function formatDisplayPath(raw: string): string {
  return raw.replace(/^\/Users\/[^/]+/, '~').replace(/^\/home\/[^/]+/, '~');
}

export function LocalAgentsPanel({
  channels = [],
  onReplayOnboarding,
}: {
  channels?: readonly { id: string; name: string }[];
  onReplayOnboarding?: () => void;
}) {
  const [status, setStatus] = useState<BridgeStatus | null>(null);
  const [cliStatus, setCliStatus] = useState<CliInstallStatus | null>(null);
  const [agents, setAgents] = useState<LocalAgentConfig[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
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
        if (active) setError(cause instanceof Error ? cause.message : '无法读取本地 Agent 状态');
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
          if (active) setError(cause instanceof Error ? cause.message : '无法读取 Bridge 状态');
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
      if (!result) throw new Error('操作失败，请检查 Bridge 日志后重试');
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '操作失败，请重试');
    } finally {
      setBusy(null);
    }
  }

  const logCount = status?.logs.length ?? 0;

  return (
    <section className={styles.pane} aria-labelledby="local-agents-title" data-local-agents-panel="">
      <div className={styles.paneHeader}>
        <div className={styles.paneHeadingGroup}>
          <h2 id="local-agents-title" className={styles.paneTitle}>本地 Agent</h2>
          <p className={styles.paneDescription}>管理这台电脑托管的 CLI Agent 与本地 Bridge 进程。</p>
        </div>
        {onReplayOnboarding && (
          <Button
            variant="quiet"
            size="sm"
            disabled={locked}
            data-local-agent-action="replay-onboarding"
            onClick={onReplayOnboarding}
          >
            初始化引导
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
                Bridge · {status ? stateLabels[status.state] : '正在连接…'}
              </span>
              <span className={styles.statusMeta}>
                {status?.state === 'running'
                  ? `${status.onlineAgents} 个在线 Agent${status.pid ? ` · PID ${status.pid}` : ''} · 与 BubCLI 共用后台进程`
                  : '启动后将作为独立 CLI 后台进程运行（退出桌面端不断开）'}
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
                  重启
                </Button>
                <Button
                  variant="subtle"
                  size="sm"
                  loading={busy === 'stop'}
                  disabled={locked}
                  onClick={() => void run('stop', bridgeStop)}
                >
                  停止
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
                启动 Bridge
              </Button>
            )}
          </div>
        </div>

        {cliStatus && (
          <div className={styles.statusBar}>
            <div className={styles.statusInfo}>
              <div className={styles.statusText}>
                <span className={styles.statusTitle}>终端命令 · bub CLI</span>
                <span className={styles.statusMeta}>
                  {cliStatus.installed && cliStatus.path
                    ? `已同步到 ${formatDisplayPath(cliStatus.path)}${cliStatus.upToDate ? '' : '（待更新）'}`
                    : cliStatus.conflictPath
                      ? `检测到已有 ${formatDisplayPath(cliStatus.conflictPath)}，未自动覆盖`
                      : '未同步到系统 PATH'}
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
                  {cliStatus.installed ? '更新链接' : '安装到 PATH'}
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
            已配置的本地 Agent
            <span className={styles.countBadge}>{agents.length}</span>
          </h3>
        </div>

        {agents.length > 0 ? (
          <ul className={styles.cardList} aria-label="已配置的本地 Agent">
            {agents.map(agent => {
              const channelName = agent.channel
                ? channels.find(item => item.id === agent.channel)?.name ?? agent.channel
                : null;
              return (
                <li key={agent.id} className={styles.agentRow}>
                  <div className={styles.agentIdentity}>
                    <div className={styles.agentIconWell} aria-hidden="true">
                      <HarnessIcon cliId={agent.cli} size={18} />
                    </div>
                    <div className={styles.agentMain}>
                      <div className={styles.agentTitleRow}>
                        <span className={styles.agentName} title={agent.name}>{agent.name}</span>
                        <span className={styles.tag}>{agent.cli}</span>
                        {channelName && <span className={styles.tag}>#{channelName}</span>}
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
                      aria-label={`移除 ${agent.name}`}
                      onClick={() => void run(agent.id, () => bridgeRemoveAgent(agent.id))}
                    >
                      移除
                    </Button>
                  </div>
                </li>
              );
            })}
          </ul>
        ) : (
          <div className={styles.cardList}>
            <div className={styles.emptyRow}>
              还没有由这台电脑托管的 Agent，可在下方直接创建一个。
            </div>
          </div>
        )}
      </div>

      {/* Add Local Agent Form */}
      <div className={styles.sectionDivided}>
        <div className={styles.groupHeader}>
          <h3 className={styles.groupTitle}>添加本地 Agent</h3>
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
            <span>Bridge 日志</span>
          </span>
          <span className={styles.advancedMeta}>
            {logCount > 0 ? `${logCount} 行` : '暂无日志'}
          </span>
        </summary>
        <pre className={styles.logs} aria-label="Bridge 日志">
          {status?.logs.join('\n') || '暂无日志'}
        </pre>
      </details>
    </section>
  );
}
