import { useState, type FormEvent } from 'react';
import { Button } from '../../design-system/ui/Button';
import { Field } from '../../design-system/ui/Field';
import { Input } from '../../design-system/ui/Input';
import { AUTH_SERVER_HTTP, setConfiguredServerUrl } from './auth-client';
import { normalizeServerUrl } from './server-url';
import styles from '../desktop/DesktopSettings.module.css';

export function ServerSettings() {
  const [value, setValue] = useState(AUTH_SERVER_HTTP);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function switchServer(event: FormEvent) {
    event.preventDefault();
    setError(null);
    try {
      const server = normalizeServerUrl(value);
      if (server === AUTH_SERVER_HTTP) { setValue(server); return; }
      setBusy(true);
      await setConfiguredServerUrl(server);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '切换服务器失败，请重试');
    } finally {
      setBusy(false);
    }
  }

  return (
    <details className={styles.section} data-desktop-server-settings="">
      <summary className="text-body">服务器 · {AUTH_SERVER_HTTP}</summary>
      <form onSubmit={event => void switchServer(event)} className={styles.form}>
        <Field label="服务器地址"><Input value={value} onChange={event => setValue(event.target.value)}
          placeholder="https://bubai.app" autoComplete="url" spellCheck={false} disabled={busy}
          data-desktop-server-url="" /></Field>
        <p className="text-body-sm text-subtle">切换后将停止当前本地 Agent 并重新连接。各服务器的登录信息单独保存。</p>
        {error && <p role="alert" className="text-body-sm">{error}</p>}
        <Button type="submit" variant="outline" loading={busy} disabled={value.trim() === AUTH_SERVER_HTTP}
          data-desktop-switch-server="">切换服务器</Button>
      </form>
    </details>
  );
}
