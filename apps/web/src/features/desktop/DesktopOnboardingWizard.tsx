import { useCallback, useEffect, useMemo, useState } from 'react';
import { Button } from '../../design-system/ui/Button';
import { Checkbox } from '../../design-system/ui/Checkbox';
import { Dialog } from '../../design-system/ui/Dialog';
import { HarnessIcon } from '../agent-profile/HarnessIcon';
import { syncDesktopBridgeSession } from '../auth/auth-client';
import { bridgeDiscoverCliBots, bridgeImportCliBots, type CliBotDiscoveryResult } from '../../shared/desktop-bridge';
import { LocalAgentForm } from './LocalAgentForm';
import styles from './DesktopOnboardingWizard.module.css';

type WizardStep = 'probing' | 'welcome' | 'cli-bots' | 'create';

function importableAgentIds(discovery: CliBotDiscoveryResult | null): string[] {
  return discovery?.bots
    .filter(bot => bot.matchesCurrentServer && !bot.alreadyInDesktop)
    .map(bot => bot.id) ?? [];
}

export function DesktopOnboardingWizard({
  mode,
  userId,
  channels,
  onClose,
}: {
  mode: 'onboarding' | 'new-agent';
  userId: string;
  channels: readonly { id: string; name: string }[];
  onClose: (agentAdded: boolean) => void;
}) {
  const onboarding = mode === 'onboarding';
  const [step, setStep] = useState<WizardStep>(onboarding ? 'probing' : 'create');
  const [discovery, setDiscovery] = useState<CliBotDiscoveryResult | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [takeover, setTakeover] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [imported, setImported] = useState(false);
  const importableIds = useMemo(() => importableAgentIds(discovery), [discovery]);

  useEffect(() => {
    if (step !== 'probing') return;
    let active = true;
    // Agent matching needs the native profile, even if starting its bridge failed.
    void syncDesktopBridgeSession(userId).catch(() => {}).then(bridgeDiscoverCliBots).then(result => {
      if (!active) return;
      const ids = importableAgentIds(result);
      setDiscovery(result);
      setSelectedIds(new Set(ids));
      setStep(ids.length ? 'cli-bots' : 'welcome');
    }).catch(() => {
      if (!active) return;
      setError('无法读取本机已有的 Agent 配置。你可以重试或继续创建。');
      setStep('welcome');
    });
    return () => { active = false; };
  }, [step, userId]);

  const toggleAll = useCallback(() => {
    setSelectedIds(previous => previous.size === importableIds.length ? new Set() : new Set(importableIds));
  }, [importableIds]);

  useEffect(() => {
    if (step !== 'cli-bots' || busy) return;
    const handleKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'a') {
        event.preventDefault();
        toggleAll();
      }
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [step, busy, toggleAll]);

  const retry = () => {
    setError(null);
    setStep('probing');
  };

  const close = useCallback(() => onClose(imported), [imported, onClose]);
  const advance = () => {
    setError(null);
    setStep('create');
  };

  const select = (id: string, checked: boolean) => {
    setSelectedIds(previous => {
      const next = new Set(previous);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  };

  async function importAgents() {
    setError(null);
    setBusy(true);
    try {
      const result = await bridgeImportCliBots({ botIds: [...selectedIds], takeover });
      if (!result?.importedCount) throw new Error('没有导入 Agent，请重试。');
      setImported(true);
      advance();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '导入本机 Agent 失败，请重试。');
    } finally {
      setBusy(false);
    }
  }

  const title = step === 'create' ? '创建本地 Agent'
    : step === 'cli-bots' ? '导入本机的 Agent' : '设置你的本地 Agent';
  const description = step === 'create'
    ? '选择一个已安装的运行时和工作目录，由 BubAI 桌面端负责启动 Agent。'
    : step === 'cli-bots'
      ? '把已有的 Agent 导入桌面端，继续使用原来的工作目录和运行参数。'
      : '在这台电脑上运行 Agent，再从工作区和它对话。桌面端已内置 BubAI Bridge。';

  return (
    <Dialog
      open
      onOpenChange={open => { if (!open) close(); }}
      title={title}
      description={description}
      dismissOnOutsideClick={false}
      preventClose={busy}
      closeLabel={onboarding ? '跳过引导' : '关闭'}
      actions={step === 'cli-bots' ? (
        <>
          <Button variant="quiet" data-onboarding-skip-import="" disabled={busy} onClick={advance}>
            跳过导入
          </Button>
          <Button variant="primary" data-onboarding-next="cli-bots" loading={busy}
            disabled={busy || !selectedIds.size} onClick={() => void importAgents()}>
            导入并继续
          </Button>
        </>
      ) : step === 'probing' || step === 'welcome' ? (
        <>
          <Button variant="quiet" data-onboarding-skip="" onClick={close}>稍后设置</Button>
          <Button variant="primary" data-onboarding-next="welcome" onClick={advance}>下一步</Button>
        </>
      ) : undefined}
    >
      <div
        className={styles.flow}
        data-desktop-agent-setup={mode}
        data-desktop-onboarding={onboarding ? '' : undefined}
        data-onboarding-step={step}
      >
        {onboarding && (
          <p className="text-caption text-subtle" role="status">
            第 {step === 'create' ? '2' : '1'} 步，共 2 步
          </p>
        )}
        {step === 'probing' && <p className="text-body" role="status">正在查找本机可导入的 Agent…</p>}
        {step === 'welcome' && !error && (
          <p className="text-body">
            本机没有可导入到当前服务器的 Agent。下一步可以用 Codex、Claude Code 等已安装的运行时创建一个。
          </p>
        )}
        {error && <p className="text-body text-danger" role="alert">{error}</p>}
        {step === 'welcome' && error && (
          <Button variant="outline" size="sm" onClick={retry}>重新检查</Button>
        )}
        {step === 'cli-bots' && discovery && (
          <>
            <div className={styles.importToolbar}>
              <span className="text-caption text-subtle">已选 {selectedIds.size} / {importableIds.length}</span>
              <Button variant="quiet" size="xs" data-onboarding-select-all="" disabled={busy} onClick={toggleAll}>
                {selectedIds.size === importableIds.length ? '取消全选' : '全选'}
              </Button>
            </div>
            <ul className={styles.importList} aria-label="本机已有的 Agent">
              {discovery.bots.map(bot => {
                const unavailable = bot.alreadyInDesktop || !bot.matchesCurrentServer;
                return (
                  <li key={bot.id} className={styles.importRow}>
                    <Checkbox
                      checked={selectedIds.has(bot.id)}
                      onCheckedChange={checked => select(bot.id, checked)}
                      disabled={busy || unavailable}
                      data-onboarding-cli-bot={bot.id}
                      label={
                        <span className={styles.agent}>
                          <HarnessIcon cliId={bot.cli} size={18} />
                          <span className={styles.agentDetails}>
                            <span className="text-label">{bot.name}</span>
                            <span className="text-caption text-subtle">
                              {bot.cli}{bot.cwd ? ` · ${bot.cwd.replace(/^\/Users\/[^/]+/, '~')}` : ''}
                            </span>
                            {unavailable && (
                              <span className="text-caption text-subtle">
                                {bot.alreadyInDesktop ? '已导入' : '其他服务器'}
                              </span>
                            )}
                          </span>
                        </span>
                      }
                    />
                  </li>
                );
              })}
            </ul>
            {discovery.cliDaemonRunning && (
              <Checkbox
                checked={takeover}
                disabled={busy}
                onCheckedChange={setTakeover}
                label="停止原终端的 BubAI 进程，改由桌面端托管"
              />
            )}
          </>
        )}
        {step === 'create' && (
          <>
            {imported && <p className="text-body" role="status">已导入本机 Agent。你也可以再创建一个。</p>}
            <LocalAgentForm
              userId={userId}
              channels={channels}
              onBusyChange={setBusy}
              onCreated={() => onClose(true)}
              cancelAction={{ label: onboarding ? (imported ? '完成设置' : '稍后设置') : '取消', onClick: close }}
            />
          </>
        )}
      </div>
    </Dialog>
  );
}
