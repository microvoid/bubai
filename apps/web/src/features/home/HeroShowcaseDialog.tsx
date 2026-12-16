import { useEffect, useId, useMemo, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { useTranslation } from 'react-i18next';
import type { ColorMode } from '../../shared/theme/service';
import { formatBinding, isApplePlatform } from '../shortcuts/format';
import styles from './HeroShowcaseDialog.module.css';

export type ShowcaseBeatId = 'workspace' | 'orchestration' | 'anywhere' | 'multiplayer';

const BEAT_IDS: readonly ShowcaseBeatId[] = [
  'workspace',
  'orchestration',
  'anywhere',
  'multiplayer',
];

const BEAT_DURATION_MS = 5500;
const DIRECT_VIDEO_RE = /\.(mp4|webm|ogg|mov)(\?.*)?$/i;

const FOCUSABLE_SELECTOR = [
  'button:not([disabled])',
  '[href]',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  'video[controls]',
  'iframe',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

function getTabbableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (el) => !el.closest('[aria-hidden="true"], [inert], [hidden]'),
  );
}

function PlayTriangleIcon({ size = 18 }: { size?: number }) {
  return (
    <svg
      className={styles.triggerPlayIcon}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
    >
      <path d="M6.5 4.8a1.2 1.2 0 0 1 1.82-1.03l11.4 7.2a1.2 1.2 0 0 1 0 2.06l-11.4 7.2A1.2 1.2 0 0 1 6.5 19.2V4.8Z" />
    </svg>
  );
}

function PauseIcon() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
    >
      <rect x="6" y="4" width="4" height="16" rx="1" />
      <rect x="14" y="4" width="4" height="16" rx="1" />
    </svg>
  );
}

function CloseIcon() {
  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M18 6 6 18" />
      <path d="m6 6 12 12" />
    </svg>
  );
}

function ChevronLeftIcon() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="m15 18-6-6 6-6" />
    </svg>
  );
}

function ChevronRightIcon() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="m9 18 6-6-6-6" />
    </svg>
  );
}

export function HeroShowcaseTrigger({
  expanded,
  onOpen,
  triggerRef,
}: {
  expanded: boolean;
  onOpen: () => void;
  triggerRef?: RefObject<HTMLButtonElement | null>;
}) {
  const { t } = useTranslation(['common']);
  const watchLabel = t('common:home.showcase.watchTour', 'Watch interactive tour');

  return (
    <div className={styles.triggerOverlay}>
      <button
        ref={triggerRef}
        type="button"
        className={styles.triggerBtn}
        data-testid="home-showcase-play"
        aria-haspopup="dialog"
        aria-expanded={expanded}
        onClick={onOpen}
      >
        <span className={styles.triggerOuterRing} aria-hidden="true">
          <span className={styles.triggerInnerDisc}>
            <PlayTriangleIcon size={18} />
          </span>
        </span>
        <span className={styles.triggerPill}>{watchLabel}</span>
      </button>
    </div>
  );
}

export interface HeroShowcaseDialogProps {
  open: boolean;
  initialBeat: ShowcaseBeatId;
  onClose: () => void;
  colorMode: ColorMode;
  videoSrc?: string;
  triggerRef?: RefObject<HTMLElement | null>;
}

