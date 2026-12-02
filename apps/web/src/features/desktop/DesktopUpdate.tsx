import { useEffect, useState } from 'react';
import { Button } from '../../design-system/ui/Button';
import { isTauriDesktop, onDesktopEvent, updaterCheck, updaterInstall, type UpdaterCheckResult } from '../../shared/desktop-bridge';

export function DesktopUpdate({ banner = false }: { banner?: boolean }) {
  const [update, setUpdate] = useState<UpdaterCheckResult | null>(null);
  const [busy, setBusy] = useState<'checking' | 'installing' | null>(null);
  const [status, setStatus] = useState('');
  const [dismissed, setDismissed] = useState(false);
  async function check() {
    setBusy('checking'); setStatus('');
    try {
      const result = await updaterCheck();
      if (!result) throw new Error('Could not check for updates. Try again.');
      setUpdate(result); setDismissed(false);
      setStatus(!result.enabled ? 'Updates are not configured for this build.' : result.available ? '' : 'You’re up to date.');
    } catch (error) { setStatus(String(error)); }
    finally { setBusy(null); }
  }
  useEffect(() => {
    if (!isTauriDesktop()) return;
    let active = true;
    // Background checks never download or restart without a user action.
    void updaterCheck().then(result => { if (active) setUpdate(result); }).catch(() => {});
    const off = onDesktopEvent<{ chunkLength: number; contentLength?: number }>('updater:progress', progress => {
      if (active) setStatus(progress.contentLength ? 'Downloading update…' : 'Preparing update…');
    });
    return () => { active = false; off(); };
  }, []);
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
    maxWidth: 400, padding: 16, borderRadius: 12, background: 'var(--bg-primary)', border: '1px solid var(--border-subtle)',
  } : { marginBlockStart: 16 }}>
    {update?.available && <p>BubAI {update.version} is ready. Restarting briefly disconnects local agents.</p>}
    {update?.available && update.notes && !banner && <details><summary>Release notes</summary><p style={{ whiteSpace: 'pre-wrap' }}>{update.notes}</p></details>}
    <div style={{ display: 'flex', gap: 8 }}>
      {update?.available
        ? <Button size="sm" loading={busy === 'installing'} disabled={busy === 'checking'} onClick={() => void install()}>Update and restart</Button>
        : <Button size="sm" loading={busy === 'checking'} onClick={() => void check()}>Check for updates</Button>}
      {banner && <Button size="sm" variant="quiet" disabled={busy === 'installing'} onClick={() => setDismissed(true)}>Later</Button>}
    </div>
    {status && <p role="status">{status}</p>}
  </aside>;
}
