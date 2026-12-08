import { useMemo, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  LOCALE_META,
  SUPPORTED_LOCALES,
  isSupportedLocale,
  type LocalePreference,
} from '@bubai/i18n';
import { GlobeIcon } from '../../design-system/icons/index';
import { Select } from '../../design-system/ui/Select';
import { setLocalePreference, useLocale, type ServerLocaleSyncFn } from './service';
import styles from './LanguageSelect.module.css';

export interface LanguageSelectProps {
  /** Default: 'language-select' */
  testId?: string;
  variant?: 'inline' | 'field' | 'compact' | 'preference';
  size?: 'xs' | 'sm' | 'md';
  appearance?: 'outlined' | 'subtle' | 'glass-ghost' | 'inverted' | 'link';
  align?: 'start' | 'center' | 'end';
  description?: ReactNode;
  showIcon?: boolean;
  showDetectedSystem?: boolean;
  syncServer?: ServerLocaleSyncFn;
  disabled?: boolean;
}

export function LanguageSelect({
  testId = 'language-select',
  variant = 'compact',
  size = 'sm',
  appearance = 'outlined',
  align = 'end',
  description,
  showIcon = true,
  showDetectedSystem = true,
  syncServer,
  disabled = false,
}: LanguageSelectProps) {
  const { t } = useTranslation(['settings', 'common']);
  const { preference, systemLocale } = useLocale();

  const systemLabel = useMemo(() => {
    if (!showDetectedSystem) {
      return t('settings:language.followSystem', 'Follow System');
    }
    const detectedAutonym = LOCALE_META[systemLocale].autonym;
    return t('settings:language.followSystemDetected', 'Follow System ({language})', {
      language: detectedAutonym,
    });
  }, [showDetectedSystem, systemLocale, t]);

  const groups = useMemo(
    () => [
      {
        label: '',
        options: [
          {
            value: 'system',
            label: systemLabel,
          },
        ],
      },
      {
        label: '',
        separator: true,
        options: SUPPORTED_LOCALES.map((code) => ({
          value: code,
          label: LOCALE_META[code].autonym,
        })),
      },
    ],
    [systemLabel],
  );

  const valueLabel =
    preference === 'system'
      ? t('settings:language.followSystem', 'Follow System')
      : LOCALE_META[preference].autonym;

  const valueTitle =
    preference === 'system' ? systemLabel : LOCALE_META[preference].autonym;

  const leadingIcon = showIcon ? (
    <GlobeIcon
      size={size === 'xs' ? 13 : 14}
      className={styles.globeIcon}
      aria-hidden="true"
    />
  ) : undefined;

  const handleChange = (nextValue: string) => {
    const nextPref: LocalePreference =
      nextValue === 'system'
        ? 'system'
        : isSupportedLocale(nextValue)
          ? nextValue
          : 'system';
    void setLocalePreference(nextPref, syncServer ? { syncServer } : undefined);
  };

  const selectControl = (
    <Select
      variant={variant}
      size={size}
      appearance={appearance}
      align={align}
      disabled={disabled}
      label={t('settings:language.title', 'Language')}
      description={description}
      leading={leadingIcon}
      value={preference}
      valueLabel={valueLabel}
      valueTitle={valueTitle}
      groups={groups}
      onValueChange={handleChange}
      triggerAttributes={{ 'data-testid': testId }}
    />
  );

  if (variant === 'preference' || variant === 'field') {
    return selectControl;
  }

  return <span className={styles.wrapper}>{selectControl}</span>;
}
