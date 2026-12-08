import {
  createBubaiI18n,
  DEFAULT_LOCALE,
  ensureIntlPluralRulesPolyfill,
  getLocaleResources,
  I18N_NAMESPACES,
  isSupportedLocale,
  LOCALE_META,
  resolveLocale,
  SUPPORTED_LOCALES,
  type LocalePreference,
  type SupportedLocale,
} from '@bubai/i18n';
import * as Localization from 'expo-localization';
import * as SecureStore from 'expo-secure-store';
import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from 'react';
import { I18nextProvider } from 'react-i18next';

// Hermes does not ship Intl.PluralRules natively; install a lightweight CLDR
// polyfill before initializing i18next-icu so ICU plural templates never fall
// back to raw `{count, plural, ...}` strings on iOS/Android.
if (
  typeof Intl !== 'undefined' &&
  typeof (Intl as { PluralRules?: unknown }).PluralRules !== 'function'
) {
  ensureIntlPluralRulesPolyfill();
}

export const LOCALE_STORAGE_KEY = 'bubai.locale.v1';

export {
  DEFAULT_LOCALE,
  LOCALE_META,
  SUPPORTED_LOCALES,
  type LocalePreference,
  type SupportedLocale,
};

export function detectSystemLocale(): SupportedLocale {
  try {
    const locales = Localization.getLocales();
    const candidates: Array<string | null | undefined> = [];
    for (const item of locales) {
      if (item.languageTag) candidates.push(item.languageTag);
      if (item.languageCode) candidates.push(item.languageCode);
    }
    return resolveLocale(candidates, DEFAULT_LOCALE);
  } catch {
    return DEFAULT_LOCALE;
  }
}

function readStoredPreference(): LocalePreference | null {
  try {
    const raw = SecureStore.getItem(LOCALE_STORAGE_KEY);
    if (!raw) return null;
    if (raw === 'system') return 'system';
    if (isSupportedLocale(raw)) return raw;
    return null;
  } catch {
    return null;
  }
}

async function writeStoredPreference(pref: LocalePreference): Promise<void> {
  try {
    await SecureStore.setItemAsync(LOCALE_STORAGE_KEY, pref);
  } catch {
    try {
      SecureStore.setItem(LOCALE_STORAGE_KEY, pref);
    } catch {
      // Ignore secure store errors in restricted environments.
    }
  }
}

let currentSystemLocale: SupportedLocale = detectSystemLocale();
let currentPreference: LocalePreference = readStoredPreference() ?? 'system';
let currentActiveLocale: SupportedLocale = resolveLocale(
  {
    preference: currentPreference,
    systemLocale: currentSystemLocale,
    fallback: DEFAULT_LOCALE,
  },
  DEFAULT_LOCALE,
);

const loadedLocales = new Set<SupportedLocale>();

export const mobileI18n = createBubaiI18n({
  locale: currentActiveLocale,
  defaultNS: 'common',
  lazy: true,
});

function ensureLocaleResources(locale: SupportedLocale): void {
  const chain: SupportedLocale[] = [
    locale,
    ...LOCALE_META[locale].fallback,
    DEFAULT_LOCALE,
  ];
  for (const code of chain) {
    if (loadedLocales.has(code)) continue;
    const resources = getLocaleResources(code);
    for (const ns of I18N_NAMESPACES) {
      const bundle = resources[ns];
      if (bundle) {
        mobileI18n.addResourceBundle(code, ns, bundle, true, true);
      }
    }
    loadedLocales.add(code);
  }
}

ensureLocaleResources(currentActiveLocale);

type LocaleState = {
  locale: SupportedLocale;
  preference: LocalePreference;
  systemLocale: SupportedLocale;
};

const listeners = new Set<(state: LocaleState) => void>();

function notifyListeners(): void {
  const snapshot: LocaleState = {
    locale: currentActiveLocale,
    preference: currentPreference,
    systemLocale: currentSystemLocale,
  };
  for (const listener of listeners) {
    listener(snapshot);
  }
}

export function getActiveLocale(): SupportedLocale {
  return currentActiveLocale;
}

export function getLocalePreference(): LocalePreference {
  return currentPreference;
}

export function getSystemLocale(): SupportedLocale {
  return currentSystemLocale;
}

export function subscribeLocale(listener: (state: LocaleState) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

async function applyPreference(
  pref: LocalePreference,
  persist: boolean,
): Promise<SupportedLocale> {
  currentSystemLocale = detectSystemLocale();
  currentPreference = pref;
  const nextActive = resolveLocale(
    {
      preference: pref,
      systemLocale: currentSystemLocale,
      fallback: DEFAULT_LOCALE,
    },
    DEFAULT_LOCALE,
  );
  ensureLocaleResources(nextActive);
  currentActiveLocale = nextActive;
  if (mobileI18n.language !== nextActive) {
    await mobileI18n.changeLanguage(nextActive);
  }
  notifyListeners();
  if (persist) {
    await writeStoredPreference(pref);
  }
  return nextActive;
}

export async function setLocalePreference(
  pref: LocalePreference,
): Promise<SupportedLocale> {
  return applyPreference(pref, true);
}

export async function hydrateUserLocale(
  serverLocale: string | null | undefined,
): Promise<SupportedLocale> {
  const stored = readStoredPreference();
  if (stored !== null) {
    return currentActiveLocale;
  }
  if (serverLocale && isSupportedLocale(serverLocale)) {
    return applyPreference(serverLocale, true);
  }
  return currentActiveLocale;
}

export interface LocaleContextValue extends LocaleState {
  setLocalePreference: (pref: LocalePreference) => Promise<SupportedLocale>;
}

const LocaleContext = createContext<LocaleContextValue>({
  locale: currentActiveLocale,
  preference: currentPreference,
  systemLocale: currentSystemLocale,
  setLocalePreference,
});

export function I18nProvider({ children }: { children: React.ReactNode }) {
  const [state, setState] = useState<LocaleState>(() => ({
    locale: currentActiveLocale,
    preference: currentPreference,
    systemLocale: currentSystemLocale,
  }));

  useEffect(() => {
    const unsubscribe = subscribeLocale(setState);
    // Sync in case preference changed before mount.
    setState({
      locale: currentActiveLocale,
      preference: currentPreference,
      systemLocale: currentSystemLocale,
    });
    return unsubscribe;
  }, []);

  const handleSetPreference = useCallback(
    (pref: LocalePreference) => setLocalePreference(pref),
    [],
  );

  const value = useMemo<LocaleContextValue>(
    () => ({
      locale: state.locale,
      preference: state.preference,
      systemLocale: state.systemLocale,
      setLocalePreference: handleSetPreference,
    }),
    [handleSetPreference, state.locale, state.preference, state.systemLocale],
  );

  return React.createElement(
    I18nextProvider,
    { i18n: mobileI18n },
    React.createElement(LocaleContext.Provider, { value }, children),
  );
}

export function useLocale(): LocaleContextValue {
  return useContext(LocaleContext);
}
