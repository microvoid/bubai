import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Button } from '../../design-system/ui/Button';
import { Header } from '../../design-system/ui/Header';
import { Field } from '../../design-system/ui/Field';
import { Input } from '../../design-system/ui/Input';
import { Select } from '../../design-system/ui/Select';
import {
  appPickDirectory, bridgeAddAgent, bridgeDetectClis, bridgeGetStatus, bridgeListAgents,
  bridgeRemoveAgent, bridgeRestart, bridgeStart, bridgeStop, bridgeTakeover, onDesktopEvent,
  type BridgeStatus, type DetectedCli, type LocalAgentConfig,
} from '../../shared/desktop-bridge';
import { AgentRuntimeFields } from './AgentRuntimeFields';
import { defaultRuntimeDraft, getCliRuntimeCapabilities, type CliRuntimeDraft } from './cli-runtime-options';
import styles from './DesktopSettings.module.css';

const stateLabels: Record<BridgeStatus['state'], string> = {
  stopped: '已停止', starting: '正在启动', running: '运行中', external_cli: '由外部 CLI 托管', error: '启动失败',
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
  const [clis, setClis] = useState<DetectedCli[]>([]);
  const [detecting, setDetecting] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [cli, setCli] = useState('');
  const [name, setName] = useState('');
  const [cwd, setCwd] = useState('');
  const [channel, setChannel] = useState('');
  const [runtime, setRuntime] = useState<CliRuntimeDraft>(defaultRuntimeDraft);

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
    setDetecting(true);
    void bridgeDetectClis().then(result => {
      if (!active) return;
      setClis(result);
      setCli(previous => result.some(item => item.id === previous && item.installed && item.supported !== false)
        ? previous : result.find(item => item.installed && item.supported !== false)?.id ?? '');
    }).catch(cause => { if (active) setError(cause instanceof Error ? cause.message : '无法检测本机 CLI'); })
      .finally(() => { if (active) setDetecting(false); });
    const offStatus = onDesktopEvent<BridgeStatus>('bridge:status', next => { if (active) setStatus(next); });
    const offLog = onDesktopEvent<string>('bridge:log', line => {
      if (active) setStatus(previous => previous ? { ...previous, logs: [...previous.logs, line].slice(-2000) } : previous);
    });
    const timer = window.setInterval(() => { void bridgeGetStatus().then(next => { if (active && next) setStatus(next); })
      .catch(cause => { if (active) setError(cause instanceof Error ? cause.message : '无法读取 Bridge 状态'); }); }, 3000);
    return () => { active = false; offStatus(); offLog(); window.clearInterval(timer); };
  }, []);

  async function detect() {
    setDetecting(true); setError(null);
    try {
      const result = await bridgeDetectClis();
      setClis(result);
      setCli(previous => result.some(item => item.id === previous && item.installed && item.supported !== false)
        ? previous : result.find(item => item.installed && item.supported !== false)?.id ?? '');
      if (!result.length) setError('未能检测本机 CLI，请重试');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法检测本机 CLI');
    } finally { setDetecting(false); }
  }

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

  async function pickDirectory() {
    try {
      const directory = await appPickDirectory();
      if (directory) setCwd(directory);
    } catch (cause) { setError(cause instanceof Error ? cause.message : '无法选择工作目录'); }
  }

  async function add(event: FormEvent) {
    event.preventDefault();
    if (!name.trim() || !cli || !cwd) { setError('请填写名称、选择已安装的 CLI 和工作目录'); return; }
    const caps = getCliRuntimeCapabilities(cli);
    await run('add', async () => {
      const result = await bridgeAddAgent({
        name: name.trim(),
        cli,
        cwd,
        permission: runtime.permission,
        ...(channel.trim() ? { channel: channel.trim() } : {}),
        ...(caps.supportsModel && runtime.model.trim() ? { model: runtime.model.trim() } : {}),
        ...(caps.efforts.length && runtime.reasoningEffort ? { reasoningEffort: runtime.reasoningEffort } : {}),
        ...(caps.serviceTiers.length && runtime.serviceTier ? { serviceTier: runtime.serviceTier } : {}),
      });
      if (result) { setName(''); setCwd(''); setRuntime(defaultRuntimeDraft()); }
      return result;
    });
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
          <Button variant="outline" loading={busy === 'takeover'} disabled={!!busy}
            onClick={() => void run('takeover', bridgeTakeover)}>接管并重启本地 CLI</Button>
        ) : status?.state === 'running' || status?.state === 'starting' ? (
          <>
            <Button variant="outline" loading={busy === 'restart'} disabled={!!busy}
              onClick={() => void run('restart', bridgeRestart)}>重启 Bridge</Button>
            <Button variant="outline" loading={busy === 'stop'} disabled={!!busy}
              onClick={() => void run('stop', bridgeStop)}>停止 Bridge</Button>
          </>
        ) : (
          <Button variant="outline" loading={busy === 'start'} disabled={!!busy}
            onClick={() => void run('start', bridgeStart)}>启动 Bridge</Button>
        )}
        <Button variant="outline" loading={detecting} disabled={!!busy}
          data-local-agent-action="detect" onClick={() => void detect()}>检测本机 CLI</Button>
        {onReplayOnboarding && (
          <Button variant="outline" disabled={!!busy}
            data-local-agent-action="replay-onboarding" onClick={onReplayOnboarding}>重新运行初始化引导</Button>
        )}
      </div>
      {status?.state === 'external_cli' && <p className="text-body-sm text-subtle">接管将停止外部 CLI 进程，由桌面端继续托管。</p>}
      {clis.length > 0 && <ul className={styles.list} aria-label="本机 CLI">
        {clis.map(item => <li key={item.id} className={styles.item}>
          <strong>{item.name}</strong> · {item.installed ? item.version || '已安装' : '未安装'}
          {item.supported === false && <p className="text-body-sm text-subtle">{item.reason || '暂不支持桌面托管'}</p>}
          {item.path && <p className="text-body-sm text-subtle">{item.path}</p>}
        </li>)}
      </ul>}
      <ul className={styles.list} aria-label="已配置的本地 Agent">
        {agents.map(agent => <li key={agent.id} className={styles.item}>
          <strong>{agent.name}</strong> · {agent.cli}
          <p className="text-body-sm text-subtle">{agent.cwd}{agent.channel ? ` · ${agent.channel}` : ''}</p>
          <Button variant="destructive" size="sm" disabled={!!busy} loading={busy === agent.id}
            aria-label={`移除 ${agent.name}`} onClick={() => void run(agent.id, () => bridgeRemoveAgent(agent.id))}>移除</Button>
        </li>)}
      </ul>
      {!agents.length && <p className="text-body-sm text-subtle">还没有本地 Agent。先检测已安装的 CLI，再添加到工作区。</p>}
      <form className={styles.form} onSubmit={event => void add(event)} aria-label="添加本地 Agent">
        <Field label="Agent 名称"><Input data-local-agent-name="" value={name} onChange={event => setName(event.target.value)} disabled={!!busy} required /></Field>
        <Select label="Agent CLI" variant="field" value={cli} onValueChange={setCli} disabled={!!busy || !clis.length}
          placeholder="先检测本机 CLI" groups={[{ label: '', options: clis.map(item => ({ value: item.id, label: item.name, disabled: !item.installed || item.supported === false })) }]} />
        <div className={styles.actions}>
          <Button variant="outline" disabled={!!busy} data-local-agent-action="directory" onClick={() => void pickDirectory()}>选择工作目录</Button>
          <span className={`text-body-sm text-subtle ${styles.directory}`}>{cwd || '未选择目录'}</span>
        </div>
        {channels.length ? <Select label="绑定频道" variant="field" value={channel} onValueChange={setChannel} disabled={!!busy}
          groups={[{ label: '', options: [{ value: '', label: '不绑定频道' }, ...channels.map(item => ({ value: item.id, label: item.name }))] }]} /> :
          <Field label="绑定频道 ID（可选）"><Input value={channel} onChange={event => setChannel(event.target.value)} disabled={!!busy} /></Field>}
        {cli && (
          <details className={styles.section}>
            <summary>高级运行参数（模型 / 推理强度 / 权限）</summary>
            <AgentRuntimeFields cliId={cli} value={runtime} onChange={setRuntime} disabled={!!busy} />
          </details>
        )}
        <Button data-local-agent-action="add" type="submit" variant="primary" loading={busy === 'add'} disabled={!!busy || !cli || !cwd || !name.trim()}>
          {busy === 'add' ? '正在注册 Agent…' : '添加并上线'}
        </Button>
      </form>
      <details className={styles.section}>
        <summary>Bridge 日志</summary>
        <pre className={styles.logs} aria-label="Bridge 日志">{status?.logs.join('\n') || '暂无日志'}</pre>
      </details>
    </section>
  );
}
