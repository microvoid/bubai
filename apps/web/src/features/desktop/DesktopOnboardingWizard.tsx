import { useEffect, useRef, useState } from 'react';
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

  async function handleConfirm() {
    setError(null);
    if (selectedCliBotIds.size === 0 || !takeoverCliDaemon) {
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
      setError(cause instanceof Error ? cause.message : '导入 BubCLI Bot 失败，请重试');
    } finally {
      setBusy(false);
    }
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
          {step !== 'probing' && (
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
              <h1 className={styles.title}>正在检查本地 BubCLI 配置</h1>
              <p className={styles.subtitle}>自动探测 ~/.bubai 中已有的本地 Bot</p>
            </div>
          </section>
        )}

        {step === 'empty' && (
          <section className={`${styles.card} ${styles.centeredCard}`}>
            <img
              src={bubaiLogoUrl}
              alt="BubAI"
              style={{ width: 40, height: 40, borderRadius: 10 }}
              draggable={false}
            />
            <div style={{ display: 'grid', gap: 6 }}>
              <h1 className={styles.title}>未发现已有 BubCLI Bot</h1>
              <p className={styles.subtitle}>
                当前 <code className={styles.monoPath}>{cliDiscovery?.configPath ?? '~/.bubai/config.json'}</code> 中没有可导入的本地 Bot，可随时在「设置 → 本地 Agent」中新增。
              </p>
            </div>
            <div className={styles.footerActions}>
              <Button size="sm" variant="primary" data-onboarding-finish="" onClick={() => onComplete()}>
                进入工作台
              </Button>
            </div>
          </section>
        )}

        {step === 'cli-bots' && cliDiscovery && (
          <section className={styles.card}>
            <div className={styles.cardHeader}>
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
              <span />
              <div className={styles.footerActions}>
                <Button size="sm" variant="quiet" disabled={busy} onClick={() => onComplete()}>
                  跳过
                </Button>
                <Button
                  size="sm"
                  variant="primary"
                  loading={busy}
                  data-onboarding-next="cli-bots"
                  onClick={() => void handleConfirm()}
                >
                  {takeoverCliDaemon && selectedCliBotIds.size > 0
                    ? `导入 ${selectedCliBotIds.size} 个并进入`
                    : '进入工作台'}
                </Button>
              </div>
            </footer>
          </section>
        )}
      </div>
    </div>
  );
}
