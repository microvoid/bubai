import { useEffect, useMemo, useRef, useState } from 'react';
import bubaiLogoUrl from '../../assets/bubai-logo.svg?no-inline';
import { Button } from '../../design-system/ui/Button';
import { Input } from '../../design-system/ui/Input';
import { HarnessIcon } from '../agent-profile/HarnessIcon';
import {
  appPickDirectory,
  bridgeAddAgent,
  bridgeDetectClis,
  bridgeDiscoverCliBots,
  bridgeDiscoverLocalProjects,
  bridgeImportCliBots,
  bridgeListAgents,
  bridgeListBotmuxAgents,
  type CliBotDiscoveryResult,
  type DetectedCli,
  type DiscoveredLocalProject,
  type LocalAgentConfig,
} from '../../shared/desktop-bridge';
import { AgentRuntimeFields } from './AgentRuntimeFields';
import {
  defaultBotNameForCli,
  defaultRuntimeDraft,
  getCliRuntimeCapabilities,
  summarizeRuntimeDraft,
  type CliRuntimeDraft,
} from './cli-runtime-options';
import styles from './DesktopOnboardingWizard.module.css';

type WizardStep = 'probing' | 'cli-bots' | 'adapters' | 'projects' | 'done';

interface AdapterDraft {
  selected: boolean;
  name: string;
  cwd: string;
  advancedOpen: boolean;
  runtime: CliRuntimeDraft;
}

export interface ProjectProvisionRequest {
  mode: 'single-group' | 'group-per-project';
  projects: Array<{ name: string; path: string }>;
}

export interface ProjectProvisionResult {
  createdChannels: Array<{ id: string; name: string }>;
  createdGroups: string[];
}

