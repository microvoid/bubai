/**
 * Appearance controls ported from references/buzz-app/src/app/AppearanceSettings.tsx
 * (ThemePicker + Accent color swatches + Vibe level / Bubble contrast + Language).
 */
import { useTranslation } from 'react-i18next';
import { CircleIcon } from '../../design-system/icons/index';
import { IconButton } from '../../design-system/ui/IconButton';
import { Select } from '../../design-system/ui/Select';
import { SettingsGroup } from '../../design-system/ui/SettingsGroup';
import { ThemePicker } from '../../design-system/ui/ThemePicker';
import { LanguageSelect, type ServerLocaleSyncFn } from '../../shared/i18n';
import { ACCENTS, accentButtonStyle } from '../../shared/theme/accent';
import { appearance, useAppearance } from '../../shared/theme/service';
import styles from './AppearanceControls.module.css';

export function AppearanceControls({
  onSyncLocale,
}: {
  onSyncLocale?: ServerLocaleSyncFn;
} = {}) {
  const { t } = useTranslation(['settings', 'common']);
  const { preference, mode, accent, contrast } = useAppearance();

  return (
    <div className={styles.root}>
      <SettingsGroup>
        <div className={styles.visualBlock}>
          <span className={`text-body-sm ${styles.blockLabel}`}>
            {t('settings:appearance.theme', 'Theme')}
          </span>
          <ThemePicker
            value={preference}
            onValueChange={(next) => appearance.setMode(next)}
            labels={{
              groupLabel: t('settings:appearance.theme', 'Theme'),
              system: t('settings:appearance.system', 'Follow System'),
              light: t('settings:appearance.light', 'Light'),
              dark: t('settings:appearance.dark', 'Dark'),
            }}
          />
        </div>

        <div className={styles.visualBlock}>
          <span className={`text-body-sm ${styles.blockLabel}`}>
            {t('settings:appearance.accentColor', 'Accent color')}
          </span>
          <div data-accent-colors="" className={styles.swatches}>
            {ACCENTS.map((color) => {
              const colorLabel =
                color === 'bee'
                  ? t('settings:appearance.accentHoney', 'Honey')
                  : `${color.charAt(0).toUpperCase()}${color.slice(1)}`;
              return (
                <IconButton
                  key={color}
                  data-color-swatch=""
                  data-accent={color}
                  data-color-mode={mode}
                  style={accentButtonStyle}
                  variant="primary"
                  size="sm"
                  shape="round"
                  aria-label={t('settings:appearance.accentColorAria', '{color} accent color', {
                    color: colorLabel,
                  })}
                  title={colorLabel}
                  aria-pressed={accent === color}
                  onClick={() => appearance.setAccent(color)}
                  icon={
                    <CircleIcon
                      size={20}
                      strokeWidth={3}
                      aria-hidden="true"
                      style={{ opacity: accent === color ? 1 : 0 }}
                    />
                  }
                />
              );
            })}
          </div>
        </div>

        <Select
          variant="preference"
          size="sm"
          align="end"
          label={t('settings:appearance.vibeLevel', 'Vibe level')}
          value={contrast}
          groups={[
            {
              label: t('settings:appearance.vibeLevel', 'Vibe level'),
              options: [
                { value: 'low', label: t('settings:appearance.vibeChillin', 'Chillin’') },
                { value: 'high', label: t('settings:appearance.vibeBuzzin', 'Buzzin’') },
              ],
            },
          ]}
          onValueChange={(value) => {
            if (value === 'low' || value === 'high') {
              appearance.setContrast(value);
            }
          }}
        />

        <LanguageSelect
          testId="language-select"
          variant="preference"
          size="sm"
          align="end"
          description={t(
            'settings:language.description',
            'Choose the display language for BubAI.',
          )}
          syncServer={onSyncLocale}
        />
      </SettingsGroup>
    </div>
  );
}
