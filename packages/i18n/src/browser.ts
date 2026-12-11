import i18next, {
  type i18n as I18nInstance,
  type InitOptions,
  type Resource,
} from 'i18next';
import ICU from 'i18next-icu';
import {
  CLIENT_LOCALE_LOADERS,
  EN_CLIENT_RESOURCES,
  type EnClientResources,
} from './generated/locales/browser.js';
import {
  CLIENT_I18N_NAMESPACES,
  DEFAULT_LOCALE,
  FALLBACK_LNG_MAP,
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
  CLIENT_I18N_NAMESPACES,
  DEFAULT_LOCALE,
  FALLBACK_LNG_MAP,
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
};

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

export type DeepStringify<T> = {
  readonly [K in keyof T]: T[K] extends string ? string : DeepStringify<T[K]>;
};

export type { EnClientResources };
export type ClientLocaleResources = DeepStringify<EnClientResources>;
export type DesktopLabels = DeepStringify<EnClientResources['desktop']>;

export { CLIENT_LOCALE_LOADERS, EN_CLIENT_RESOURCES };

const loadedClientResources = new Map<SupportedLocale, ClientLocaleResources>([
  [DEFAULT_LOCALE, EN_CLIENT_RESOURCES],
]);
const inFlightLocaleLoads = new Map<SupportedLocale, Promise<ClientLocaleResources>>();

let sharedBrowserTranslateInstance: I18nInstance | null = null;

function registerBundlesOnInstance(
  instance: I18nInstance,
  locale: SupportedLocale,
  resources: ClientLocaleResources,
): void {
  for (const ns of CLIENT_I18N_NAMESPACES) {
    const bundle = resources[ns];
    if (bundle) {
      instance.addResourceBundle(locale, ns, bundle, true, true);
    }
  }
}

function getSharedBrowserTranslateInstance(): I18nInstance {
  if (sharedBrowserTranslateInstance) return sharedBrowserTranslateInstance;
  const instance = createBrowserBubaiI18n({
    locale: DEFAULT_LOCALE,
    defaultNS: 'common',
  });
  sharedBrowserTranslateInstance = instance;
  return instance;
}

export function isClientLocaleLoaded(
  locale: SupportedLocale | string | null | undefined,
): boolean {
  const resolved = resolveLocale(locale, DEFAULT_LOCALE);
  return loadedClientResources.has(resolved);
}

export function getLoadedClientLocaleResources(
  locale: SupportedLocale | string | null | undefined,
): ClientLocaleResources | undefined {
  const resolved = resolveLocale(locale, DEFAULT_LOCALE);
  return loadedClientResources.get(resolved);
}

function getLoadedResourcesWithFallback(locale: SupportedLocale): ClientLocaleResources {
  const direct = loadedClientResources.get(locale);
  if (direct) return direct;
  for (const fallback of LOCALE_META[locale].fallback) {
    const fb = loadedClientResources.get(fallback);
    if (fb) return fb;
  }
  return EN_CLIENT_RESOURCES;
}

export function getLocaleResources(
  locale: SupportedLocale | string | null | undefined,
): ClientLocaleResources {
  const resolved = resolveLocale(locale, DEFAULT_LOCALE);
  return getLoadedResourcesWithFallback(resolved);
}

export function getDesktopLabels(
  locale: SupportedLocale | string | null | undefined,
): DesktopLabels {
  const resolved = resolveLocale(locale, DEFAULT_LOCALE);
  return getLoadedResourcesWithFallback(resolved).desktop;
}

export async function loadClientLocaleResources(
  locale: SupportedLocale | string | null | undefined,
): Promise<ClientLocaleResources> {
  const resolved = resolveLocale(locale, DEFAULT_LOCALE);
  const cached = loadedClientResources.get(resolved);
  if (cached) return cached;

  const existing = inFlightLocaleLoads.get(resolved);
  if (existing) return existing;

  const loaderPromise = Promise.resolve(CLIENT_LOCALE_LOADERS[resolved]())
    .then((resources) => {
      loadedClientResources.set(resolved, resources);
      if (sharedBrowserTranslateInstance) {
        registerBundlesOnInstance(sharedBrowserTranslateInstance, resolved, resources);
      }
      return resources;
    })
    .finally(() => {
      inFlightLocaleLoads.delete(resolved);
    });

  inFlightLocaleLoads.set(resolved, loaderPromise);
  return loaderPromise;
}

export const loadLocaleResources = loadClientLocaleResources;

export async function preloadClientLocale(
  locale: SupportedLocale | string | null | undefined,
): Promise<ClientLocaleResources> {
  const resolved = resolveLocale(locale, DEFAULT_LOCALE);
  const chain = Array.from(
    new Set<SupportedLocale>([resolved, ...LOCALE_META[resolved].fallback]),
  );
  const results = await Promise.all(chain.map((code) => loadClientLocaleResources(code)));
  return results[0] ?? EN_CLIENT_RESOURCES;
}

export interface CreateBrowserBubaiI18nOptions {
  readonly locale?: string | null;
  readonly defaultNS?: ClientI18nNamespace | I18nNamespace;
  readonly ns?: readonly (ClientI18nNamespace | I18nNamespace)[];
  readonly resources?: Resource;
  readonly lazy?: boolean;
  readonly debug?: boolean;
}

function buildBrowserInitialResources(): Resource {
  const resources: Resource = {};
  for (const [code, bundle] of loadedClientResources.entries()) {
    resources[code] = bundle as unknown as Resource[string];
  }
  return resources;
}

export function createBrowserBubaiI18n(
  options: CreateBrowserBubaiI18nOptions = {},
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
    ns: [...(options.ns ?? CLIENT_I18N_NAMESPACES)],
    defaultNS: options.defaultNS ?? 'common',
    resources: options.resources ?? buildBrowserInitialResources(),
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

export const createBubaiI18n = createBrowserBubaiI18n;

export async function ensureBrowserLocaleLoaded(
  instance: I18nInstance,
  locale: SupportedLocale | string | null | undefined,
): Promise<ClientLocaleResources> {
  const resolved = resolveLocale(locale, DEFAULT_LOCALE);
  const chain = Array.from(
    new Set<SupportedLocale>([resolved, ...LOCALE_META[resolved].fallback]),
  );

  const loadedEntries = await Promise.all(
    chain.map(async (code) => [code, await loadClientLocaleResources(code)] as const),
  );

  for (const [code, resources] of loadedEntries) {
    registerBundlesOnInstance(instance, code, resources);
  }

  return loadedClientResources.get(resolved) ?? EN_CLIENT_RESOURCES;
}

/**
 * Browser-safe drop-in for shared client packages (e.g. `@bubai/chat-client`)
 * that translate client namespaces like `agents:*` without pulling the full
 * 10-locale / `server` namespace table into the browser entry bundle.
 */
export function translateServer(
  locale: string | null | undefined,
  key: string,
  params?: Record<string, unknown>,
): string {
  const resolved = resolveLocale(locale, DEFAULT_LOCALE);
  const instance = getSharedBrowserTranslateInstance();
  return String(
    instance.t(key, {
      lng: resolved,
      ...(params ?? {}),
    }),
  );
}