function formatRelativeTime(ms: number): string {
  if (!ms) return '最近活跃';
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 3600) return `${Math.max(1, Math.floor(diffSec / 60))} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  return `${Math.floor(diffSec / 86400)} 天前`;
}

function shortenHome(rawPath: string): string {
  return rawPath.replace(/^\/Users\/[^/]+/, '~');
}

export function DesktopOnboardingWizard({
  existingChannelNames,
  existingGroupNames,
  onProvisionProjects,
  onComplete,
}: {
  existingChannelNames: readonly string[];
  existingGroupNames: readonly string[];
  onProvisionProjects: (req: ProjectProvisionRequest) => Promise<ProjectProvisionResult>;
  onComplete: (firstChannelId?: string) => void;
}) {
  const [step, setStep] = useState<WizardStep>('probing');
  const [probeState, setProbeState] = useState({ cliBots: false, adapters: false, projects: false });
  const [cliDiscovery, setCliDiscovery] = useState<CliBotDiscoveryResult | null>(null);
  const [existingDesktopAgents, setExistingDesktopAgents] = useState<LocalAgentConfig[]>([]);
  const [detectedClis, setDetectedClis] = useState<DetectedCli[]>([]);
  const [botmuxCount, setBotmuxCount] = useState(0);
  const [projects, setProjects] = useState<DiscoveredLocalProject[]>([]);

  const [selectedCliBotIds, setSelectedCliBotIds] = useState<Set<string>>(new Set());
  const [takeoverCliDaemon, setTakeoverCliDaemon] = useState(true);

  const [defaultCwd, setDefaultCwd] = useState('');
  const [adapterDrafts, setAdapterDrafts] = useState<Record<string, AdapterDraft>>({});

  const [projectMode, setProjectMode] = useState<'single-group' | 'group-per-project'>('single-group');
  const [selectedProjectPaths, setSelectedProjectPaths] = useState<Set<string>>(new Set());

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [importedCount, setImportedCount] = useState(0);
  const [createdBots, setCreatedBots] = useState<LocalAgentConfig[]>([]);
  const [provisioned, setProvisioned] = useState<ProjectProvisionResult>({
    createdChannels: [],
    createdGroups: [],
  });

  const existingChannelsLower = useMemo(
    () => new Set(existingChannelNames.map((n) => n.trim().toLowerCase())),
    [existingChannelNames],
  );
  const existingChannelsLowerRef = useRef(existingChannelsLower);
  existingChannelsLowerRef.current = existingChannelsLower;
  const existingGroupsLower = useMemo(
    () => new Set(existingGroupNames.map((n) => n.trim().toLowerCase())),
    [existingGroupNames],
  );

  useEffect(() => {
    let active = true;
    async function probe() {
      const [cliRes, desktopAgents] = await Promise.all([
        bridgeDiscoverCliBots().catch(() => null),
        bridgeListAgents().catch(() => []),
      ]);
      if (!active) return;
      setCliDiscovery(cliRes);
      setExistingDesktopAgents(desktopAgents);
      setProbeState((prev) => ({ ...prev, cliBots: true }));

      const [clis, botmux] = await Promise.all([
        bridgeDetectClis().catch(() => []),
        bridgeListBotmuxAgents('http://127.0.0.1:7891').catch(() => null),
      ]);
      if (!active) return;
      setDetectedClis(clis);
      setBotmuxCount(botmux?.available.length ?? 0);
      setProbeState((prev) => ({ ...prev, adapters: true }));

      const discoveredProjects = await bridgeDiscoverLocalProjects().catch(() => []);
      if (!active) return;
      setProjects(discoveredProjects);
      setProbeState((prev) => ({ ...prev, projects: true }));

      const importable = (cliRes?.bots ?? []).filter(
        (b) => b.matchesCurrentServer && !b.alreadyInDesktop,
      );
      setSelectedCliBotIds(new Set(importable.map((b) => b.id)));

      const inferredCwd =
        discoveredProjects[0]?.path ||
        cliRes?.bots.find((b) => b.cwd)?.cwd ||
        desktopAgents[0]?.cwd ||
        '';
      setDefaultCwd(inferredCwd);

      const normalizeFamily = (cliId: string) => (cliId === 'codex-app' ? 'codex' : cliId);
      const existingCliSet = new Set([
        ...desktopAgents.map((a) => normalizeFamily(a.cli)),
        ...importable.map((b) => normalizeFamily(b.cli)),
      ]);
      const drafts: Record<string, AdapterDraft> = {};
      for (const item of clis) {
        if (!item.installed || item.supported === false) continue;
        drafts[item.id] = {
          selected: !existingCliSet.has(normalizeFamily(item.id)),
          name: defaultBotNameForCli(item.id, item.name),
          cwd: inferredCwd,
          advancedOpen: false,
          runtime: defaultRuntimeDraft(),
        };
      }
      setAdapterDrafts(drafts);

      const initialProjects = discoveredProjects
        .filter((p) => !existingChannelsLowerRef.current.has(p.name.toLowerCase()))
        .slice(0, 2)
        .map((p) => p.path);
      setSelectedProjectPaths(new Set(initialProjects));

      if ((cliRes?.bots.length ?? 0) > 0) {
        setStep('cli-bots');
      } else {
        setStep('adapters');
      }
    }
    void probe();
    return () => {
      active = false;
    };
  }, []);

  const hasCliBotsStep = (cliDiscovery?.bots.length ?? 0) > 0;
  const totalSteps = hasCliBotsStep ? 3 : 2;
  const currentStepIndex =
    step === 'cli-bots' ? 1 : step === 'adapters' ? (hasCliBotsStep ? 2 : 1) : totalSteps;

  const installedSupportedClis = useMemo(
    () => detectedClis.filter((item) => item.installed && item.supported !== false),
    [detectedClis],
  );
  const uninstalledClis = useMemo(
    () => detectedClis.filter((item) => !item.installed && item.supported !== false),
    [detectedClis],
  );
  const selectedAdapters = useMemo(
    () => installedSupportedClis.filter((item) => adapterDrafts[item.id]?.selected),
    [installedSupportedClis, adapterDrafts],
  );

  async function pickDefaultDirectory() {
    const dir = await appPickDirectory().catch(() => null);
    if (!dir) return;
    setDefaultCwd(dir);
    setAdapterDrafts((prev) => {
      const next: Record<string, AdapterDraft> = {};
      for (const [key, val] of Object.entries(prev)) {
        next[key] = { ...val, cwd: val.cwd || dir };
      }
      return next;
    });
  }

  async function pickAdapterDirectory(cliId: string) {
    const dir = await appPickDirectory().catch(() => null);
    if (!dir) return;
    setAdapterDrafts((prev) =>
      prev[cliId] ? { ...prev, [cliId]: { ...prev[cliId], cwd: dir } } : prev,
    );
  }

  async function handleStep1Next() {
    setError(null);
    if (selectedCliBotIds.size === 0 || !takeoverCliDaemon) {
      setStep('adapters');
      return;
    }
    setBusy(true);
    try {
      const result = await bridgeImportCliBots({
        botIds: Array.from(selectedCliBotIds),
        takeover: takeoverCliDaemon,
      });
      setImportedCount(result?.importedCount ?? 0);
      const refreshed = await bridgeListAgents().catch(() => existingDesktopAgents);
      setExistingDesktopAgents(refreshed);
      setStep('adapters');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '导入 BubCLI Bot 失败，请重试');
    } finally {
      setBusy(false);
    }
  }

  async function handleStep2Next() {
    setError(null);
    if (selectedAdapters.length === 0) {
      setStep(projects.length > 0 ? 'projects' : 'done');
      return;
    }
    for (const item of selectedAdapters) {
      const draft = adapterDrafts[item.id];
      if (!draft?.name.trim() || !(draft.cwd || defaultCwd)) {
        setError(`请为 ${item.name} 填写名称并选择工作目录`);
        return;
      }
    }
    setBusy(true);
    try {
      const added: LocalAgentConfig[] = [];
      for (const item of selectedAdapters) {
        const draft = adapterDrafts[item.id];
        const caps = getCliRuntimeCapabilities(item.id);
        const created = await bridgeAddAgent({
          name: draft.name.trim(),
          cli: item.id,
          cwd: draft.cwd || defaultCwd,
          permission: draft.runtime.permission,
          ...(caps.supportsModel && draft.runtime.model.trim()
            ? { model: draft.runtime.model.trim() }
            : {}),
          ...(caps.efforts.length && draft.runtime.reasoningEffort
            ? { reasoningEffort: draft.runtime.reasoningEffort }
            : {}),
          ...(caps.serviceTiers.length && draft.runtime.serviceTier
            ? { serviceTier: draft.runtime.serviceTier }
            : {}),
        });
        if (created) added.push(created);
      }
      setCreatedBots(added);
      setStep(projects.length > 0 ? 'projects' : 'done');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '初始化本地 Agent 失败，请重试');
    } finally {
      setBusy(false);
    }
  }

  async function handleStep3Next() {
    setError(null);
    const chosen = projects
      .filter((p) => selectedProjectPaths.has(p.path))
      .map((p) => ({ name: p.name, path: p.path }));
    if (chosen.length === 0) {
      setStep('done');
      return;
    }
    setBusy(true);
    try {
      const res = await onProvisionProjects({ mode: projectMode, projects: chosen });
      setProvisioned(res);
      setStep('done');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '创建项目频道失败，请重试');
    } finally {
      setBusy(false);
    }
  }

  const selectedProjectsList = useMemo(
    () => projects.filter((p) => selectedProjectPaths.has(p.path)),
    [projects, selectedProjectPaths],
  );
  const totalAgentsReady = existingDesktopAgents.length + createdBots.length;

  function renderStepDots() {
    return (
      <div className={styles.stepDots} aria-label={`步骤 ${currentStepIndex} / ${totalSteps}`}>
        {Array.from({ length: totalSteps }, (_, idx) => (
          <span
            key={idx}
            className={`${styles.stepDot} ${idx + 1 === currentStepIndex ? styles.stepDotActive : ''}`}
          />
        ))}
      </div>
    );
  }

  return (
    <div
      className={styles.backdrop}
      data-desktop-onboarding=""
      data-onboarding-step={step}
      role="dialog"
      aria-modal="true"
      aria-label="BubAI Desktop 首次启动引导"
    >
      <header className={styles.titlebar} data-tauri-drag-region="">
        <span className={styles.brand}>
          <img className={styles.logo} src={bubaiLogoUrl} alt="BubAI" draggable={false} />
          <span>BubAI</span>
        </span>
        <div className={styles.headerRight}>
          {step !== 'probing' && step !== 'done' && (
            <button
              type="button"
              className={styles.skipLink}
              disabled={busy}
              data-onboarding-skip=""
              onClick={() => onComplete()}
            >
              跳过引导
            </button>
          )}
        </div>
      </header>

      <div className={styles.stage}>
        {step === 'probing' && (
          <section className={`${styles.card} ${styles.centeredCard}`}>
            <img
              src={bubaiLogoUrl}
              alt="BubAI"
              style={{ width: 40, height: 40, borderRadius: 10 }}
              draggable={false}
            />
            <div style={{ display: 'grid', gap: 6 }}>
              <h1 className={styles.title}>正在准备本地 Agent 环境</h1>
              <p className={styles.subtitle}>自动探测本机 BubCLI 配置、AI CLI 与活跃项目</p>
            </div>
            <div className={styles.probeList}>
              <div className={styles.probeRow}>
                <span>{probeState.cliBots ? '✓' : '◌'}</span>
                <span>读取 ~/.bubai 配置</span>
              </div>
              <div className={styles.probeRow}>
                <span>{probeState.adapters ? '✓' : '◌'}</span>
                <span>检测已安装的 AI CLI</span>
              </div>
              <div className={styles.probeRow}>
                <span>{probeState.projects ? '✓' : '◌'}</span>
                <span>扫描本地活跃 Git 项目</span>
              </div>
            </div>
          </section>
        )}

        {step === 'cli-bots' && cliDiscovery && (
          <section className={styles.card}>
            <div className={styles.cardHeader}>
              <span className={styles.kicker}>步骤 {currentStepIndex} / {totalSteps}</span>
              <h1 className={styles.title}>发现 {cliDiscovery.bots.length} 个已有 BubCLI Bot</h1>
              <p className={styles.subtitle}>
                来自 <code className={styles.monoPath}>{cliDiscovery.configPath}</code>，可平滑导入到桌面端后台托管。
              </p>
            </div>

            <div className={styles.cardBody}>
              {error && <div role="alert" className={styles.errorBox}>{error}</div>}

              <div className={styles.segmented} role="radiogroup" aria-label="接管方式">
                <button
                  type="button"
                  role="radio"
                  aria-checked={takeoverCliDaemon}
                  className={`${styles.segmentBtn} ${takeoverCliDaemon ? styles.segmentBtnActive : ''}`}
                  onClick={() => setTakeoverCliDaemon(true)}
                >
                  桌面端托管（推荐）
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={!takeoverCliDaemon}
                  className={`${styles.segmentBtn} ${!takeoverCliDaemon ? styles.segmentBtnActive : ''}`}
                  onClick={() => setTakeoverCliDaemon(false)}
                >
                  保持终端 BubCLI 运行
                </button>
              </div>
              <p className={styles.segmentHint}>
                {takeoverCliDaemon
                  ? '关闭窗口后自动驻留菜单栏保持在线；将平滑停止原终端 bub 进程，原配置保留。'
                  : '桌面端不会改动或停止终端里的 bub 进程。'}
              </p>

              <ul className={styles.groupList} aria-label="已探测到的 BubCLI Bot">
                {cliDiscovery.bots.map((bot) => {
                  const disabled = !bot.matchesCurrentServer || bot.alreadyInDesktop || busy;
                  const checked = selectedCliBotIds.has(bot.id);
                  const toggle = () => {
                    if (disabled) return;
                    setSelectedCliBotIds((prev) => {
                      const next = new Set(prev);
                      if (next.has(bot.id)) next.delete(bot.id);
                      else next.add(bot.id);
                      return next;
                    });
                  };
                  return (
                    <li
                      key={bot.id}
                      className={`${styles.listRow} ${!bot.matchesCurrentServer || bot.alreadyInDesktop ? styles.listRowMuted : ''}`}
                    >
                      <div
                        className={`${styles.rowMain} ${disabled ? styles.rowMainDisabled : ''}`}
                        onClick={toggle}
                      >
                        <div className={styles.iconTile}>
                          <HarnessIcon cliId={bot.cli} size={18} />
                        </div>
                        <div className={styles.rowText}>
                          <div className={styles.rowTitleLine}>
                            <span className={styles.rowTitle}>{bot.name}</span>
                            <span className={styles.tag}>{bot.cli}</span>
                          </div>
                          <span className={styles.monoPath}>{shortenHome(bot.cwd)}</span>
                        </div>
                        {bot.alreadyInDesktop ? (
                          <span className={styles.tag}>已导入</span>
                        ) : !bot.matchesCurrentServer ? (
                          <span className={`${styles.tag} ${styles.tagWarn}`}>其他服务器</span>
                        ) : cliDiscovery.cliDaemonRunning ? (
                          <span className={`${styles.statusDot} ${styles.statusDotOnline}`}>
                            <span className={styles.dot} />
                            运行中
                          </span>
                        ) : (
                          <span className={styles.statusDot}>未运行</span>
                        )}
                        <button
                          type="button"
                          role="checkbox"
                          aria-checked={checked}
                          aria-label={`选择 ${bot.name}`}
                          disabled={disabled}
                          data-onboarding-cli-bot={bot.id}
                          className={`${styles.checkBtn} ${checked ? styles.checkBtnChecked : ''}`}
                          onClick={(event) => {
                            event.stopPropagation();
                            toggle();
                          }}
                        >
                          ✓
                        </button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            </div>

            <footer className={styles.cardFooter}>
              {renderStepDots()}
              <div className={styles.footerActions}>
                <Button size="sm" variant="quiet" disabled={busy} onClick={() => setStep('adapters')}>
                  跳过
                </Button>
                <Button
                  size="sm"
                  variant="primary"
                  loading={busy}
                  data-onboarding-next="cli-bots"
                  onClick={() => void handleStep1Next()}
                >
                  {takeoverCliDaemon && selectedCliBotIds.size > 0
                    ? `导入 ${selectedCliBotIds.size} 个并继续`
                    : '继续'}
                </Button>
              </div>
            </footer>
          </section>
        )}

        {step === 'adapters' && (
          <section className={styles.card}>
            <div className={styles.cardHeader}>
              <span className={styles.kicker}>步骤 {currentStepIndex} / {totalSteps}</span>
              <h1 className={styles.title}>初始化本机 Agent</h1>
              <p className={styles.subtitle}>
                勾选已安装的 CLI 一键接入工作台；默认跟随 CLI 自身模型，可展开「高级」微调模型与推理强度。
              </p>
            </div>

            <div className={styles.cardBody}>
              {error && <div role="alert" className={styles.errorBox}>{error}</div>}

              <div className={styles.dirBar}>
                <div className={styles.dirBarLeft}>
                  <span className={styles.dirLabel}>默认目录</span>
                  <span className={styles.monoPath}>
                    {defaultCwd ? shortenHome(defaultCwd) : '未选择'}
                  </span>
                </div>
                <button
                  type="button"
                  className={styles.textBtn}
                  disabled={busy}
                  data-onboarding-pick-default-cwd=""
                  onClick={() => void pickDefaultDirectory()}
                >
                  更改
                </button>
              </div>

              {installedSupportedClis.length > 0 ? (
                <ul className={styles.groupList} aria-label="已安装的 Adapter">
                  {installedSupportedClis.map((item) => {
                    const draft = adapterDrafts[item.id] ?? {
                      selected: false,
                      name: defaultBotNameForCli(item.id, item.name),
                      cwd: defaultCwd,
                      advancedOpen: false,
                      runtime: defaultRuntimeDraft(),
                    };
                    const caps = getCliRuntimeCapabilities(item.id);
                    const hasAdvanced =
                      caps.supportsModel || caps.efforts.length > 0 || caps.serviceTiers.length > 0;
                    const toggleSelected = () => {
                      if (busy) return;
                      setAdapterDrafts((prev) => ({
                        ...prev,
                        [item.id]: { ...draft, selected: !draft.selected },
                      }));
                    };
                    return (
                      <li key={item.id} className={styles.listRow} data-onboarding-adapter={item.id}>
                        <div className={styles.rowMain} onClick={toggleSelected}>
                          <div className={styles.iconTile}>
                            <HarnessIcon cliId={item.id} size={18} />
                          </div>
                          <div className={styles.rowText}>
                            <div className={styles.rowTitleLine}>
                              <span className={styles.rowTitle}>{item.name}</span>
                              {item.version && <span className={styles.tag}>{item.version}</span>}
                            </div>
                            <span className={styles.rowMeta}>
                              {draft.selected
                                ? summarizeRuntimeDraft(item.id, draft.runtime)
                                : item.path
                                  ? shortenHome(item.path)
                                  : '已安装，点击勾选接入'}
                            </span>
                          </div>
                          <button
                            type="button"
                            role="checkbox"
                            aria-checked={draft.selected}
                            aria-label={`选择 ${item.name}`}
                            disabled={busy}
                            data-onboarding-adapter-toggle={item.id}
                            className={`${styles.checkBtn} ${draft.selected ? styles.checkBtnChecked : ''}`}
                            onClick={(event) => {
                              event.stopPropagation();
                              toggleSelected();
                            }}
                          >
                            ✓
                          </button>
                        </div>

                        {draft.selected && (
                          <div className={styles.adapterConfig}>
                            <div className={styles.adapterConfigTop}>
                              <div className={styles.nameWrap}>
                                <Input
                                  controlSize="sm"
                                  value={draft.name}
                                  onChange={(event) =>
                                    setAdapterDrafts((prev) => ({
                                      ...prev,
                                      [item.id]: { ...draft, name: event.target.value },
                                    }))
                                  }
                                  placeholder="Bot 名称"
                                  disabled={busy}
                                  data-onboarding-adapter-name={item.id}
                                />
                              </div>
                              <button
                                type="button"
                                className={styles.textBtn}
                                disabled={busy}
                                onClick={() => void pickAdapterDirectory(item.id)}
                              >
                                目录
                              </button>
                              {hasAdvanced && (
                                <button
                                  type="button"
                                  className={styles.textBtn}
                                  disabled={busy}
                                  data-onboarding-adapter-advanced={item.id}
                                  onClick={() =>
                                    setAdapterDrafts((prev) => ({
                                      ...prev,
                                      [item.id]: { ...draft, advancedOpen: !draft.advancedOpen },
                                    }))
                                  }
                                >
                                  {draft.advancedOpen ? '收起 ▴' : '高级 ▾'}
                                </button>
                              )}
                            </div>

                            {draft.advancedOpen && (
                              <div className={styles.advancedDrawer}>
                                <AgentRuntimeFields
                                  cliId={item.id}
                                  value={draft.runtime}
                                  disabled={busy}
                                  onChange={(runtime) =>
                                    setAdapterDrafts((prev) => ({
                                      ...prev,
                                      [item.id]: { ...draft, runtime },
                                    }))
                                  }
                                />
                              </div>
                            )}
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>
              ) : (
                <div className={styles.subtleNote}>
                  暂未检测到已安装的 AI CLI，安装后可随时在「设置 → 本地 Agent」中添加。
                </div>
              )}

              {botmuxCount > 0 && (
                <div className={styles.subtleNote}>
                  检测到本机 Botmux 运行中（{botmuxCount} 个 Agent），完成后可在「设置 → Botmux」关联。
                </div>
              )}

              {uninstalledClis.length > 0 && (
                <details className={styles.detailsMuted}>
                  <summary>
                    其他支持的 Adapter（{uninstalledClis.map((c) => c.name).join(' · ')}）
                  </summary>
                </details>
              )}
            </div>

            <footer className={styles.cardFooter}>
              <div className={styles.footerActions}>
                {hasCliBotsStep ? (
                  <Button size="sm" variant="quiet" disabled={busy} onClick={() => setStep('cli-bots')}>
                    上一步
                  </Button>
                ) : (
                  renderStepDots()
                )}
              </div>
              <div className={styles.footerActions}>
                <Button
                  size="sm"
                  variant="quiet"
                  disabled={busy}
                  onClick={() => setStep(projects.length > 0 ? 'projects' : 'done')}
                >
                  跳过
                </Button>
                <Button
                  size="sm"
                  variant="primary"
                  loading={busy}
                  data-onboarding-next="adapters"
                  onClick={() => void handleStep2Next()}
                >
                  {selectedAdapters.length > 0
                    ? `初始化 ${selectedAdapters.length} 个`
                    : '继续'}
                </Button>
              </div>
            </footer>
          </section>
        )}

        {step === 'projects' && (
          <section className={styles.card}>
            <div className={styles.cardHeader}>
              <span className={styles.kicker}>步骤 {currentStepIndex} / {totalSteps}</span>
              <h1 className={styles.title}>为活跃项目创建频道</h1>
              <p className={styles.subtitle}>
                从 Codex / Claude / BubCLI 筛选出近期活跃 Git 仓库，已自动过滤临时目录。
              </p>
            </div>

            <div className={styles.cardBody}>
              {error && <div role="alert" className={styles.errorBox}>{error}</div>}

              <div className={styles.segmented} role="radiogroup" aria-label="频道组织方式">
                <button
                  type="button"
                  role="radio"
                  aria-checked={projectMode === 'single-group'}
                  data-onboarding-project-mode="single-group"
                  className={`${styles.segmentBtn} ${
                    projectMode === 'single-group' ? styles.segmentBtnActive : ''
                  }`}
                  onClick={() => setProjectMode('single-group')}
                >
                  归入「本地项目」分组（推荐）
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={projectMode === 'group-per-project'}
                  data-onboarding-project-mode="group-per-project"
                  className={`${styles.segmentBtn} ${
                    projectMode === 'group-per-project' ? styles.segmentBtnActive : ''
                  }`}
                  onClick={() => setProjectMode('group-per-project')}
                >
                  每项目建独立 Group
                </button>
              </div>

              <ul className={styles.groupList} aria-label="推荐的本地项目">
                {projects.map((project) => {
                  const exists =
                    projectMode === 'single-group'
                      ? existingChannelsLower.has(project.name.toLowerCase())
                      : existingGroupsLower.has(project.name.toLowerCase());
                  const checked = selectedProjectPaths.has(project.path);
                  const toggle = () => {
                    if (busy) return;
                    setSelectedProjectPaths((prev) => {
                      const next = new Set(prev);
                      if (next.has(project.path)) next.delete(project.path);
                      else next.add(project.path);
                      return next;
                    });
                  };
                  return (
                    <li key={project.path} className={styles.listRow}>
                      <div className={styles.rowMain} onClick={toggle}>
                        <div className={styles.iconTile}>#</div>
                        <div className={styles.rowText}>
                          <div className={styles.rowTitleLine}>
                            <span className={styles.rowTitle}>{project.name}</span>
                            {project.sources.map((src) => (
                              <span key={src} className={styles.tag}>
                                {src}
                              </span>
                            ))}
                            {exists && (
                              <span className={`${styles.tag} ${styles.tagWarn}`}>已存在</span>
                            )}
                          </div>
                          <span className={styles.monoPath}>
                            {shortenHome(project.path)} · {formatRelativeTime(project.lastActiveMs)}
                          </span>
                        </div>
                        <button
                          type="button"
                          role="checkbox"
                          aria-checked={checked}
                          aria-label={`选择项目 ${project.name}`}
                          disabled={busy}
                          data-onboarding-project={project.name}
                          className={`${styles.checkBtn} ${checked ? styles.checkBtnChecked : ''}`}
                          onClick={(event) => {
                            event.stopPropagation();
                            toggle();
                          }}
                        >
                          ✓
                        </button>
                      </div>
                    </li>
                  );
                })}
              </ul>

              <div className={styles.sidebarPreview} data-onboarding-sidebar-preview="">
                <span className={styles.previewLabel}>侧边栏预览</span>
                {selectedProjectsList.length === 0 ? (
                  <span className={styles.rowMeta}>未勾选项目，将直接进入现有工作台</span>
                ) : projectMode === 'single-group' ? (
                  <div className={styles.previewGroup}>
                    <span className={styles.previewGroupTitle}>▾ 本地项目</span>
                    <div className={styles.previewChannels}>
                      {selectedProjectsList.map((p) => (
                        <span key={p.path} className={styles.previewChannelPill}>
                          # {p.name}
                        </span>
                      ))}
                    </div>
                  </div>
                ) : (
                  <div className={styles.previewGroup}>
                    <div className={styles.previewChannels}>
                      {selectedProjectsList.map((p) => (
                        <span key={p.path} className={styles.previewChannelPill}>
                          ▾ {p.name} / #{p.name}-general
                        </span>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            </div>

            <footer className={styles.cardFooter}>
              <Button size="sm" variant="quiet" disabled={busy} onClick={() => setStep('adapters')}>
                上一步
              </Button>
              <div className={styles.footerActions}>
                <Button size="sm" variant="quiet" disabled={busy} onClick={() => setStep('done')}>
                  跳过
                </Button>
                <Button
                  size="sm"
                  variant="primary"
                  loading={busy}
                  data-onboarding-next="projects"
                  onClick={() => void handleStep3Next()}
                >
                  {selectedProjectsList.length > 0 ? '创建并完成' : '完成'}
                </Button>
              </div>
            </footer>
          </section>
        )}

        {step === 'done' && (
          <section className={`${styles.card} ${styles.centeredCard}`}>
            <div className={styles.doneBadge}>✓</div>
            <div style={{ display: 'grid', gap: 6 }}>
              <h1 className={styles.title}>准备就绪</h1>
              <p className={styles.subtitle}>
                关闭窗口后 BubAI 会驻留顶部菜单栏，本地 Agent 保持在线。
              </p>
            </div>
            <div className={styles.summaryList}>
              <div className={styles.summaryItem}>
                <span className={styles.summaryKey}>本地 Agent</span>
                <strong>
                  {totalAgentsReady} 个
                  {(importedCount > 0 || createdBots.length > 0) && (
                    <>
                      {' '}
                      （
                      {[
                        importedCount > 0 ? `导入 ${importedCount}` : '',
                        createdBots.length > 0 ? `新建 ${createdBots.length}` : '',
                      ]
                        .filter(Boolean)
                        .join(' / ')}
                      ）
                    </>
                  )}
                </strong>
              </div>
              {provisioned.createdGroups.length > 0 && (
                <div className={styles.summaryItem}>
                  <span className={styles.summaryKey}>新建分组</span>
                  <strong>{provisioned.createdGroups.join('、')}</strong>
                </div>
              )}
              {provisioned.createdChannels.length > 0 && (
                <div className={styles.summaryItem}>
                  <span className={styles.summaryKey}>新建频道</span>
                  <strong>{provisioned.createdChannels.map((c) => `#${c.name}`).join('  ')}</strong>
                </div>
              )}
            </div>
            <Button
              variant="primary"
              data-onboarding-finish=""
              onClick={() => onComplete(provisioned.createdChannels[0]?.id)}
            >
              {provisioned.createdChannels[0]
                ? `进入 #${provisioned.createdChannels[0].name}`
                : '进入工作台'}
            </Button>
          </section>
        )}
      </div>
    </div>
  );
}
