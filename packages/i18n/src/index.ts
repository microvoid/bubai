export {
  CLIENT_I18N_NAMESPACES,
  DEFAULT_LOCALE,
  I18N_NAMESPACES,
  LOCALE_META,
  SUPPORTED_LOCALES,
  isSupportedLocale,
  normalizeLocale,
  parseAcceptLanguage,
  resolveLocale,
  type ClientI18nNamespace,
  type I18nNamespace,
  type LocaleMeta,
  type LocalePreference,
  type ResolveLocaleInput,
  type SupportedLocale,
  type TextDirection,
} from './locales.js';

export {
  ALL_LOCALE_RESOURCES,
  LOCALE_LOADERS,
  getDesktopLabels,
  getLocaleResources,
  loadLocaleResources,
  type DeepStringify,
  type DesktopLabels,
  type EnResources,
  type LocaleResources,
} from './resources.js';

export {
  FALLBACK_LNG_MAP,
  createBubaiI18n,
  translateServer,
  type CreateBubaiI18nOptions,
} from './runtime.js';

export {
  formatDateTime,
  formatNumber,
  formatRelativeTime,
  formatTime,
  type FormatRelativeTimeOptions,
} from './formatters.js';

export {
  BubaiPluralRulesPolyfill,
  ensureIntlPluralRulesPolyfill,
} from './plural-rules-polyfill.js';
