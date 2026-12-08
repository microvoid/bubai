import i18next, {
  type i18n as I18nInstance,
  type InitOptions,
  type Resource,
} from 'i18next';
import ICU from 'i18next-icu';
import {
  DEFAULT_LOCALE,
  I18N_NAMESPACES,
  LOCALE_META,
  resolveLocale,
  SUPPORTED_LOCALES,
  type I18nNamespace,
  type SupportedLocale,
} from './locales.js';
import { ALL_LOCALE_RESOURCES } from './resources.js';

export const FALLBACK_LNG_MAP: Readonly<Record<string, readonly SupportedLocale[]>> = {
  'zh-TW': ['zh-CN', 'en'],
  default: ['en'],
};

export interface CreateBubaiI18nOptions {
  readonly locale?: string | null;
  readonly defaultNS?: I18nNamespace;
  readonly ns?: readonly I18nNamespace[];
  readonly resources?: Resource;
  /**
   * When true and no custom `resources` are passed, only loads the initial locale
   * and its fallback chain so other locales can be loaded lazily via `loadLocaleResources`.
   */
  readonly lazy?: boolean;
  readonly debug?: boolean;
}

function buildInitialResources(
  locale: SupportedLocale,
  lazy: boolean,
): Resource {
  if (!lazy) {
    return ALL_LOCALE_RESOURCES as unknown as Resource;
  }

  const localesToLoad = new Set<SupportedLocale>([
    locale,
    ...LOCALE_META[locale].fallback,
    DEFAULT_LOCALE,
  ]);
  const subset: Resource = {};
  for (const code of localesToLoad) {
    subset[code] = ALL_LOCALE_RESOURCES[code] as unknown as Resource[string];
  }
  return subset;
}

export function createBubaiI18n(
  options: CreateBubaiI18nOptions = {},
): I18nInstance {
  const resolvedLocale = resolveLocale(options.locale, DEFAULT_LOCALE);
  const instance = i18next.createInstance();
  instance.use(new ICU());

  const initOptions: InitOptions = {
    lng: resolvedLocale,
    fallbackLng: {
      'zh-TW': ['zh-CN', 'en'],
      default: ['en'],
    },
    supportedLngs: [...SUPPORTED_LOCALES],
    ns: [...(options.ns ?? I18N_NAMESPACES)],
    defaultNS: options.defaultNS ?? 'common',
    resources:
      options.resources ??
      buildInitialResources(resolvedLocale, Boolean(options.lazy)),
    interpolation: {
      escapeValue: false,
    },
    returnNull: false,
    initAsync: false,
    debug: options.debug ?? false,
  };

  void instance.init(initOptions);
  return instance;
}

const serverInstanceCache = new Map<SupportedLocale, I18nInstance>();

function getServerI18nInstance(locale: SupportedLocale): I18nInstance {
  const cached = serverInstanceCache.get(locale);
  if (cached) return cached;

  const instance = createBubaiI18n({
    locale,
    defaultNS: 'server',
    lazy: true,
  });
  serverInstanceCache.set(locale, instance);
  return instance;
}

export function translateServer(
  locale: string | null | undefined,
  key: string,
  params?: Record<string, unknown>,
): string {
  const resolved = resolveLocale(locale, DEFAULT_LOCALE);
  const instance = getServerI18nInstance(resolved);
  return String(params ? instance.t(key, params) : instance.t(key));
}
