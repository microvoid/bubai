import { useEffect, useId, useState, type FormEvent } from 'react';
import { FolderOpenIcon } from '../../design-system/icons';
import { Button } from '../../design-system/ui/Button';
import { Field } from '../../design-system/ui/Field';
import { Input } from '../../design-system/ui/Input';
import { LoadingRegion } from '../../design-system/ui/LoadingRegion';
import { Select } from '../../design-system/ui/Select';
import {
  appPickDirectory,
  bridgeAddAgent,
  bridgeDetectClis,
  type DetectedCli,
  type LocalAgentConfig,
} from '../../shared/desktop-bridge';
import { ensureDesktopBridgeSession } from '../auth/auth-client';
import { AgentRuntimeFields } from './AgentRuntimeFields';
import { defaultBotNameForCli, defaultRuntimeDraft, getCliRuntimeCapabilities } from './cli-runtime-options';
import styles from './DesktopSettings.module.css';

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
  channels?: readonly { id: string; name: string }[];
  onCreated?: (agent: LocalAgentConfig) => void;
  onBusyChange?: (busy: boolean) => void;
  cancelAction?: { label: string; onClick: () => void };
  disabled?: boolean;
  showRuntimeDetails?: boolean;
}) {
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
  const directoryLabelId = useId();
  const availableClis = clis.filter(item => item.installed && item.supported !== false);
  const selectedCli = availableClis.find(item => item.id === cliId) ?? availableClis[0];
  const name = customName ?? (selectedCli ? defaultBotNameForCli(selectedCli.id, selectedCli.name) : '');
  const locked = disabled || busy || pickingDirectory;

  useEffect(() => {
    let active = true;
    void bridgeDetectClis().then(result => {
      if (!active) return;
      setClis(result);
    }).catch(cause => {
      if (active) setDetectionError(cause instanceof Error ? cause.message : '无法检测本机运行时');
    }).finally(() => {
      if (active) setDetecting(false);
    });
    return () => { active = false; };
  }, [detectionAttempt]);

  useEffect(() => { setRuntime(defaultRuntimeDraft()); }, [selectedCli?.id]);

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
      setError(cause instanceof Error ? cause.message : '无法选择工作目录，请重试');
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
      });
      if (!agent) throw new Error('创建本地 Agent 失败，请重试');
      setCustomName(null);
      setCwd('');
      setRuntime(defaultRuntimeDraft());
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '创建本地 Agent 失败，请重试');
    } finally {
      setBusy(false);
      onBusyChange?.(false);
    }
    if (agent) onCreated?.(agent);
  }

  return (
    <form className={styles.form} onSubmit={event => void add(event)} aria-label="创建本地 Agent" data-local-agent-form="">
      {detecting && (
        <LoadingRegion pending label="正在检测本机运行时…">{null}</LoadingRegion>
      )}
      {detectionError && <p role="alert" className="text-body-sm">无法检测本机运行时。{detectionError}</p>}
      {!detecting && !selectedCli && !detectionError && (
        <div className={styles.runtimeNotice}>
          <strong className="text-body">未检测到可用的本机运行时</strong>
          <p className="text-body-sm text-subtle">BubAI 桌面端已内置连接组件。请在这台电脑安装并配置一个受支持的运行时，例如 Codex CLI 或 Claude Code，然后重新检测。</p>
        </div>
      )}
      {(showRuntimeDetails || (!detecting && (!selectedCli || detectionError))) && (
        <div className={styles.actions}>
          <Button variant="outline" size="sm" disabled={locked} loading={detecting}
            data-local-agent-action="detect" onClick={detectAgain}>重新检测本机运行时</Button>
        </div>
      )}
      {showRuntimeDetails && clis.length > 0 && (
        <ul className={styles.list} aria-label="本机运行时">
          {clis.map(item => <li key={item.id} className={styles.item}>
            <strong>{item.name}</strong> · {item.installed ? item.version || '已安装' : '未安装'}
            {item.supported === false && <p className="text-body-sm text-subtle">{item.reason || '暂不支持桌面托管'}</p>}
            {item.path && <p className="text-body-sm text-subtle">{item.path}</p>}
          </li>)}
        </ul>
      )}
      {selectedCli && !detectionError && (
        <>
          <Select label="运行时" variant="field" value={selectedCli.id} disabled={locked || detecting}
            onValueChange={setCliId}
            groups={[{ label: '', options: availableClis.map(item => ({ value: item.id, label: item.name })) }]} />
          <Field label="Agent 名称">
            <Input data-local-agent-name="" value={name} onChange={event => setCustomName(event.target.value)} disabled={locked} required />
          </Field>
          <div className={styles.actions}>
            <Button variant="outline" size="sm" disabled={locked} data-local-agent-action="directory"
              aria-describedby={directoryLabelId} onClick={() => void pickDirectory()}>
              <FolderOpenIcon size={16} /> 选择工作目录
            </Button>
            <span id={directoryLabelId} className={`text-body-sm text-subtle ${styles.directory}`} title={cwd || undefined}>{cwd || '未选择目录'}</span>
          </div>
          <details className={styles.advanced}>
            <summary className="text-body-sm text-subtle">高级选项</summary>
            {channels.length ? <Select label="绑定频道" variant="field" value={channel} onValueChange={setChannel} disabled={locked}
              groups={[{ label: '', options: [{ value: '', label: '不绑定频道' }, ...channels.map(item => ({ value: item.id, label: item.name }))] }]} /> :
              <Field label="绑定频道 ID（可选）"><Input value={channel} onChange={event => setChannel(event.target.value)} disabled={locked} /></Field>}
            <AgentRuntimeFields cliId={selectedCli.id} value={runtime} onChange={setRuntime} disabled={locked} />
          </details>
        </>
      )}
      {error && <p role="alert" className="text-body-sm">{error}</p>}
      {(cancelAction || selectedCli) && (
        <div className={styles.formActions}>
          {cancelAction && <Button type="button" size="sm" variant="quiet" disabled={locked}
            data-local-agent-action="cancel" onClick={cancelAction.onClick}>{cancelAction.label}</Button>}
          {selectedCli && !detectionError && <Button data-local-agent-action="add" type="submit" size="sm" variant="primary" loading={busy}
            disabled={disabled || pickingDirectory || detecting || !cwd || !name.trim()}>
            {busy ? '正在创建…' : '创建并上线'}
          </Button>}
        </div>
      )}
    </form>
  );
}
