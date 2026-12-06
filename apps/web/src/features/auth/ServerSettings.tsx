import { useState, type FormEvent } from 'react';
import { CaretDownIcon } from '../../design-system/icons';
import { Button } from '../../design-system/ui/Button';
import { Field } from '../../design-system/ui/Field';
import { Input } from '../../design-system/ui/Input';
import styles from '../desktop/DesktopSettings.module.css';
import { AUTH_SERVER_HTTP, setConfiguredServerUrl } from './auth-client';
import { normalizeServerUrl } from './server-url';

export function ServerSettings({ collapsible = true }: { collapsible?: boolean }) {
  const [value, setValue] = useState(AUTH_SERVER_HTTP);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function switchServer(event: FormEvent) {
    event.preventDefault();
    setError(null);
    try {
      const server = normalizeServerUrl(value);
      if (server === AUTH_SERVER_HTTP) {
        setValue(server);
        return;
      }
      setBusy(true);
      await setConfiguredServerUrl(server);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '切换服务器失败，请重试');
    } finally {
      setBusy(false);
    }
  }

  const formContent = (
    <form onSubmit={event => void switchServer(event)} className={styles.form}>
      <Field label="目标服务器地址">
        <Input
          value={value}
          onChange={event => setValue(event.target.value)}
          placeholder="https://bubai.app"
          autoComplete="url"
          spellCheck={false}
          disabled={busy}
          data-desktop-server-url=""
        />
      </Field>
      <p className="text-body-sm text-subtle" style={{ margin: 0 }}>
        切换后将停止当前本地 Agent 并重新连接。各服务器的登录信息单独保存。
      </p>
      {error && <p role="alert" className={styles.errorBanner}>{error}</p>}
      <div className={styles.formActions}>
        <Button
          type="submit"
          variant={collapsible ? 'outline' : 'primary'}
          size="sm"
          loading={busy}
          disabled={value.trim() === AUTH_SERVER_HTTP}
          data-desktop-switch-server=""
        >
          切换服务器
        </Button>
      </div>
    </form>
  );

  if (collapsible) {
    return (
      <details className={styles.advanced} data-desktop-server-settings="" style={{ marginBlockStart: 'var(--space-4)' }}>
        <summary className={styles.advancedSummary}>
          <span className={styles.advancedTitle}>
            <CaretDownIcon size={14} className={styles.advancedChevron} aria-hidden="true" />
            <span>服务器</span>
          </span>
          <span className={styles.advancedMeta}>{AUTH_SERVER_HTTP}</span>
        </summary>
        <div className={styles.advancedBody}>{formContent}</div>
      </details>
    );
  }

  return (
    <section className={styles.pane} aria-labelledby="desktop-server-title" data-desktop-server-settings="">
      <div className={styles.paneHeader}>
        <div className={styles.paneHeadingGroup}>
          <h2 id="desktop-server-title" className={styles.paneTitle}>服务器</h2>
          <p className={styles.paneDescription}>切换桌面端连接的 BubAI 服务器地址。</p>
        </div>
      </div>

      <div className={styles.statusBar}>
        <div className={styles.statusInfo}>
          <span className={styles.statusDot} data-state="running" aria-hidden="true" />
          <div className={styles.statusText}>
            <span className={styles.statusTitle}>当前服务器</span>
            <span className={styles.agentPath}>{AUTH_SERVER_HTTP}</span>
          </div>
        </div>
      </div>

      <div className={styles.formCard}>{formContent}</div>
    </section>
  );
}
