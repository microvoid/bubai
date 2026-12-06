import { useEffect, useId, useState, type FormEvent } from 'react';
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
import { HarnessIcon } from '../agent-profile/HarnessIcon';
import { ensureDesktopBridgeSession } from '../auth/auth-client';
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
        if (active) setDetectionError(cause instanceof Error ? cause.message : '无法检测本机运行时');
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

  const selectedChannelName = channels.find(item => item.id === channel)?.name ?? channel.trim();
  const advancedSummary = [
    runtime.permission,
    runtime.serviceTier || null,
    selectedChannelName ? `#${selectedChannelName}` : null,
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <form className={styles.form} onSubmit={event => void add(event)} aria-label="创建本地 Agent" data-local-agent-form="">
      {detecting && <LoadingRegion pending label="正在检测本机运行时…">{null}</LoadingRegion>}
      {detectionError && <p role="alert" className={styles.errorBanner}>无法检测本机运行时。{detectionError}</p>}

      {!detecting && !selectedCli && !detectionError && (
        <div className={styles.runtimeNotice}>
          <strong className="text-body">未检测到可用的本机运行时</strong>
          <p className="text-body-sm text-subtle" style={{ margin: 0 }}>
            请在这台电脑安装并配置一个受支持的运行时（如 Codex CLI、Claude Code 或 Antigravity），然后重新检测。
          </p>
          <div className={styles.actions} style={{ marginBlockStart: 6 }}>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={locked}
              loading={detecting}
              data-local-agent-action="detect"
              onClick={detectAgain}
            >
              <ArrowClockwiseIcon size={14} aria-hidden="true" />
              重新检测本机运行时
            </Button>
          </div>
        </div>
      )}

      {selectedCli && !detectionError && (
        <>
          <div className={styles.fieldGrid}>
            <Select
              label="运行时"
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
            <Field label="Agent 名称">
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

          <Field label="工作目录">
            <div className={styles.directoryPicker} data-has-value={cwd ? '' : undefined}>
              <span
                id={directoryLabelId}
                className={cwd ? styles.directoryValue : styles.directoryPlaceholder}
                title={cwd || undefined}
              >
                {cwd ? formatDisplayPath(cwd) : '选择 Agent 的项目根目录'}
              </span>
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={locked}
                data-local-agent-action="directory"
                aria-describedby={directoryLabelId}
                onClick={() => void pickDirectory()}
              >
                <FolderOpenIcon size={14} /> {cwd ? '更换' : '选择目录'}
              </Button>
            </div>
          </Field>

          <details className={styles.advanced}>
            <summary className={styles.advancedSummary}>
              <span className={styles.advancedTitle}>
                <CaretDownIcon size={14} className={styles.advancedChevron} />
                <span>高级选项</span>
              </span>
              <span className={styles.advancedMeta}>{advancedSummary}</span>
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
                  label="绑定频道"
                  variant="field"
                  value={channel}
                  onValueChange={setChannel}
                  disabled={locked}
                  groups={[{
                    label: '',
                    options: [
                      { value: '', label: '不绑定频道' },
                      ...channels.map(item => ({ value: item.id, label: `#${item.name}` })),
                    ],
                  }]}
                />
              ) : (
                <Field label="绑定频道 ID（可选）">
                  <Input value={channel} onChange={event => setChannel(event.target.value)} disabled={locked} />
                </Field>
              )}
            </div>
          </details>
        </>
      )}

      {showRuntimeDetails && (clis.length > 0 || detectionError) && (
        <details className={styles.advanced}>
          <summary className={styles.advancedSummary}>
            <span className={styles.advancedTitle}>
              <CaretDownIcon size={14} className={styles.advancedChevron} aria-hidden="true" />
              <CpuIcon size={14} aria-hidden="true" />
              <span>本机运行时环境</span>
              <span className={styles.countBadge}>
                {detecting ? '…' : `${availableClis.length}/${clis.length}`}
              </span>
            </span>
            <Button
              type="button"
              variant="quiet"
              size="xs"
              disabled={locked}
              loading={detecting}
              data-local-agent-action="detect"
              onClick={event => {
                event.preventDefault();
                event.stopPropagation();
                detectAgain();
              }}
            >
              <ArrowClockwiseIcon size={13} aria-hidden="true" />
              重新检测
            </Button>
          </summary>
          <div className={styles.runtimeBody}>
            {clis.length > 0 && (
              <ul className={styles.runtimeList} aria-label="本机运行时">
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
                          <p className={styles.agentPath}>{item.reason || '暂不支持桌面托管'}</p>
                        )}
                        {item.path && (
                          <p className={styles.agentPath} title={item.path}>
                            {formatDisplayPath(item.path)}
                          </p>
                        )}
                      </div>
                    </div>
                    <span className={`${styles.tag} ${item.installed ? styles.tagOk : ''}`}>
                      {item.installed ? '已安装' : '未安装'}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </details>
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
              {busy ? '正在创建…' : '创建并上线'}
            </Button>
          )}
        </div>
      )}
    </form>
  );
}
