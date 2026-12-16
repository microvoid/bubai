import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../design-system/ui/Button';
import { Field } from '../../design-system/ui/Field';
import { Input } from '../../design-system/ui/Input';
import { appGetShortcut, appSetShortcut, isTauriDesktop } from '../../shared/desktop-bridge';
import styles from './DesktopSettings.module.css';
import { DesktopDiagnosticsSection } from './DesktopDiagnosticsSection';
import { DesktopUpdate } from './DesktopUpdate';

export function DesktopPreferences() {
  const { t } = useTranslation();
  const [shortcut, setShortcut] = useState('');
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    if (!isTauriDesktop()) return;
    let active = true;
    void appGetShortcut()
      .then(value => {
        if (active) setShortcut(value ?? '');
      })
      .catch(cause => {
        if (active) setError(cause instanceof Error ? cause.message : String(cause));
      });
    return () => {
      active = false;
    };
  }, []);

  if (!isTauriDesktop()) return null;

  return (
    <section className={styles.pane} aria-labelledby="desktop-preferences">
      <div className={styles.paneHeader}>
        <div className={styles.paneHeadingGroup}>
          <h2 id="desktop-preferences" className={styles.paneTitle}>
            {t('desktop:preferences.title', 'Desktop & Updates')}
          </h2>
          <p className={styles.paneDescription}>
            {t(
              'desktop:preferences.description',
              'Configure the global launch shortcut and desktop app updates.',
            )}
          </p>
        </div>
      </div>

      <div className={styles.formCard}>
        <form
          className={styles.form}
          onSubmit={event => {
            event.preventDefault();
            setBusy(true);
            setStatus('');
            setError('');
            void appSetShortcut(shortcut.trim())
              .then(value => {
                if (value === null) {
                  throw new Error(
                    t(
                      'desktop:preferences.shortcutRegisterFailed',
                      'Could not register this shortcut. Try another combination.',
                    ),
                  );
                }
                setShortcut(value);
                setStatus(
                  value
                    ? t('desktop:preferences.shortcutSaved', 'Shortcut saved.')
                    : t('desktop:preferences.shortcutDisabled', 'Shortcut disabled.'),
                );
              })
              .catch(cause => setError(cause instanceof Error ? cause.message : String(cause)))
              .finally(() => setBusy(false));
          }}
        >
          <div className={styles.inlineFieldRow}>
            <div className={styles.inlineFieldGrow}>
              <Field label={t('desktop:preferences.shortcutLabel', 'Global shortcut to show BubAI')}>
                <Input
                  id="desktop-shortcut"
                  value={shortcut}
                  onValueChange={setShortcut}
                  placeholder="CommandOrControl+Shift+B"
                  aria-describedby="desktop-shortcut-help"
                />
              </Field>
            </div>
            <Button type="submit" variant="subtle" size="sm" loading={busy}>
              {t('desktop:preferences.saveShortcut', 'Save shortcut')}
            </Button>
          </div>
          <p id="desktop-shortcut-help" className="text-body-sm text-subtle" style={{ margin: 0 }}>
            {t(
              'desktop:preferences.shortcutHelp',
              'Leave empty to disable the global shortcut. If it conflicts with another app, the system may fail to register it.',
            )}
          </p>
          {error && <p role="alert" className={styles.errorBanner}>{error}</p>}
          {status && !error && <p role="status" className={styles.noticeBanner}>{status}</p>}
        </form>
      </div>

      <div className={styles.section}>
        <div className={styles.groupHeader}>
          <h3 className={styles.groupTitle}>
            {t('desktop:preferences.updatesTitle', 'App Updates')}
          </h3>
        </div>
        <div className={styles.formCard}>
          <DesktopUpdate />
        </div>
      </div>

      <div className={styles.section}>
        <div className={styles.groupHeader}>
          <h3 id="desktop-diagnostics-title" className={styles.groupTitle}>
            {t('desktop:diagnostics.sectionTitle', 'Diagnostics')}
          </h3>
        </div>
        <div className={styles.formCard}>
          <DesktopDiagnosticsSection />
        </div>
      </div>
    </section>
  );
}
