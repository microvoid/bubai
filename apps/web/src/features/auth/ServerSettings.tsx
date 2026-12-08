import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { CaretDownIcon } from '../../design-system/icons';
import { Button } from '../../design-system/ui/Button';
import { Field } from '../../design-system/ui/Field';
import { Input } from '../../design-system/ui/Input';
import styles from '../desktop/DesktopSettings.module.css';
import { AUTH_SERVER_HTTP, setConfiguredServerUrl } from './auth-client';
import { normalizeServerUrl } from './server-url';

export function ServerSettings({ collapsible = true }: { collapsible?: boolean }) {
  const { t } = useTranslation(['settings']);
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
      setError(
        cause instanceof Error
          ? cause.message
          : t('settings:server.switchFailed', 'Failed to switch server. Please try again.'),
      );
    } finally {
      setBusy(false);
    }
  }

  const formContent = (
    <form onSubmit={event => void switchServer(event)} className={styles.form}>
      <Field label={t('settings:server.targetUrlLabel', 'Target server URL')}>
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
        {t(
          'settings:server.switchNotice',
          'Switching servers stops the current local agent and reconnects. Sign-in credentials are stored separately for each server.',
        )}
      </p>
      {error && <p role="alert" className={styles.errorBanner}>{error}</p>}
      <div className={styles.formActions}>
        <Button
          type="submit"
          variant={collapsible ? 'subtle' : 'primary'}
          size="sm"
          loading={busy}
          disabled={value.trim() === AUTH_SERVER_HTTP}
          data-desktop-switch-server=""
        >
          {t('settings:server.switchAction', 'Switch server')}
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
            <span>{t('settings:server.title', 'Server')}</span>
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
          <h2 id="desktop-server-title" className={styles.paneTitle}>
            {t('settings:server.title', 'Server')}
          </h2>
          <p className={styles.paneDescription}>
            {t('settings:server.description', 'Switch the BubAI server URL used by the desktop app.')}
          </p>
        </div>
      </div>

      <div className={styles.statusBar}>
        <div className={styles.statusInfo}>
          <span className={styles.statusDot} data-state="running" aria-hidden="true" />
          <div className={styles.statusText}>
            <span className={styles.statusTitle}>{t('settings:server.currentServer', 'Current server')}</span>
            <span className={styles.agentPath}>{AUTH_SERVER_HTTP}</span>
          </div>
        </div>
      </div>

      <div className={styles.formCard}>{formContent}</div>
    </section>
  );
}
