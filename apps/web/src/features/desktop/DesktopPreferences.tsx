import { useEffect, useState } from 'react';
import { Button } from '../../design-system/ui/Button';
import { Field } from '../../design-system/ui/Field';
import { Input } from '../../design-system/ui/Input';
import { appGetShortcut, appSetShortcut, isTauriDesktop } from '../../shared/desktop-bridge';
import styles from './DesktopSettings.module.css';
import { DesktopUpdate } from './DesktopUpdate';

export function DesktopPreferences() {
  const [shortcut, setShortcut] = useState('');
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');

  useEffect(() => {
    if (!isTauriDesktop()) return;
    let active = true;
    void appGetShortcut()
      .then(value => {
        if (active) setShortcut(value ?? '');
      })
      .catch(error => {
        if (active) setStatus(String(error));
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
          <h2 id="desktop-preferences" className={styles.paneTitle}>桌面与更新</h2>
          <p className={styles.paneDescription}>配置全局唤起快捷键与桌面端版本更新。</p>
        </div>
      </div>

      <div className={styles.formCard}>
        <form
          className={styles.form}
          onSubmit={event => {
            event.preventDefault();
            setBusy(true);
            setStatus('');
            void appSetShortcut(shortcut.trim())
              .then(value => {
                if (value === null) {
                  throw new Error('Could not register this shortcut. Try another combination.');
                }
                setShortcut(value);
                setStatus(value ? '快捷键已保存。' : '快捷键已关闭。');
              })
              .catch(error => setStatus(String(error)))
              .finally(() => setBusy(false));
          }}
        >
          <div className={styles.inlineFieldRow}>
            <div className={styles.inlineFieldGrow}>
              <Field label="显示 BubAI 全局快捷键">
                <Input
                  id="desktop-shortcut"
                  value={shortcut}
                  onValueChange={setShortcut}
                  placeholder="CommandOrControl+Shift+B"
                  aria-describedby="desktop-shortcut-help"
                />
              </Field>
            </div>
            <Button type="submit" variant="outline" size="sm" loading={busy}>
              保存快捷键
            </Button>
          </div>
          <p id="desktop-shortcut-help" className="text-body-sm text-subtle" style={{ margin: 0 }}>
            留空可关闭全局快捷键。若与其他应用冲突，系统可能无法注册该组合键。
          </p>
          {status && <p role="status" className={styles.noticeBanner}>{status}</p>}
        </form>
      </div>

      <div className={styles.section}>
        <div className={styles.groupHeader}>
          <h3 className={styles.groupTitle}>应用更新</h3>
        </div>
        <div className={styles.formCard}>
          <DesktopUpdate />
        </div>
      </div>
    </section>
  );
}
