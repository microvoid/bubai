import { useEffect, useRef, useState } from 'react';
import { Button } from '../../design-system/ui/Button';
import { PopoverPopup, PopoverRoot, PopoverTrigger } from '../../design-system/ui/Popover';
import {
  isTauriDesktop,
  onDesktopEvent,
  updaterCheck,
  updaterInstall,
  type UpdaterCheckResult,
} from '../../shared/desktop-bridge';
import styles from './DesktopUpdate.module.css';

const BACKGROUND_CHECK_INTERVAL_MS = 30 * 60 * 1000;
const FOCUS_CHECK_THROTTLE_MS = 10 * 60 * 1000;
const DISMISSED_VERSION_STORAGE_KEY = 'bubai:desktop_update_dismissed_version';

interface DownloadProgress {
  downloadedBytes: number;
  totalBytes: number | null;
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

function formatErrorMessage(cause: unknown): string {
  if (cause instanceof Error && cause.message.trim()) return cause.message.trim();
  const raw = String(cause ?? '').trim();
  return raw.replace(/^Error:\s*/i, '') || '更新安装失败，当前版本仍可正常使用。';
}

export function DesktopUpdate({ banner = false }: { banner?: boolean }) {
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

  async function check() {
    setPhase('checking');
    setStatusMessage('');
    setErrorMessage('');
    lastCheckAtRef.current = Date.now();
    try {
      const result = await updaterCheck();
      if (!result) throw new Error('无法检查更新，请稍后重试。');
      setUpdate(result);
      if (result.available && result.version) {
        setDismissedVersion(null);
        writeDismissedVersion(null);
      }
      setStatusMessage(
        !result.enabled
          ? '当前构建未启用自动更新。'
          : result.available
            ? ''
            : '已是最新版本。',
      );
      setPhase('idle');
    } catch (cause) {
      setErrorMessage(formatErrorMessage(cause));
      setPhase('error');
    }
  }

  useEffect(() => {
    if (!isTauriDesktop()) return;
    let active = true;

    const runBackgroundCheck = () => {
      if (phaseRef.current === 'checking' || phaseRef.current === 'downloading' || phaseRef.current === 'restarting') {
        return;
      }
      lastCheckAtRef.current = Date.now();
      // Background checks never download or restart without a user action.
      void updaterCheck()
        .then((result) => {
          if (active && result) setUpdate(result);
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

    return () => {
      active = false;
      window.clearInterval(timer);
      window.removeEventListener('focus', onFocusOrVisible);
      document.removeEventListener('visibilitychange', onFocusOrVisible);
      off();
    };
  }, []);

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
    try {
      const ok = await updaterInstall();
      if (!ok) {
        throw new Error('The update could not be installed. Your current version is still available.');
      }
      setPhase('restarting');
    } catch (cause) {
      setErrorMessage(formatErrorMessage(cause));
      setPhase('error');
    }
  }

  function dismissCurrentVersion() {
    const next = version || 'dismissed';
    setDismissedVersion(next);
    writeDismissedVersion(next);
    setPopoverOpen(false);
  }

  const versionLabel = version ? `v${version.replace(/^v/i, '')}` : '新版本';
  const triggerLabel =
    phase === 'restarting'
      ? '正在重启…'
      : phase === 'downloading'
        ? percent !== null
          ? `下载中 ${percent}%`
          : '下载更新…'
        : phase === 'error'
          ? '更新失败'
          : `更新 ${versionLabel}`;

  const stateBadge =
    phase === 'restarting'
      ? { text: '准备重启', tone: undefined }
      : phase === 'downloading'
        ? { text: percent !== null ? `${percent}%` : '下载中', tone: undefined }
        : phase === 'error'
          ? { text: '失败', tone: 'danger' as const }
          : update?.available
            ? { text: '可更新', tone: 'success' as const }
            : null;

  const content = (
    <div className={banner ? styles.popoverBody : styles.settingsCard}>
      <div className={styles.header}>
        <div className={styles.titleGroup}>
          <h3 className={styles.title}>
            {update?.available ? `BubAI ${versionLabel}` : '桌面端更新'}
          </h3>
          {stateBadge && (
            <span className={styles.versionTag} data-tone={stateBadge.tone}>
              {stateBadge.text}
            </span>
          )}
        </div>
      </div>

      {update?.available ? (
        <p className={styles.description}>
          新版本已就绪。更新并重启会短暂断开本地 Agent，重启后自动恢复连接。
        </p>
      ) : (
        <p className={styles.description}>
          检查并安装 BubAI 桌面端最新版本。
        </p>
      )}

      {update?.available && update.notes && (
        <details className={styles.notes}>
          <summary>查看更新说明</summary>
          <p className={styles.notesBody}>{update.notes}</p>
        </details>
      )}

      {busyInstalling && (
        <div className={styles.progressBlock} role="status" aria-live="polite">
          <div className={styles.progressMeta}>
            <span>{phase === 'restarting' ? '正在安装并重启 BubAI…' : '正在下载更新包…'}</span>
            <span>
              {phase === 'restarting'
                ? '100%'
                : progress.totalBytes
                  ? `${percent ?? 0}% · ${formatMegabytes(progress.downloadedBytes)} / ${formatMegabytes(progress.totalBytes)}`
                  : progress.downloadedBytes > 0
                    ? formatMegabytes(progress.downloadedBytes)
                    : '准备中'}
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
              后台下载
            </Button>
          ) : (
            <Button
              type="button"
              size="xs"
              variant="quiet"
              data-desktop-update-dismiss=""
              onClick={dismissCurrentVersion}
            >
              忽略此版本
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
            {phase === 'error' ? '重试更新' : busyInstalling ? '更新中…' : '更新并重启'}
          </Button>
        ) : (
          <Button
            type="button"
            size="xs"
            variant="outline"
            loading={phase === 'checking'}
            onClick={() => void check()}
          >
            检查更新
          </Button>
        )}
      </div>
    </div>
  );

  if (!banner) {
    return (
      <aside data-desktop-update="" aria-label="Desktop updates">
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
              aria-label={`Desktop update ${versionLabel}`}
              title={`BubAI ${versionLabel} 可用`}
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
          aria-label="Desktop updates"
        >
          {content}
        </PopoverPopup>
      </PopoverRoot>
    </div>
  );
}
