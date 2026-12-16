import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../design-system/ui/Button';
import { PopoverPopup, PopoverRoot, PopoverTrigger } from '../../design-system/ui/Popover';
import {
  isTauriDesktop,
  onDesktopEvent,
  updaterCheck,
  updaterInstall,
  type UpdaterCheckResult,
} from '../../shared/desktop-bridge';
import { trackEvent } from '../../shared/telemetry';
import styles from './DesktopUpdate.module.css';

const BACKGROUND_CHECK_INTERVAL_MS = 30 * 60 * 1000;
const FOCUS_CHECK_THROTTLE_MS = 10 * 60 * 1000;
const DISMISSED_VERSION_STORAGE_KEY = 'bubai:desktop_update_dismissed_version';
const PENDING_INSTALL_STORAGE_KEY = 'bubai:desktop_update_pending_install';
const PENDING_INSTALL_MAX_AGE_MS = 24 * 60 * 60 * 1000;

interface PendingUpdateInstall {
  fromVersion: string;
  toVersion: string;
  startedAt: number;
}

let backgroundCheckReportedThisLaunch = false;
let pendingInstallReconciledThisLaunch = false;

interface DownloadProgress {
  downloadedBytes: number;
  totalBytes: number | null;
}

function getCurrentDesktopVersion(): string {
  return import.meta.env.VITE_TELEMETRY_RELEASE?.trim() || '0.1.0';
}

