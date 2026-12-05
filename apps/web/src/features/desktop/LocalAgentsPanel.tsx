import { useCallback, useEffect, useState } from 'react';
import { Button } from '../../design-system/ui/Button';
import { Header } from '../../design-system/ui/Header';
import {
  bridgeGetStatus, bridgeListAgents,
  bridgeRemoveAgent, bridgeRestart, bridgeStart, bridgeStop, bridgeTakeover, onDesktopEvent,
  type BridgeStatus, type LocalAgentConfig,
} from '../../shared/desktop-bridge';
import { LocalAgentForm } from './LocalAgentForm';
import styles from './DesktopSettings.module.css';

const stateLabels: Record<BridgeStatus['state'], string> = {
  stopped: '已停止', starting: '正在启动', running: '运行中', external_cli: '与 BubCLI 共享运行中', error: '启动失败',
};

export function LocalAgentsPanel({
  channels = [],
  onReplayOnboarding,
}: {
  channels?: readonly { id: string; name: string }[];
  onReplayOnboarding?: () => void;
}) {
  const [status, setStatus] = useState<BridgeStatus | null>(null);
  const [agents, setAgents] = useState<LocalAgentConfig[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const locked = Boolean(busy) || creating;

  const refresh = useCallback(async () => {
    const [nextStatus, nextAgents] = await Promise.all([bridgeGetStatus(), bridgeListAgents()]);
    if (nextStatus) setStatus(nextStatus);
    setAgents(nextAgents);
  }, []);

  useEffect(() => {
    let active = true;
    void Promise.all([bridgeGetStatus(), bridgeListAgents()]).then(([nextStatus, nextAgents]) => {
      if (!active) return;
      setStatus(nextStatus); setAgents(nextAgents);
    }).catch(cause => { if (active) setError(cause instanceof Error ? cause.message : '无法读取本地 Agent 状态'); });
    const offStatus = onDesktopEvent<BridgeStatus>('bridge:status', next => { if (active) setStatus(next); });
    const offLog = onDesktopEvent<string>('bridge:log', line => {
      if (active) setStatus(previous => previous ? { ...previous, logs: [...previous.logs, line].slice(-2000) } : previous);
    });
    const timer = window.setInterval(() => { void bridgeGetStatus().then(next => { if (active && next) setStatus(next); })
      .catch(cause => { if (active) setError(cause instanceof Error ? cause.message : '无法读取 Bridge 状态'); }); }, 3000);
    return () => { active = false; offStatus(); offLog(); window.clearInterval(timer); };
  }, []);

  async function run(action: string, operation: () => Promise<unknown>) {
    setBusy(action); setError(null);
    try {
      const result = await operation();
      if (!result) throw new Error('操作失败，请检查 Bridge 日志后重试');
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '操作失败，请重试');
    } finally { setBusy(null); }
  }

  return (
    <section className={styles.section} aria-labelledby="local-agents-title" data-local-agents-panel="">
      <Header id="local-agents-title" title="本地 Agent" />
      <p className="text-body" role="status">Bridge：{status ? stateLabels[status.state] : '正在连接…'}
        {status?.state === 'running' && ` · ${status.onlineAgents} 个在线 Agent`}</p>
      {status?.lastError && <p role="alert" className="text-body-sm">{status.lastError}</p>}
      {error && <p role="alert" className="text-body-sm">{error}</p>}
      <div className={styles.actions}>
        {status?.state === 'external_cli' ? (
          <Button variant="outline" loading={busy === 'takeover'} disabled={locked}
            onClick={() => void run('takeover', bridgeTakeover)}>接管并重启本地 CLI</Button>
        ) : status?.state === 'running' || status?.state === 'starting' ? (
          <>
            <Button variant="outline" loading={busy === 'restart'} disabled={locked}
              onClick={() => void run('restart', bridgeRestart)}>重启 Bridge</Button>
            <Button variant="outline" loading={busy === 'stop'} disabled={locked}
              onClick={() => void run('stop', bridgeStop)}>停止 Bridge</Button>
          </>
        ) : (
          <Button variant="outline" loading={busy === 'start'} disabled={locked}
            onClick={() => void run('start', bridgeStart)}>启动 Bridge</Button>
        )}
        {onReplayOnboarding && (
          <Button variant="outline" disabled={locked}
            data-local-agent-action="replay-onboarding" onClick={onReplayOnboarding}>重新运行初始化引导</Button>
        )}
      </div>
      {status?.state === 'external_cli' && <p className="text-body-sm text-subtle">桌面端与 BubCLI 共享 ~/.bubai 配置和同一后台进程，可直接增删 Agent；如需改由桌面端托管进程生命周期，可点击接管。</p>}
      <ul className={styles.list} aria-label="已配置的本地 Agent">
        {agents.map(agent => <li key={agent.id} className={styles.item}>
          <strong>{agent.name}</strong> · {agent.cli}
          <p className="text-body-sm text-subtle">{agent.cwd}{agent.channel ? ` · ${agent.channel}` : ''}</p>
          <Button variant="destructive" size="sm" disabled={locked} loading={busy === agent.id}
            aria-label={`移除 ${agent.name}`} onClick={() => void run(agent.id, () => bridgeRemoveAgent(agent.id))}>移除</Button>
        </li>)}
      </ul>
      {!agents.length && <p className="text-body-sm text-subtle">还没有由这台电脑托管的 Agent。</p>}
      <LocalAgentForm channels={channels} showRuntimeDetails disabled={Boolean(busy)} onBusyChange={setCreating}
        onCreated={agent => setAgents(current => [...current.filter(item => item.id !== agent.id), agent])} />
      <details className={styles.section}>
        <summary>Bridge 日志</summary>
        <pre className={styles.logs} aria-label="Bridge 日志">{status?.logs.join('\n') || '暂无日志'}</pre>
      </details>
    </section>
  );
}
