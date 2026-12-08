export { I18nProvider } from './I18nProvider';
export { LanguageSelect, type LanguageSelectProps } from './LanguageSelect';
export {
  LOCALE_STORAGE_KEY,
  getActiveLocale,
  getLocalePreference,
  getSystemLocale,
  hydrateUserLocale,
  i18n,
  registerServerLocaleSync,
  setLocalePreference,
  subscribeLocale,
  translate,
  useLocale,
  type LocaleSnapshot,
  type ServerLocaleSyncFn,
} from './service';
