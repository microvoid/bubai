import { useSyncExternalStore } from 'react';
import { initReactI18next } from 'react-i18next';
import {
  DEFAULT_LOCALE,
  I18N_NAMESPACES,
  LOCALE_META,
  createBubaiI18n,
  getDesktopLabels,
  isSupportedLocale,
  loadLocaleResources,
  normalizeLocale,
  resolveLocale,
  type DesktopLabels,
  type LocalePreference,
  type SupportedLocale,
} from '@bubai/i18n';
import { setDesktopLocale } from '../desktop-bridge';

export const LOCALE_STORAGE_KEY = 'bubai-locale.v1';

export type ServerLocaleSyncFn = (locale: SupportedLocale | null) => Promise<void>;

export interface LocaleSnapshot {
  readonly locale: SupportedLocale;
  readonly preference: LocalePreference;
  readonly systemLocale: SupportedLocale;
}

const listeners = new Set<() => void>();
const loadedLocales = new Set<SupportedLocale>();

let registeredServerSync: ServerLocaleSyncFn | null = null;
let serverHydratedLocale: SupportedLocale | null = null;

function readStoredPreference(): LocalePreference | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(LOCALE_STORAGE_KEY);
    if (!raw) return null;
    if (raw === 'system') return 'system';
    return isSupportedLocale(raw) ? raw : normalizeLocale(raw);
  } catch {
    return null;
  }
}

function writeStoredPreference(pref: LocalePreference): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(LOCALE_STORAGE_KEY, pref);
  } catch {
    // ignore storage errors in restricted contexts
  }
}

export function getSystemLocale(): SupportedLocale {
  if (typeof navigator === 'undefined') return DEFAULT_LOCALE;
  const languages = Array.isArray(navigator.languages) && navigator.languages.length > 0
    ? navigator.languages
    : navigator.language
      ? [navigator.language]
      : [];
  return resolveLocale(languages, DEFAULT_LOCALE);
}

function computeActiveLocale(
  stored: LocalePreference | null,
  serverLocale: SupportedLocale | null,
  systemLocale: SupportedLocale,
): SupportedLocale {
  if (stored && stored !== 'system') {
    return stored;
  }
  if (stored === null && serverLocale) {
    return serverLocale;
  }
  return systemLocale;
}

function computePreference(
  stored: LocalePreference | null,
  serverLocale: SupportedLocale | null,
): LocalePreference {
  if (stored) return stored;
  if (serverLocale) return serverLocale;
  return 'system';
}

const initialStored = readStoredPreference();
const initialSystem = getSystemLocale();
const initialResolved = computeActiveLocale(initialStored, null, initialSystem);
const initialPreference = computePreference(initialStored, null);

let currentSnapshot: LocaleSnapshot = {
  locale: initialResolved,
  preference: initialPreference,
  systemLocale: initialSystem,
};

export const i18n = createBubaiI18n({
  locale: initialResolved,
  defaultNS: 'common',
  lazy: true,
});

i18n.use(initReactI18next);
initReactI18next.init(i18n);

loadedLocales.add(DEFAULT_LOCALE);
loadedLocales.add(initialResolved);
for (const fb of LOCALE_META[initialResolved].fallback) {
  loadedLocales.add(fb);
}

function applyDocumentAndDesktopLocale(
  locale: SupportedLocale,
  desktopLabels?: DesktopLabels,
): void {
  if (typeof document !== 'undefined') {
    document.documentElement.lang = locale;
    document.documentElement.dir = LOCALE_META[locale].dir;
  }
  const labels = desktopLabels ?? getDesktopLabels(locale);
  void setDesktopLocale(locale, labels);
}

applyDocumentAndDesktopLocale(initialResolved);

function emitChange(): void {
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      // ignore subscriber errors
    }
  }
}

async function ensureLocaleLoaded(locale: SupportedLocale): Promise<DesktopLabels | undefined> {
  const toLoad = [locale, ...LOCALE_META[locale].fallback];
  let primaryDesktopLabels: DesktopLabels | undefined;

  for (const code of toLoad) {
    if (loadedLocales.has(code)) continue;
    const resources = await loadLocaleResources(code);
    for (const ns of I18N_NAMESPACES) {
      const bundle = resources[ns];
      if (bundle) {
        i18n.addResourceBundle(code, ns, bundle, true, true);
      }
    }
    loadedLocales.add(code);
    if (code === locale) {
      primaryDesktopLabels = resources.desktop;
    }
  }

  return primaryDesktopLabels;
}

async function switchI18nLocale(
  nextLocale: SupportedLocale,
  nextPreference: LocalePreference,
): Promise<SupportedLocale> {
  const systemLocale = getSystemLocale();
  const loadedDesktopLabels = await ensureLocaleLoaded(nextLocale);

  if (i18n.language !== nextLocale) {
    await i18n.changeLanguage(nextLocale);
  }

  currentSnapshot = {
    locale: nextLocale,
    preference: nextPreference,
    systemLocale,
  };

  applyDocumentAndDesktopLocale(nextLocale, loadedDesktopLabels);
  emitChange();
  return nextLocale;
}

export function getActiveLocale(): SupportedLocale {
  return currentSnapshot.locale;
}

export function getLocalePreference(): LocalePreference {
  return currentSnapshot.preference;
}

export function registerServerLocaleSync(fn: ServerLocaleSyncFn | null): () => void {
  registeredServerSync = fn;
  return () => {
    if (registeredServerSync === fn) {
      registeredServerSync = null;
    }
  };
}

export async function setLocalePreference(
  pref: LocalePreference,
  options?: { syncServer?: ServerLocaleSyncFn },
): Promise<SupportedLocale> {
  const normalizedPref: LocalePreference =
    pref === 'system' ? 'system' : resolveLocale(pref, DEFAULT_LOCALE);

  writeStoredPreference(normalizedPref);
  const systemLocale = getSystemLocale();
  const nextLocale = normalizedPref === 'system' ? systemLocale : normalizedPref;
  const resolved = await switchI18nLocale(nextLocale, normalizedPref);

  const syncFn = options?.syncServer ?? registeredServerSync;
  if (syncFn) {
    try {
      await syncFn(normalizedPref === 'system' ? null : normalizedPref);
    } catch {
      // ignore server sync error; local preference already applied
    }
  }

  return resolved;
}

export async function hydrateUserLocale(
  serverLocale: string | null | undefined,
): Promise<SupportedLocale> {
  const normalizedServer = normalizeLocale(serverLocale);
  serverHydratedLocale = normalizedServer;

  const stored = readStoredPreference();
  // Explicit localStorage preference takes precedence over server locale
  if (stored !== null) {
    return currentSnapshot.locale;
  }

  const systemLocale = getSystemLocale();
  const nextLocale = computeActiveLocale(null, serverHydratedLocale, systemLocale);
  const nextPref = computePreference(null, serverHydratedLocale);

  if (
    nextLocale === currentSnapshot.locale &&
    nextPref === currentSnapshot.preference
  ) {
    return currentSnapshot.locale;
  }

  return switchI18nLocale(nextLocale, nextPref);
}

export function subscribeLocale(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): LocaleSnapshot {
  return currentSnapshot;
}

export function useLocale() {
  const snapshot = useSyncExternalStore(subscribeLocale, getSnapshot, getSnapshot);
  return {
    ...snapshot,
    setPreference: setLocalePreference,
  };
}

/**
 * Imperative translation helper for non-React modules (formatters, clients, narrative builders).
 */
export function translate(
  key: string,
  defaultValue: string,
  options?: Record<string, unknown>,
): string {
  return String(i18n.t(key, { defaultValue, ...options }));
}
