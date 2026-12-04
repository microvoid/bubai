import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import bubaiLogoUrl from '../../assets/bubai-logo.svg?no-inline';
import { Button } from '../../design-system/ui/Button';
import { HarnessIcon } from '../agent-profile/HarnessIcon';
import {
  bridgeDiscoverCliBots,
  bridgeImportCliBots,
  type CliBotDiscoveryResult,
} from '../../shared/desktop-bridge';
import styles from './DesktopOnboardingWizard.module.css';

type WizardStep = 'probing' | 'cli-bots' | 'empty';

function shortenHome(rawPath: string): string {
  return rawPath.replace(/^\/Users\/[^/]+/, '~');
}

export function DesktopOnboardingWizard({
  manual = false,
  onComplete,
}: {
  manual?: boolean;
  onComplete: () => void;
}) {
  const [step, setStep] = useState<WizardStep>('probing');
  const [cliDiscovery, setCliDiscovery] = useState<CliBotDiscoveryResult | null>(null);
  const [selectedCliBotIds, setSelectedCliBotIds] = useState<Set<string>>(new Set());
  const [takeoverCliDaemon, setTakeoverCliDaemon] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showBottomFade, setShowBottomFade] = useState(false);

  const listRef = useRef<HTMLUListElement | null>(null);
  const onCompleteRef = useRef(onComplete);
  onCompleteRef.current = onComplete;

  useEffect(() => {
    let active = true;
    async function probe() {
      const cliRes = await bridgeDiscoverCliBots().catch(() => null);
      if (!active) return;
      setCliDiscovery(cliRes);

      const bots = cliRes?.bots ?? [];
      if (bots.length === 0) {
        if (manual) {
          setStep('empty');
        } else {
          onCompleteRef.current();
        }
        return;
      }

      const importable = bots.filter((b) => b.matchesCurrentServer && !b.alreadyInDesktop);
      setSelectedCliBotIds(new Set(importable.map((b) => b.id)));
      setStep('cli-bots');
    }
    void probe();
    return () => {
      active = false;
    };
  }, [manual]);

  const importableIds = useMemo(
    () =>
      (cliDiscovery?.bots ?? [])
        .filter((b) => b.matchesCurrentServer && !b.alreadyInDesktop)
        .map((b) => b.id),
    [cliDiscovery],
  );

  const allSelected = importableIds.length > 0 && selectedCliBotIds.size === importableIds.length;

  const updateScrollFade = useCallback(() => {
    const el = listRef.current;
    if (!el) return;
    const hasMore = el.scrollHeight - el.scrollTop - el.clientHeight > 6;
    setShowBottomFade(hasMore);
  }, []);

  useEffect(() => {
    if (step !== 'cli-bots') return;
    updateScrollFade();
    const raf = requestAnimationFrame(updateScrollFade);
    return () => cancelAnimationFrame(raf);
  }, [step, cliDiscovery, updateScrollFade]);

  const toggleSelectAll = useCallback(() => {
    if (busy || importableIds.length === 0) return;
    setSelectedCliBotIds(allSelected ? new Set() : new Set(importableIds));
  }, [allSelected, busy, importableIds]);

  const handleConfirm = useCallback(async () => {
    setError(null);
    if (selectedCliBotIds.size === 0) {
      onComplete();
      return;
    }
    setBusy(true);
    try {
      await bridgeImportCliBots({
        botIds: Array.from(selectedCliBotIds),
        takeover: takeoverCliDaemon,
      });
      onComplete();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '导入本地 Agent 失败，请重试');
    } finally {
      setBusy(false);
    }
  }, [onComplete, selectedCliBotIds, takeoverCliDaemon]);

  useEffect(() => {
    if (step !== 'cli-bots' && step !== 'empty') return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (busy) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        onComplete();
        return;
      }
      if (step === 'cli-bots' && (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'a') {
        event.preventDefault();
        toggleSelectAll();
        return;
      }
      if (event.key === 'Enter' && !event.shiftKey && !event.metaKey && !event.ctrlKey) {
        const tag = (event.target as HTMLElement | null)?.tagName;
        if (tag === 'BUTTON' || tag === 'INPUT') return;
        event.preventDefault();
        if (step === 'cli-bots') {
          void handleConfirm();
        } else {
          onComplete();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [busy, handleConfirm, onComplete, step, toggleSelectAll]);

  return (
    <div
      className={styles.backdrop}
      data-desktop-onboarding=""
      data-onboarding-step={step}
      role="dialog"
      aria-modal="true"
      aria-label="导入本机已有 Agent"
    >
      {step === 'probing' && (
        <section className={`${styles.card} ${styles.centeredCard}`}>
          <img
            src={bubaiLogoUrl}
            alt="BubAI"
            className={styles.logoLarge}
            draggable={false}
          />
          <div style={{ display: 'grid', gap: 6 }}>
            <h1 className={styles.title}>正在检查本地配置</h1>
            <p className={styles.subtitle}>自动探测本机已有的 Agent 配置</p>
          </div>
        </section>
      )}

      {step === 'empty' && (
        <section className={`${styles.card} ${styles.centeredCard}`}>
          <img
            src={bubaiLogoUrl}
            alt="BubAI"
            className={styles.logoLarge}
            draggable={false}
          />
          <div style={{ display: 'grid', gap: 6 }}>
            <h1 className={styles.title}>未发现本地 Agent 配置</h1>
            <p className={styles.subtitle}>
              暂未在 <code className={styles.monoPath}>{shortenHome(cliDiscovery?.configPath ?? '~/.bubai/config.json')}</code> 检测到可导入的 Agent，之后可随时在「设置 → 本地 Agent」中新增。
            </p>
          </div>
          <Button size="sm" variant="primary" data-onboarding-finish="" onClick={() => onComplete()}>
            进入工作台
          </Button>
        </section>
      )}

      {step === 'cli-bots' && cliDiscovery && (
        <section className={styles.card}>
          <header className={styles.cardHeader}>
            <div className={styles.headerTitleRow}>
              <img src={bubaiLogoUrl} alt="BubAI" className={styles.logo} draggable={false} />
              <h1 className={styles.title}>导入本机已有 Agent</h1>
            </div>
            <p className={styles.subtitle}>
              检测到 {cliDiscovery.bots.length} 个本地配置，导入后可在菜单栏后台保持在线，原 CLI 配置不受影响。
            </p>
          </header>

          {error && (
            <div role="alert" className={styles.errorBox}>
              {error}
            </div>
          )}

          <div className={styles.toolbar}>
            <span className={styles.selectionCount}>
              已选 {selectedCliBotIds.size} / {importableIds.length}
            </span>
            {importableIds.length > 0 && (
              <button
                type="button"
                className={styles.selectAllBtn}
                disabled={busy}
                data-onboarding-select-all=""
                onClick={toggleSelectAll}
              >
                {allSelected ? '取消全选' : '全选'}
              </button>
            )}
          </div>

          <div className={styles.listWrap}>
            <ul
              ref={listRef}
              className={styles.groupList}
              aria-label="已探测到的本地 Agent"
              onScroll={updateScrollFade}
            >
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
                    <button
                      type="button"
                      role="checkbox"
                      aria-checked={checked}
                      aria-label={`选择 ${bot.name}`}
                      disabled={disabled}
                      data-onboarding-cli-bot={bot.id}
                      className={styles.rowMain}
                      onClick={toggle}
                    >
                      <div className={styles.iconTile}>
                        <HarnessIcon cliId={bot.cli} size={17} />
                      </div>
                      <div className={styles.rowText}>
                        <span className={styles.rowTitle}>{bot.name}</span>
                        <span className={styles.rowSubline}>
                          <span className={styles.cliLabel}>{bot.cli}</span>
                          {bot.cwd && (
                            <>
                              <span className={styles.sepDot}>·</span>
                              <span className={styles.monoPath}>{shortenHome(bot.cwd)}</span>
                            </>
                          )}
                        </span>
                      </div>
                      {bot.alreadyInDesktop ? (
                        <span className={styles.statusPill}>已导入</span>
                      ) : !bot.matchesCurrentServer ? (
                        <span className={`${styles.statusPill} ${styles.statusPillWarn}`}>其他服务器</span>
                      ) : cliDiscovery.cliDaemonRunning ? (
                        <span className={styles.statusOnline}>
                          <span className={styles.dot} />
                          运行中
                        </span>
                      ) : null}
                      <span
                        aria-hidden="true"
                        className={`${styles.checkCircle} ${checked ? styles.checkCircleChecked : ''}`}
                      >
                        ✓
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
            {showBottomFade && <div className={styles.listFadeBottom} aria-hidden="true" />}
          </div>

          <footer className={styles.cardFooter}>
            <label className={styles.takeoverRow}>
              <input
                type="checkbox"
                className={styles.takeoverInput}
                checked={takeoverCliDaemon}
                disabled={busy}
                onChange={(e) => setTakeoverCliDaemon(e.target.checked)}
              />
              <span
                aria-hidden="true"
                className={`${styles.takeoverBox} ${takeoverCliDaemon ? styles.takeoverBoxChecked : ''}`}
              >
                ✓
              </span>
              <span>同步接管原终端进程（推荐，原配置不受影响）</span>
            </label>

            <div className={styles.footerBar}>
              <span className={styles.shortcutHint}>Esc 跳过 · ⌘A 全选</span>
              <div className={styles.footerActions}>
                <Button
                  size="sm"
                  variant="quiet"
                  disabled={busy}
                  data-onboarding-skip=""
                  onClick={() => onComplete()}
                >
                  稍后再说
                </Button>
                <Button
                  size="sm"
                  variant="primary"
                  loading={busy}
                  data-onboarding-next="cli-bots"
                  onClick={() => void handleConfirm()}
                >
                  <span className={styles.primaryLabel}>
                    {busy
                      ? '正在导入并启动…'
                      : selectedCliBotIds.size > 0
                        ? `导入 ${selectedCliBotIds.size} 个 Agent`
                        : '进入工作台'}
                  </span>
                </Button>
              </div>
            </div>
          </footer>
        </section>
      )}
    </div>
  );
}
