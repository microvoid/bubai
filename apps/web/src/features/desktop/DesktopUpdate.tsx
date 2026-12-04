import { useEffect, useRef, useState } from 'react';
import { Button } from '../../design-system/ui/Button';
import { isTauriDesktop, onDesktopEvent, updaterCheck, updaterInstall, type UpdaterCheckResult } from '../../shared/desktop-bridge';

const BACKGROUND_CHECK_INTERVAL_MS = 30 * 60 * 1000;
const FOCUS_CHECK_THROTTLE_MS = 10 * 60 * 1000;

export function DesktopUpdate({ banner = false }: { banner?: boolean }) {
  const [update, setUpdate] = useState<UpdaterCheckResult | null>(null);
  const [busy, setBusy] = useState<'checking' | 'installing' | null>(null);
  const [status, setStatus] = useState('');
  const [dismissedVersion, setDismissedVersion] = useState<string | null>(null);
  const lastCheckAtRef = useRef(0);
  const busyRef = useRef(busy);
  busyRef.current = busy;

  async function check() {
    setBusy('checking'); setStatus('');
    lastCheckAtRef.current = Date.now();
    try {
      const result = await updaterCheck();
      if (!result) throw new Error('Could not check for updates. Try again.');
      setUpdate(result);
      setDismissedVersion(null);
      setStatus(!result.enabled ? 'Updates are not configured for this build.' : result.available ? '' : 'You’re up to date.');
    } catch (error) { setStatus(String(error)); }
    finally { setBusy(null); }
  }

  useEffect(() => {
    if (!isTauriDesktop()) return;
    let active = true;

    const runBackgroundCheck = () => {
      if (busyRef.current) return;
      lastCheckAtRef.current = Date.now();
      // Background checks never download or restart without a user action.
      void updaterCheck().then(result => {
        if (active && result) setUpdate(result);
      }).catch(() => {});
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

    const off = onDesktopEvent<{ chunkLength: number; contentLength?: number }>('updater:progress', progress => {
      if (active) setStatus(progress.contentLength ? 'Downloading update…' : 'Preparing update…');
    });
    return () => {
      active = false;
      window.clearInterval(timer);
      window.removeEventListener('focus', onFocusOrVisible);
      document.removeEventListener('visibilitychange', onFocusOrVisible);
      off();
    };
  }, []);

  const dismissed = Boolean(update?.version && dismissedVersion === update.version);
  if (!isTauriDesktop() || (banner && (!update?.available || dismissed))) return null;

  async function install() {
    setBusy('installing'); setStatus('Downloading update…');
    try {
      if (!await updaterInstall()) throw new Error('The update could not be installed. Your current version is still available.');
      setStatus('Restarting BubAI…');
    } catch (error) { setStatus(String(error)); setBusy(null); }
  }

  return <aside data-desktop-update="" aria-label="Desktop updates" style={banner ? {
    position: 'fixed', insetInlineEnd: 16, insetBlockEnd: 16, zIndex: 40,
    maxWidth: 400, padding: 16, borderRadius: 12,
    background: 'var(--bg-primary)', border: '1px solid var(--border-subtle)',
    boxShadow: '0 10px 30px rgba(0, 0, 0, 0.14)',
  } : { marginBlockStart: 16 }}>
    {update?.available && <p style={{ marginBlockStart: 0, marginBlockEnd: 10 }}>BubAI {update.version} is ready. Restarting briefly disconnects local agents.</p>}
    {update?.available && update.notes && !banner && <details><summary>Release notes</summary><p style={{ whiteSpace: 'pre-wrap' }}>{update.notes}</p></details>}
    <div style={{ display: 'flex', gap: 8 }}>
      {update?.available
        ? <Button size="sm" loading={busy === 'installing'} disabled={busy === 'checking'} onClick={() => void install()}>Update and restart</Button>
        : <Button size="sm" loading={busy === 'checking'} onClick={() => void check()}>Check for updates</Button>}
      {banner && <Button size="sm" variant="quiet" disabled={busy === 'installing'} onClick={() => setDismissedVersion(update?.version ?? 'dismissed')}>Later</Button>}
    </div>
    {status && <p role="status" style={{ marginBlockStart: 8, marginBlockEnd: 0 }}>{status}</p>}
  </aside>;
}
