import { useEffect, useState } from 'react';
import { Button } from '../../design-system/ui/Button';
import { Header } from '../../design-system/ui/Header';
import { Input } from '../../design-system/ui/Input';
import { appGetShortcut, appSetShortcut, isTauriDesktop } from '../../shared/desktop-bridge';
import { DesktopUpdate } from './DesktopUpdate';

export function DesktopPreferences() {
  const [shortcut, setShortcut] = useState('');
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  useEffect(() => {
    if (!isTauriDesktop()) return;
    let active = true;
    void appGetShortcut().then(value => { if (active) setShortcut(value ?? ''); })
      .catch(error => { if (active) setStatus(String(error)); });
    return () => { active = false; };
  }, []);
  if (!isTauriDesktop()) return null;
  return <section aria-labelledby="desktop-preferences" style={{ marginBlockStart: 'var(--space-6)' }}>
    <Header id="desktop-preferences" title="Desktop" />
    <form onSubmit={event => {
      event.preventDefault();
      setBusy(true); setStatus('');
      void appSetShortcut(shortcut.trim()).then(value => {
        if (value === null) throw new Error('Could not register this shortcut. Try another combination.');
        setShortcut(value); setStatus(value ? 'Shortcut saved.' : 'Shortcut disabled.');
      }).catch(error => setStatus(String(error))).finally(() => setBusy(false));
    }}>
      <label htmlFor="desktop-shortcut">Show BubAI shortcut</label>
      <div style={{ display: 'flex', gap: 8, marginBlock: 8 }}>
        <Input id="desktop-shortcut" value={shortcut} onValueChange={setShortcut}
          placeholder="CommandOrControl+Shift+B" aria-describedby="desktop-shortcut-help" />
        <Button type="submit" size="sm" loading={busy}>Save shortcut</Button>
      </div>
      <p id="desktop-shortcut-help" className="text-caption text-secondary">Leave empty to disable. A shortcut used by another app may be unavailable.</p>
      {status && <p role="status">{status}</p>}
    </form>
    <DesktopUpdate />
  </section>;
}