function readPendingInstall(): PendingUpdateInstall | null {
  try {
    const raw = localStorage.getItem(PENDING_INSTALL_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PendingUpdateInstall>;
    if (
      typeof parsed?.fromVersion === 'string' &&
      parsed.fromVersion.trim() &&
      typeof parsed?.toVersion === 'string' &&
      typeof parsed?.startedAt === 'number' &&
      Number.isFinite(parsed.startedAt)
    ) {
      return {
        fromVersion: parsed.fromVersion.trim(),
        toVersion: parsed.toVersion.trim() || 'unknown',
        startedAt: parsed.startedAt,
      };
    }
    return null;
  } catch {
    return null;
  }
}

function writePendingInstall(marker: PendingUpdateInstall | null): void {
  try {
    if (marker) {
      localStorage.setItem(PENDING_INSTALL_STORAGE_KEY, JSON.stringify(marker));
    } else {
      localStorage.removeItem(PENDING_INSTALL_STORAGE_KEY);
    }
  } catch {
    // ignore storage errors
  }
}

function readDismissedVersion(): string | null {
  try {
    return localStorage.getItem(DISMISSED_VERSION_STORAGE_KEY);
  } catch {
    return null;
  }
}

function writeDismissedVersion(version: string | null): void {
  try {
    if (version) localStorage.setItem(DISMISSED_VERSION_STORAGE_KEY, version);
    else localStorage.removeItem(DISMISSED_VERSION_STORAGE_KEY);
  } catch {
    // ignore storage errors
  }
}

function formatMegabytes(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatErrorMessage(cause: unknown, fallback: string): string {
  if (cause instanceof Error && cause.message.trim()) return cause.message.trim();
  const raw = String(cause ?? '').trim();
  return raw.replace(/^Error:\s*/i, '') || fallback;
}

export function DesktopUpdate({ banner = false }: { banner?: boolean }) {
  const { t } = useTranslation();
  const [update, setUpdate] = useState<UpdaterCheckResult | null>(null);
  const [phase, setPhase] = useState<'idle' | 'checking' | 'downloading' | 'restarting' | 'error'>('idle');
  const [progress, setProgress] = useState<DownloadProgress>({ downloadedBytes: 0, totalBytes: null });
  const [statusMessage, setStatusMessage] = useState('');
  const [errorMessage, setErrorMessage] = useState('');
  const [dismissedVersion, setDismissedVersion] = useState<string | null>(() => readDismissedVersion());
  const [popoverOpen, setPopoverOpen] = useState(false);
  const lastCheckAtRef = useRef(0);
  const phaseRef = useRef(phase);
  phaseRef.current = phase;

  const installFailedFallback = t(
    'desktop:update.installFailedFallback',
    'Failed to install update. Your current version is still available.',
  );

  async function check() {
    setPhase('checking');
    setStatusMessage('');
    setErrorMessage('');
    lastCheckAtRef.current = Date.now();
    try {
      const result = await updaterCheck();
      if (!result) {
        throw new Error(
          t('desktop:update.checkFailed', 'Unable to check for updates. Please try again later.'),
        );
      }
      setUpdate(result);
      trackEvent('desktop_update_checked', {
        current_version: getCurrentDesktopVersion(),
        ...(result.version?.trim() ? { latest_version: result.version.trim() } : {}),
        available: result.available,
      });
      if (result.available && result.version) {
        setDismissedVersion(null);
        writeDismissedVersion(null);
      }
      setStatusMessage(
        !result.enabled
          ? t('desktop:update.autoUpdateDisabled', 'Automatic updates are not enabled in this build.')
          : result.available
            ? ''
            : t('desktop:update.upToDate', 'You are up to date.'),
      );
      setPhase('idle');
    } catch (cause) {
      setErrorMessage(formatErrorMessage(cause, installFailedFallback));
      setPhase('error');
    }
  }

  useEffect(() => {
    if (!isTauriDesktop()) return;
    let active = true;

    if (!pendingInstallReconciledThisLaunch) {
      pendingInstallReconciledThisLaunch = true;
      const pending = readPendingInstall();
      if (pending) {
        const currentVersion = getCurrentDesktopVersion();
        if (currentVersion !== pending.fromVersion) {
          trackEvent('desktop_update_installed', {
            from_version: pending.fromVersion,
            to_version: pending.toVersion !== 'unknown' ? pending.toVersion : currentVersion,
            duration_ms: Math.max(0, Math.round(Date.now() - pending.startedAt)),
            ok: true,
          });
          writePendingInstall(null);
        } else if (Date.now() - pending.startedAt > PENDING_INSTALL_MAX_AGE_MS) {
          writePendingInstall(null);
        }
      }
    }

    const runBackgroundCheck = () => {
      if (phaseRef.current === 'checking' || phaseRef.current === 'downloading' || phaseRef.current === 'restarting') {
        return;
      }
      lastCheckAtRef.current = Date.now();
      // Background checks never download or restart without a user action.
      void updaterCheck()
        .then((result) => {
          if (!result) return;
          if (active) setUpdate(result);
          if (!backgroundCheckReportedThisLaunch) {
            backgroundCheckReportedThisLaunch = true;
            trackEvent('desktop_update_checked', {
              current_version: getCurrentDesktopVersion(),
              ...(result.version?.trim() ? { latest_version: result.version.trim() } : {}),
              available: result.available,
            });
          }
        })
        .catch(() => {});
    };

    runBackgroundCheck();
    const timer = window.setInterval(runBackgroundCheck, BACKGROUND_CHECK_INTERVAL_MS);
    const onFocusOrVisible = () => {
      if (document.visibilityState === 'hidden') return;
      if (Date.now() - lastCheckAtRef.current < FOCUS_CHECK_THROTTLE_MS) return;
      runBackgroundCheck();
    };
    window.addEventListener('focus', onFocusOrVisible);
    document.addEventListener('visibilitychange', onFocusOrVisible);

    const off = onDesktopEvent<{ chunkLength?: number; contentLength?: number }>('updater:progress', (evt) => {
      if (!active) return;
      const chunk = typeof evt?.chunkLength === 'number' && evt.chunkLength > 0 ? evt.chunkLength : 0;
      const total = typeof evt?.contentLength === 'number' && evt.contentLength > 0 ? evt.contentLength : null;
      setProgress((prev) => ({
        downloadedBytes: prev.downloadedBytes + chunk,
        totalBytes: total ?? prev.totalBytes,
      }));
    });

    const onMenuCheckUpdates = () => {
      if (!active) return;
      void check().then(() => {
        if (active && banner) setPopoverOpen(true);
      });
    };
    window.addEventListener('bubai:check-updates', onMenuCheckUpdates);

    return () => {
      active = false;
      window.clearInterval(timer);
      window.removeEventListener('focus', onFocusOrVisible);
      document.removeEventListener('visibilitychange', onFocusOrVisible);
      window.removeEventListener('bubai:check-updates', onMenuCheckUpdates);
      off();
    };
  }, [banner]);

  const version = update?.version?.trim() || '';
  const dismissed = Boolean(version && dismissedVersion === version);
  const busyInstalling = phase === 'downloading' || phase === 'restarting';
  const percent =
    progress.totalBytes && progress.totalBytes > 0
      ? Math.min(100, Math.round((progress.downloadedBytes / progress.totalBytes) * 100))
      : null;

  if (!isTauriDesktop()) return null;
  if (banner && (!update?.available || (dismissed && !busyInstalling && phase !== 'error'))) {
    return null;
  }

  async function install() {
    setPhase('downloading');
    setErrorMessage('');
    setStatusMessage('');
    setProgress({ downloadedBytes: 0, totalBytes: null });
    const startedAt = Date.now();
    const fromVersion = getCurrentDesktopVersion();
    const toVersion = version || 'unknown';
    writePendingInstall({ fromVersion, toVersion, startedAt });
    try {
      const ok = await updaterInstall();
      const durationMs = Math.max(0, Math.round(Date.now() - startedAt));
      if (!ok) {
        writePendingInstall(null);
        trackEvent('desktop_update_installed', {
          from_version: fromVersion,
          to_version: toVersion,
          duration_ms: durationMs,
          ok: false,
        });
        throw new Error(installFailedFallback);
      }
      writePendingInstall(null);
      trackEvent('desktop_update_installed', {
        from_version: fromVersion,
        to_version: toVersion,
        duration_ms: durationMs,
        ok: true,
      });
      setPhase('restarting');
    } catch (cause) {
      writePendingInstall(null);
      if (cause instanceof Error && cause.message !== installFailedFallback) {
        const durationMs = Math.max(0, Math.round(Date.now() - startedAt));
        trackEvent('desktop_update_installed', {
          from_version: fromVersion,
          to_version: toVersion,
          duration_ms: durationMs,
          ok: false,
        });
      }
      setErrorMessage(formatErrorMessage(cause, installFailedFallback));
      setPhase('error');
    }
  }

  function dismissCurrentVersion() {
    const next = version || 'dismissed';
    setDismissedVersion(next);
    writeDismissedVersion(next);
    setPopoverOpen(false);
  }

  const currentVersionLabel = `v${getCurrentDesktopVersion().replace(/^v/i, '')}`;
  const versionLabel = version
    ? `v${version.replace(/^v/i, '')}`
    : t('desktop:update.newVersion', 'New version');
  const triggerLabel =
    phase === 'restarting'
      ? t('desktop:update.restarting', 'Restarting...')
      : phase === 'downloading'
        ? percent !== null
          ? t('desktop:update.downloadingPercent', 'Downloading {percent}%', { percent })
          : t('desktop:update.downloading', 'Downloading update...')
        : phase === 'error'
          ? t('desktop:update.failed', 'Update failed')
          : t('desktop:update.updateVersion', 'Update {version}', { version: versionLabel });

  const stateBadge =
    phase === 'restarting'
      ? { text: t('desktop:update.badgeRestarting', 'Restarting'), tone: undefined }
      : phase === 'downloading'
        ? {
            text: percent !== null ? `${percent}%` : t('desktop:update.badgeDownloading', 'Downloading'),
            tone: undefined,
          }
        : phase === 'error'
          ? { text: t('desktop:update.badgeFailed', 'Failed'), tone: 'danger' as const }
          : update?.available
            ? { text: t('desktop:update.badgeAvailable', 'Available'), tone: 'success' as const }
            : null;

  const content = (
    <div className={banner ? styles.popoverBody : styles.settingsBody}>
      <div className={styles.header}>
        <div className={styles.titleGroup}>
          {banner ? (
            <h3 className={styles.title}>
              {update?.available
                ? t('desktop:update.versionTitle', 'BubAI {version}', { version: versionLabel })
                : t('desktop:update.title', 'Desktop Updates')}
            </h3>
          ) : (
            <span className={styles.installedVersion} data-desktop-current-version="">
              {update?.available
                ? t('desktop:update.versionUpgradeSummary', '{current} → {next}', {
                    current: currentVersionLabel,
                    next: versionLabel,
                  })
                : t('desktop:update.currentVersion', 'Current version {version}', {
                    version: currentVersionLabel,
                  })}
            </span>
          )}
          {stateBadge && (
            <span className={styles.versionTag} data-tone={stateBadge.tone}>
              {stateBadge.text}
            </span>
          )}
        </div>
        {banner && (
          <span className={styles.installedVersionMeta}>
            {currentVersionLabel}
          </span>
        )}
      </div>

      {update?.available ? (
        <p className={styles.description}>
          {t(
            'desktop:update.availableDescription',
            'A new version is ready. Updating and restarting will briefly disconnect local agents and reconnect automatically.',
          )}
        </p>
      ) : (
        <p className={styles.description}>
          {t(
            'desktop:update.checkDescription',
            'Check for and install the latest version of BubAI Desktop.',
          )}
        </p>
      )}

      {update?.available && update.notes && (
        <details className={styles.notes}>
          <summary>{t('desktop:update.releaseNotes', 'View release notes')}</summary>
          <p className={styles.notesBody}>{update.notes}</p>
        </details>
      )}

      {busyInstalling && (
        <div className={styles.progressBlock} role="status" aria-live="polite">
          <div className={styles.progressMeta}>
            <span>
              {phase === 'restarting'
                ? t('desktop:update.installingAndRestarting', 'Installing and restarting BubAI...')
                : t('desktop:update.downloadingPackage', 'Downloading update package...')}
            </span>
            <span>
              {phase === 'restarting'
                ? '100%'
                : progress.totalBytes
                  ? `${percent ?? 0}% · ${formatMegabytes(progress.downloadedBytes)} / ${formatMegabytes(progress.totalBytes)}`
                  : progress.downloadedBytes > 0
                    ? formatMegabytes(progress.downloadedBytes)
                    : t('desktop:update.preparing', 'Preparing')}
            </span>
          </div>
          <div className={styles.progressTrack} aria-hidden="true">
            {phase === 'restarting' ? (
              <div className={styles.progressFill} style={{ width: '100%' }} />
            ) : percent !== null ? (
              <div className={styles.progressFill} style={{ width: `${percent}%` }} />
            ) : (
              <div className={styles.progressIndeterminate} />
            )}
          </div>
        </div>
      )}

      {errorMessage && (
        <p role="alert" className={styles.errorBox}>
          {errorMessage}
        </p>
      )}

      {statusMessage && !errorMessage && !busyInstalling && (
        <p role="status" className={styles.statusText}>
          {statusMessage}
        </p>
      )}

      <div className={styles.actions}>
        {banner && update?.available && (
          busyInstalling ? (
            <Button
              type="button"
              size="xs"
              variant="quiet"
              onClick={() => setPopoverOpen(false)}
            >
              {t('desktop:update.downloadInBackground', 'Download in background')}
            </Button>
          ) : (
            <Button
              type="button"
              size="xs"
              variant="quiet"
              data-desktop-update-dismiss=""
              onClick={dismissCurrentVersion}
            >
              {t('desktop:update.dismissVersion', 'Ignore this version')}
            </Button>
          )
        )}
        {update?.available ? (
          <Button
            type="button"
            size="xs"
            variant="primary"
            data-desktop-update-install=""
            loading={busyInstalling}
            disabled={phase === 'checking'}
            onClick={() => void install()}
          >
            {phase === 'error'
              ? t('desktop:update.retryUpdate', 'Retry update')
              : busyInstalling
                ? t('desktop:update.updating', 'Updating...')
                : t('desktop:update.updateAndRestart', 'Update & restart')}
          </Button>
        ) : (
          <Button
            type="button"
            size="xs"
            variant="outline"
            loading={phase === 'checking'}
            onClick={() => void check()}
          >
            {t('desktop:update.checkForUpdates', 'Check for updates')}
          </Button>
        )}
      </div>
    </div>
  );

  if (!banner) {
    return (
      <aside data-desktop-update="" aria-label={t('desktop:update.ariaLabel', 'Desktop updates')}>
        {content}
      </aside>
    );
  }

  return (
    <div data-desktop-update="" data-desktop-update-state={phase}>
      <PopoverRoot open={popoverOpen} onOpenChange={setPopoverOpen}>
        <PopoverTrigger
          render={
            <button
              type="button"
              className={styles.trigger}
              data-desktop-update-trigger=""
              data-state={phase === 'idle' ? 'ready' : phase}
              aria-label={t('desktop:update.triggerAriaLabel', 'Desktop update {version}', {
                version: versionLabel,
              })}
              title={t('desktop:update.triggerTitle', 'BubAI {version} available', {
                version: versionLabel,
              })}
            >
              <span className={styles.triggerDot} aria-hidden="true" />
              <span>{triggerLabel}</span>
            </button>
          }
        />
        <PopoverPopup
          align="end"
          side="bottom"
          sideOffset={8}
          data-desktop-update-popover=""
          aria-label={t('desktop:update.ariaLabel', 'Desktop updates')}
        >
          {content}
        </PopoverPopup>
      </PopoverRoot>
    </div>
  );
}
