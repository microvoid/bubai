/**
 * Appearance controls: ThemePicker + Accent color swatches + Surface contrast + Language.
 */
import { useTranslation } from 'react-i18next';
import { CircleIcon } from '../../design-system/icons/index';
import { IconButton } from '../../design-system/ui/IconButton';
import { Select } from '../../design-system/ui/Select';
import { SettingsGroup } from '../../design-system/ui/SettingsGroup';
import { ThemePicker } from '../../design-system/ui/ThemePicker';
import { LanguageSelect, type ServerLocaleSyncFn } from '../../shared/i18n';
import { ACCENTS, accentButtonStyle, type Accent } from '../../shared/theme/accent';
import { appearance, useAppearance } from '../../shared/theme/service';
import styles from './AppearanceControls.module.css';

export function AppearanceControls({
  onSyncLocale,
}: {
  onSyncLocale?: ServerLocaleSyncFn;
} = {}) {
  const { t } = useTranslation(['settings', 'common']);
  const { preference, mode, accent, contrast } = useAppearance();

  const accentLabels: Record<Accent, string> = {
    bee: t('settings:appearance.accentHoney', 'Honey'),
    magenta: t('settings:appearance.accentMagenta', 'Magenta'),
    iris: t('settings:appearance.accentIris', 'Iris'),
    cobalt: t('settings:appearance.accentCobalt', 'Cobalt'),
    citrus: t('settings:appearance.accentCitrus', 'Citrus'),
    mono: t('settings:appearance.accentMono', 'Neutral'),
  };

  return (
    <div className={styles.root}>
      <SettingsGroup>
        <div className={`${styles.visualBlock} ${styles.themePickerWrap}`}>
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
              const colorLabel = accentLabels[color];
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
          label={t('settings:appearance.vibeLevel', 'Surface contrast')}
          value={contrast}
          groups={[
            {
              label: t('settings:appearance.vibeLevel', 'Surface contrast'),
              options: [
                { value: 'low', label: t('settings:appearance.vibeChillin', 'Subtle') },
                { value: 'high', label: t('settings:appearance.vibeBuzzin', 'High') },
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