export function HeroShowcaseDialog({
  open,
  initialBeat,
  onClose,
  colorMode,
  videoSrc,
  triggerRef,
}: HeroShowcaseDialogProps) {
  const { t } = useTranslation(['common', 'chat']);
  const motionReduced = useReducedMotion();
  const [mediaReduced, setMediaReduced] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-reduced-motion: reduce)').matches
      : false,
  );
  const prefersReducedMotion = Boolean(motionReduced || mediaReduced);
  const titleId = useId();
  const subtitleId = useId();

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mql = window.matchMedia('(prefers-reduced-motion: reduce)');
    const sync = () => {
      const reduced = mql.matches;
      setMediaReduced(reduced);
      if (reduced) setPlaying(false);
    };
    sync();
    mql.addEventListener?.('change', sync);
    return () => {
      mql.removeEventListener?.('change', sync);
    };
  }, []);

  const [activeBeat, setActiveBeat] = useState<ShowcaseBeatId>(initialBeat);
  const [playing, setPlaying] = useState(false);
  const [releaseApproved, setReleaseApproved] = useState(false);
  const [deployApproved, setDeployApproved] = useState(false);
  const [liveStatus, setLiveStatus] = useState('');

  const shellRef = useRef<HTMLDivElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const wasOpenRef = useRef(false);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const pointerDownInDialogRef = useRef(false);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const trimmedVideoSrc = videoSrc?.trim() || '';
  const hasVideo = Boolean(trimmedVideoSrc);
  const isDirectVideo = hasVideo && DIRECT_VIDEO_RE.test(trimmedVideoSrc);

  const applePlatform = useMemo(
    () =>
      typeof navigator !== 'undefined'
        ? isApplePlatform(navigator.platform || navigator.userAgent)
        : false,
    [],
  );

  const submitShortcut = useMemo(
    () => formatBinding({ key: 'Enter', mod: true }, applePlatform),
    [applePlatform],
  );

  const beatIndex = Math.max(0, BEAT_IDS.indexOf(activeBeat));

  const goToBeat = (nextBeat: ShowcaseBeatId, pauseTour = true) => {
    setActiveBeat(nextBeat);
    if (pauseTour) setPlaying(false);
  };

  const stepBeat = (delta: number) => {
    setActiveBeat((current) => {
      const idx = Math.max(0, BEAT_IDS.indexOf(current));
      return BEAT_IDS[(idx + delta + BEAT_IDS.length) % BEAT_IDS.length]!;
    });
    setPlaying(false);
  };

  useEffect(() => {
    if (!open) {
      if (wasOpenRef.current) {
        wasOpenRef.current = false;
        const returnTarget = triggerRef?.current ?? previousFocusRef.current;
        previousFocusRef.current = null;
        if (returnTarget && typeof returnTarget.focus === 'function' && returnTarget.isConnected) {
          returnTarget.focus({ preventScroll: true });
        }
      }
      return;
    }

    wasOpenRef.current = true;
    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;

    setActiveBeat(initialBeat);
    const reducedNow =
      prefersReducedMotion ||
      (typeof window !== 'undefined' &&
        typeof window.matchMedia === 'function' &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    setPlaying(!hasVideo && !reducedNow);
    setReleaseApproved(false);
    setDeployApproved(false);
    setLiveStatus('');

    const prevOverflow = document.body.style.overflow;
    const prevPaddingRight = document.body.style.paddingRight;
    const shouldLockOverflow = prevOverflow !== 'hidden';
    if (shouldLockOverflow) {
      const scrollbarWidth =
        typeof window !== 'undefined'
          ? Math.max(0, window.innerWidth - document.documentElement.clientWidth)
          : 0;
      document.body.style.overflow = 'hidden';
      if (scrollbarWidth > 0) {
        document.body.style.paddingRight = `${scrollbarWidth}px`;
      }
    }

    requestAnimationFrame(() => {
      if (!hasVideo && shellRef.current && shellRef.current.isConnected) {
        shellRef.current.focus({ preventScroll: true });
      } else if (closeBtnRef.current && closeBtnRef.current.isConnected) {
        closeBtnRef.current.focus({ preventScroll: true });
      } else {
        shellRef.current?.focus({ preventScroll: true });
      }
    });

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        onCloseRef.current();
        return;
      }

      if (event.key === 'Tab' && shellRef.current) {
        const tabbables = getTabbableElements(shellRef.current);
        if (tabbables.length === 0) {
          event.preventDefault();
          shellRef.current.focus({ preventScroll: true });
          return;
        }
        const first = tabbables[0]!;
        const last = tabbables[tabbables.length - 1]!;
        const active = document.activeElement as HTMLElement | null;

        if (!shellRef.current.contains(active)) {
          event.preventDefault();
          (event.shiftKey ? last : first).focus();
          return;
        }
        if (event.shiftKey && (active === first || active === shellRef.current)) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && active === last) {
          event.preventDefault();
          first.focus();
        }
        return;
      }

      if (hasVideo) return;

      const activeTag = document.activeElement?.tagName;
      const isEditable =
        activeTag === 'INPUT' ||
        activeTag === 'TEXTAREA' ||
        activeTag === 'SELECT' ||
        (document.activeElement instanceof HTMLElement &&
          document.activeElement.isContentEditable);
      if (isEditable) return;

      if (event.key === 'ArrowRight') {
        event.preventDefault();
        setActiveBeat((current) => {
          const idx = Math.max(0, BEAT_IDS.indexOf(current));
          return BEAT_IDS[(idx + 1) % BEAT_IDS.length]!;
        });
        setPlaying(false);
      } else if (event.key === 'ArrowLeft') {
        event.preventDefault();
        setActiveBeat((current) => {
          const idx = Math.max(0, BEAT_IDS.indexOf(current));
          return BEAT_IDS[(idx - 1 + BEAT_IDS.length) % BEAT_IDS.length]!;
        });
        setPlaying(false);
      } else if (
        event.key === ' ' &&
        activeTag !== 'BUTTON' &&
        activeTag !== 'A' &&
        activeTag !== 'VIDEO'
      ) {
        event.preventDefault();
        setPlaying((prev) => !prev);
      }
    };

    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      window.removeEventListener('keydown', handleKeyDown, true);
      if (shouldLockOverflow) {
        document.body.style.overflow = prevOverflow;
        document.body.style.paddingRight = prevPaddingRight;
      }
    };
  }, [open, initialBeat, hasVideo, triggerRef]);

  useEffect(() => {
    if (!open || hasVideo || !playing || prefersReducedMotion) return;
    const timer = window.setTimeout(() => {
      if (
        typeof window !== 'undefined' &&
        typeof window.matchMedia === 'function' &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches
      ) {
        setMediaReduced(true);
        setPlaying(false);
        return;
      }
      setActiveBeat((current) => {
        const idx = Math.max(0, BEAT_IDS.indexOf(current));
        return BEAT_IDS[(idx + 1) % BEAT_IDS.length]!;
      });
    }, BEAT_DURATION_MS);
    return () => window.clearTimeout(timer);
  }, [open, hasVideo, playing, activeBeat, prefersReducedMotion]);

  if (typeof document === 'undefined') {
    return null;
  }

  const chapterLabels: Record<ShowcaseBeatId, string> = {
    workspace: t('common:home.tabs.workspace', 'Workspace'),
    orchestration: t('common:home.tabs.orchestration', 'Multi-Agent Loop'),
    anywhere: t('common:home.tabs.anywhere', 'Run Anywhere'),
    multiplayer: t('common:home.tabs.multiplayer', 'Multiplayer'),
  };

  const formattedCurrent = String(beatIndex + 1).padStart(2, '0');
  const formattedTotal = String(BEAT_IDS.length).padStart(2, '0');
  const closeLabel = t('common:home.showcase.close', 'Close tour');

  return createPortal(
    <AnimatePresence>
      {open ? (
        <motion.div
          key="hero-showcase-backdrop"
          className={styles.backdrop}
          data-color-mode={colorMode}
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: prefersReducedMotion ? 0.1 : 0.18, ease: 'easeOut' }}
          onPointerDown={(event) => {
            if (event.target === event.currentTarget) {
              pointerDownInDialogRef.current = false;
            }
          }}
          onClick={(event) => {
            const startedInDialog = pointerDownInDialogRef.current;
            pointerDownInDialogRef.current = false;
            if (event.target === event.currentTarget && !startedInDialog) {
              onClose();
            }
          }}
        >
          <div
            ref={shellRef}
            className={styles.modalShell}
            role="dialog"
            aria-modal="true"
            aria-labelledby={titleId}
            aria-describedby={subtitleId}
            data-testid="home-showcase-dialog"
            tabIndex={-1}
            onPointerDown={() => {
              pointerDownInDialogRef.current = true;
            }}
          >
            <div className={styles.topBar}>
              <button
                ref={closeBtnRef}
                type="button"
                className={styles.floatingClose}
                data-testid="home-showcase-close"
                aria-label={closeLabel}
                onClick={onClose}
              >
                <CloseIcon />
                <span>{t('common:actions.close', 'Close')}</span>
              </button>
            </div>

            <motion.div
              className={styles.theaterFrame}
              initial={prefersReducedMotion ? { opacity: 0 } : { scale: 0.9, opacity: 0 }}
              animate={prefersReducedMotion ? { opacity: 1 } : { scale: 1, opacity: 1 }}
              exit={prefersReducedMotion ? { opacity: 0 } : { scale: 0.94, opacity: 0 }}
              transition={
                prefersReducedMotion
                  ? { duration: 0.12 }
                  : { type: 'spring', damping: 30, stiffness: 320 }
              }
            >
              <div className={styles.theaterHeader}>
                <div className={styles.headerCopy}>
                  <h2 id={titleId} className={styles.title}>
                    {t('common:home.showcase.dialogTitle', 'BubAI Interactive Tour')}
                  </h2>
                  <p id={subtitleId} className={styles.subtitle}>
                    {t(
                      'common:home.showcase.dialogSubtitle',
                      'Walk through how local agents, multi-agent delegation, mobile approvals, and teammates collaborate in one workspace.',
                    )}
                  </p>
                </div>
                {!hasVideo && (
                  <span className={styles.stepCounter} data-testid="home-showcase-counter">
                    {t('common:home.showcase.stepProgress', '{current} / {total}', {
                      current: formattedCurrent,
                      total: formattedTotal,
                    })}
                  </span>
                )}
              </div>

              {hasVideo ? (
                <div className={styles.mediaWrap}>
                  {isDirectVideo ? (
                    <video
                      className={styles.videoEl}
                      src={trimmedVideoSrc}
                      controls
                      playsInline
                      autoPlay={!prefersReducedMotion}
                    />
                  ) : (
                    <iframe
                      className={styles.videoFrame}
                      src={trimmedVideoSrc}
                      title={t(
                        'common:home.showcase.videoTitle',
                        'BubAI product walkthrough video',
                      )}
                      allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
                      allowFullScreen
                    />
                  )}
                </div>
              ) : (
                <>
                  <div className={styles.stageBody} data-active-beat={activeBeat}>
                    <AnimatePresence mode="wait">
                      <motion.div
                        key={activeBeat}
                        className={styles.beatMotion}
                        initial={prefersReducedMotion ? { opacity: 0 } : { opacity: 0, y: 6 }}
                        animate={{ opacity: 1, y: 0 }}
                        exit={prefersReducedMotion ? { opacity: 0 } : { opacity: 0, y: -4 }}
                        transition={{ duration: prefersReducedMotion ? 0.08 : 0.18, ease: 'easeOut' }}
                      >
                        {activeBeat === 'workspace' && (
                          <div className={styles.wsGrid}>
                            <div className={styles.wsRail} aria-hidden="true">
                              <div>
                                <div className={styles.railTitle}>{t('chat:channel.channels')}</div>
                                <div className={`${styles.railItem} ${styles.railItemActive}`}>
                                  # bubai-web
                                </div>
                                <div className={styles.railItem}># release-ops</div>
                                <div className={styles.railItem}># nightly</div>
                              </div>
                              <div>
                                <div className={styles.railTitle}>
                                  {t('common:home.stage.onlineAgents', 'Online Agents')}
                                </div>
                                <div className={styles.railItem}>
                                  <i className={styles.dotLive} />
                                  team-leader
                                </div>
                                <div className={styles.railItem}>
                                  <i className={styles.dotLive} />
                                  codex-dev
                                </div>
                                <div className={styles.railItem}>
                                  <i className={styles.dotLive} />
                                  chrome-e2e
                                </div>
                              </div>
                            </div>

                            <div className={styles.wsMain}>
                              <div className={styles.wsMainHead}>
                                <span># bubai-web</span>
                                <span className={`${styles.wsSubtle} ${styles.tabular}`}>
                                  {t('common:home.stage.channelMeta', '3 humans · 3 local agents')}
                                </span>
                              </div>

                              <div className={styles.wsFlow}>
                                <div className={styles.msg}>
                                  <div className={styles.avatar}>W</div>
                                  <div>
                                    <div className={styles.msgName}>
                                      whistleryz
                                      <span className={`${styles.msgTime} ${styles.tabular}`}>
                                        20:42
                                      </span>
                                    </div>
                                    <p className={styles.msgText}>
                                      <span className={styles.mention}>@team-leader</span>{' '}
                                      {t(
                                        'common:home.stage.msg1',
                                        'Fix the mobile drawer bounce and verify with a Preview screenshot before release.',
                                      )}
                                    </p>
                                  </div>
                                </div>

                                <div className={styles.msg}>
                                  <div className={`${styles.avatar} ${styles.avatarBot}`}>L</div>
                                  <div style={{ flex: 1 }}>
                                    <div className={styles.msgName}>
                                      team-leader
                                      <span className={`${styles.msgTime} ${styles.tabular}`}>
                                        20:44
                                      </span>
                                    </div>
                                    <p className={styles.msgText}>
                                      {t(
                                        'common:home.stage.msg2',
                                        'Delegated fix and Chrome E2E verification on Preview passed. Ready for your approval.',
                                      )}
                                    </p>
                                    <div className={styles.liveCard}>
                                      <div>
                                        <div className={styles.liveCardTitle}>
                                          {t(
                                            'common:home.stage.threadTitle',
                                            'Thread · Live progress & E2E screenshot',
                                          )}
                                        </div>
                                        <div className={styles.liveCardSub}>
                                          codex-dev → preview :4173 → chrome-e2e
                                        </div>
                                      </div>
                                      <span className={styles.liveStatus}>
                                        <i className={styles.dotLive} />
                                        {t('common:home.stage.passBadge', 'PASS')}
                                      </span>
                                    </div>
                                  </div>
                                </div>
                              </div>

                              <div className={styles.wsComposer}>
                                <span>
                                  {t(
                                    'common:home.stage.composerPlaceholder',
                                    'Message #bubai-web or @mention a local agent…',
                                  )}
                                </span>
                                <kbd className={styles.kbdChip} aria-label={submitShortcut.label}>
                                  {submitShortcut.text}
                                </kbd>
                              </div>
                            </div>
                          </div>
                        )}

                        {activeBeat === 'orchestration' && (
                          <div className={styles.orchWrap}>
                            <div className={styles.orchHead}>
                              <span className={styles.orchTitle}>
                                {t(
                                  'common:home.stage.orchTitle',
                                  'Thread · Multi-Agent Delegation Pipeline',
                                )}
                              </span>
                              <span className={`${styles.wsSubtle} ${styles.tabular}`}>
                                {t('common:home.stage.orchMeta', '1 prompt · zero channel noise')}
                              </span>
                            </div>

                            <div className={styles.pipeList}>
                              <div className={styles.pipeRow}>
                                <div className={styles.pipeLeft}>
                                  <span className={styles.pipeRole}>dev / ui</span>
                                  <span className={styles.pipeDesc}>
                                    {t(
                                      'common:home.stage.orchStep1',
                                      'Root-cause fix, typecheck, and unit tests',
                                    )}
                                  </span>
                                </div>
                                <span className={styles.liveStatus}>
                                  {t('common:home.stage.doneBadge', 'DONE')}
                                </span>
                              </div>
                              <div className={styles.pipeRow}>
                                <div className={styles.pipeLeft}>
                                  <span className={styles.pipeRole}>ops · preview</span>
                                  <span className={styles.pipeDesc}>
                                    {t(
                                      'common:home.stage.orchStep2',
                                      'Boot preview server and verify /healthz',
                                    )}
                                  </span>
                                </div>
                                <span className={styles.liveStatus}>
                                  {t('common:home.stage.readyBadge', 'READY')}
                                </span>
                              </div>
                              <div className={styles.pipeRow}>
                                <div className={styles.pipeLeft}>
                                  <span className={styles.pipeRole}>test · e2e</span>
                                  <span className={styles.pipeDesc}>
                                    {t(
                                      'common:home.stage.orchStep3',
                                      'Real Chrome E2E pass with attached screenshot',
                                    )}
                                  </span>
                                </div>
                                <span className={styles.liveStatus}>
                                  <i className={styles.dotLive} />
                                  {t('common:home.stage.passBadge', 'PASS')}
                                </span>
                              </div>
                            </div>

                            <div className={styles.gateRow}>
                              <div className={styles.gateCopy}>
                                <span>
                                  {releaseApproved
                                    ? t(
                                        'common:home.showcase.approvedReleaseStatus',
                                        'Release approved — deploying preview build to production.',
                                      )
                                    : t(
                                        'common:home.stage.orchGateText',
                                        'All checks passed, waiting for release approval',
                                      )}
                                </span>
                                {!releaseApproved && (
                                  <span className={styles.gateHint}>
                                    {t(
                                      'common:home.showcase.tryApproveHint',
                                      'Interactive preview — click to approve',
                                    )}
                                  </span>
                                )}
                              </div>
                              <button
                                type="button"
                                className={styles.approveBtn}
                                data-testid="home-showcase-approve-release"
                                data-approved={releaseApproved ? 'true' : 'false'}
                                aria-pressed={releaseApproved}
                                onClick={() => {
                                  setPlaying(false);
                                  setReleaseApproved((prev) => {
                                    const next = !prev;
                                    setLiveStatus(
                                      next
                                        ? t(
                                            'common:home.showcase.approvedReleaseStatus',
                                            'Release approved — deploying preview build to production.',
                                          )
                                        : '',
                                    );
                                    return next;
                                  });
                                }}
                              >
                                {releaseApproved
                                  ? t('common:home.showcase.approved', 'Approved ✓')
                                  : t('common:home.stage.orchGateBtn', 'Approve release')}
                              </button>
                            </div>
                          </div>
                        )}

                        {activeBeat === 'anywhere' && (
                          <div className={styles.anywhereWrap}>
                            <div className={styles.anywhereLeft}>
                              <div className={styles.anywhereTitle}>
                                {t(
                                  'common:home.stage.anywhereTitle',
                                  'Local schedules + approvals from anywhere',
                                )}
                              </div>
                              <p className={styles.anywhereSub}>
                                {t(
                                  'common:home.stage.anywhereSub',
                                  'Execution stays on your machine while macOS tray and mobile apps keep you in control away from the terminal.',
                                )}
                              </p>
                              <div className={styles.quietCmd}>
                                <div>$ bub schedule add \</div>
                                <div>&nbsp;&nbsp;--every 30m --silent \</div>
                                <div>&nbsp;&nbsp;--prompt &quot;verify /healthz&quot;</div>
                              </div>
                              <div className={styles.wsSubtle}>
                                Web · macOS (Tauri) · iOS &amp; Android · @bubx/cli
                              </div>
                            </div>

                            <div className={styles.phoneQuiet}>
                              <div className={`${styles.phoneTop} ${styles.tabular}`}>
                                <span>{t('common:home.stage.anywherePhoneLabel', 'Mobile')}</span>
                                <span>21:14</span>
                              </div>
                              <div className={styles.phoneMsg}>
                                <strong>team-leader</strong>
                                {deployApproved
                                  ? t(
                                      'common:home.showcase.approvedDeployStatus',
                                      'Deployment approved from mobile — production rollout started.',
                                    )
                                  : t(
                                      'common:home.stage.anywherePhoneMsg',
                                      'Preview E2E passed with screenshots attached. Deploy to production?',
                                    )}
                              </div>
                              <button
                                type="button"
                                className={`${styles.approveBtn} ${styles.phoneApproveBtn}`}
                                data-testid="home-showcase-approve-deploy"
                                data-approved={deployApproved ? 'true' : 'false'}
                                aria-pressed={deployApproved}
                                onClick={() => {
                                  setPlaying(false);
                                  setDeployApproved((prev) => {
                                    const next = !prev;
                                    setLiveStatus(
                                      next
                                        ? t(
                                            'common:home.showcase.approvedDeployStatus',
                                            'Deployment approved from mobile — production rollout started.',
                                          )
                                        : '',
                                    );
                                    return next;
                                  });
                                }}
                              >
                                {deployApproved
                                  ? t('common:home.showcase.approved', 'Approved ✓')
                                  : t('common:home.stage.anywherePhoneBtn', 'Approve deploy')}
                              </button>
                            </div>
                          </div>
                        )}

                        {activeBeat === 'multiplayer' && (
                          <div className={styles.mpWrap}>
                            <div className={styles.mpRow}>
                              <div className={styles.mpWho}>
                                alice
                                <span className={styles.mpHost}>
                                  {t('common:home.stage.mpRoleFrontend', 'Frontend')}
                                </span>
                              </div>
                              <div className={styles.mpText}>
                                {t('common:home.stage.mpMsg1Before', 'Checkout returned 422 — ')}
                                <span className={styles.mention}>@alice-claude</span>
                                {t('common:home.stage.mpMsg1Mid', ' inspect payload, ')}
                                <span className={styles.mention}>@bob-codex</span>
                                {t('common:home.stage.mpMsg1After', ' check API schema.')}
                              </div>
                            </div>
                            <div className={styles.mpRow}>
                              <div className={styles.mpWho}>
                                alice-claude
                                <span className={styles.mpHost}>Alice&apos;s Mac</span>
                              </div>
                              <div className={styles.mpText}>
                                {t(
                                  'common:home.stage.mpMsg2',
                                  'Found empty couponCode: "" sent on submit.',
                                )}
                              </div>
                            </div>
                            <div className={styles.mpRow}>
                              <div className={styles.mpWho}>
                                bob-codex
                                <span className={styles.mpHost}>Bob&apos;s Linux</span>
                              </div>
                              <div className={styles.mpText}>
                                {t(
                                  'common:home.stage.mpMsg3',
                                  'Normalized empty string and passed 12 unit tests. Ready to merge.',
                                )}
                              </div>
                            </div>
                            <div className={`${styles.mpRow} ${styles.mpDivider}`}>
                              <div className={styles.mpWho}>
                                bob
                                <span className={styles.mpHost}>
                                  {t('common:home.stage.mpRoleBackend', 'Backend')}
                                </span>
                              </div>
                              <div className={styles.mpText}>
                                {t('common:home.stage.mpMsg4', 'Diff looks clean — ship it.')}
                              </div>
                            </div>
                          </div>
                        )}
                      </motion.div>
                    </AnimatePresence>
                  </div>

                  <div className={styles.controlsBar}>
                    <div
                      className={styles.chaptersRow}
                      role="group"
                      aria-label={t('common:home.showcase.chapterAria', 'Tour chapters')}
                    >
                      {BEAT_IDS.map((beatId, idx) => {
                        const isActive = beatId === activeBeat;
                        const isCompleted = idx < beatIndex;
                        return (
                          <button
                            key={beatId}
                            type="button"
                            aria-current={isActive ? 'step' : undefined}
                            className={styles.chapterBtn}
                            data-testid={`home-showcase-chapter-${beatId}`}
                            onClick={() => goToBeat(beatId, true)}
                          >
                            <span className={styles.chapterLabelRow}>
                              <span className={styles.chapterIdx}>
                                {String(idx + 1).padStart(2, '0')}
                              </span>
                              <span className={styles.chapterTitle}>{chapterLabels[beatId]}</span>
                            </span>
                            <span className={styles.chapterTrack} aria-hidden="true">
                              <span
                                key={`${beatId}-${isActive && playing ? 'play' : 'idle'}`}
                                className={`${styles.chapterFill} ${
                                  isCompleted
                                    ? styles.chapterFillDone
                                    : isActive && playing && !prefersReducedMotion
                                      ? styles.chapterFillAnimating
                                      : isActive
                                        ? styles.chapterFillActivePaused
                                        : ''
                                }`}
                              />
                            </span>
                          </button>
                        );
                      })}
                    </div>

                    <div className={styles.transportRow}>
                      <div className={styles.transportControls}>
                        <button
                          type="button"
                          className={styles.transportBtn}
                          data-testid="home-showcase-play-pause"
                          onClick={() => setPlaying((prev) => !prev)}
                        >
                          {playing ? <PauseIcon /> : <PlayTriangleIcon size={13} />}
                          <span>
                            {playing
                              ? t('common:home.showcase.pause', 'Pause tour')
                              : t('common:home.showcase.play', 'Play tour')}
                          </span>
                        </button>
                        <button
                          type="button"
                          className={styles.transportBtn}
                          data-testid="home-showcase-prev"
                          aria-label={t('common:home.showcase.previousBeat', 'Previous step')}
                          onClick={() => stepBeat(-1)}
                        >
                          <ChevronLeftIcon />
                        </button>
                        <button
                          type="button"
                          className={styles.transportBtn}
                          data-testid="home-showcase-next"
                          aria-label={t('common:home.showcase.nextBeat', 'Next step')}
                          onClick={() => stepBeat(1)}
                        >
                          <ChevronRightIcon />
                        </button>
                      </div>

                      <div className={styles.shortcutHints} aria-hidden="true">
                        <span className={styles.hintItem}>
                          <kbd className={styles.kbdChip}>←</kbd>
                          <kbd className={styles.kbdChip}>→</kbd>
                          <span>{t('common:home.showcase.hintNavigate', 'Navigate')}</span>
                        </span>
                        <span className={styles.hintItem}>
                          <kbd className={styles.kbdChip}>Space</kbd>
                          <span>{t('common:home.showcase.hintPlayPause', 'Play / Pause')}</span>
                        </span>
                        <span className={styles.hintItem}>
                          <kbd className={styles.kbdChip}>Esc</kbd>
                          <span>{t('common:home.showcase.hintClose', 'Close')}</span>
                        </span>
                      </div>
                    </div>
                  </div>
                </>
              )}

              <span className={styles.srOnly} role="status" aria-live="polite">
                {liveStatus}
              </span>
            </motion.div>
          </div>
        </motion.div>
      ) : null}
    </AnimatePresence>,
    document.body,
  );
}
