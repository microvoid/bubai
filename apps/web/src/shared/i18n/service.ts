import { useSyncExternalStore } from 'react';
import { initReactI18next } from 'react-i18next';
import {
  DEFAULT_LOCALE,
  LOCALE_META,
  createBrowserBubaiI18n,
  ensureBrowserLocaleLoaded,
  getDesktopLabels,
  isClientLocaleLoaded,
  isSupportedLocale,
  normalizeLocale,
  preloadClientLocale,
  resolveLocale,
  type DesktopLabels,
  type LocalePreference,
  type SupportedLocale,
} from '@bubai/i18n/browser';
import { setDesktopLocale } from '../desktop-bridge';

export const LOCALE_STORAGE_KEY = 'bubai-locale.v1';

export type ServerLocaleSyncFn = (locale: SupportedLocale | null) => Promise<void>;

export interface LocaleSnapshot {
  readonly locale: SupportedLocale;
  readonly preference: LocalePreference;
  readonly systemLocale: SupportedLocale;
}

const listeners = new Set<() => void>();

let registeredServerSync: ServerLocaleSyncFn | null = null;
let serverHydratedLocale: SupportedLocale | null = null;
let switchSequence = 0;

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

export const i18n = createBrowserBubaiI18n({
  locale: isClientLocaleLoaded(initialResolved) ? initialResolved : DEFAULT_LOCALE,
  defaultNS: 'common',
});

i18n.use(initReactI18next);
initReactI18next.init(i18n);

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

async function ensureLocaleLoaded(locale: SupportedLocale): Promise<DesktopLabels> {
  const resources = await ensureBrowserLocaleLoaded(i18n, locale);
  return resources.desktop;
}

if (initialResolved !== DEFAULT_LOCALE) {
  const bootSeq = switchSequence;
  void ensureLocaleLoaded(initialResolved)
    .then(async (desktopLabels) => {
      if (bootSeq !== switchSequence) return;
      if (i18n.language !== initialResolved) {
        await i18n.changeLanguage(initialResolved);
      }
      if (bootSeq !== switchSequence) return;
      currentSnapshot = {
        locale: initialResolved,
        preference: currentSnapshot.preference,
        systemLocale: currentSnapshot.systemLocale,
      };
      applyDocumentAndDesktopLocale(initialResolved, desktopLabels);
      emitChange();
    })
    .catch(() => {
      // Keep English fallback active if async locale chunk fails to load.
    });
}

export function preloadLocale(pref: LocalePreference): void {
  const target = pref === 'system' ? getSystemLocale() : resolveLocale(pref, DEFAULT_LOCALE);
  if (isClientLocaleLoaded(target)) return;
  void preloadClientLocale(target).catch(() => {
    // Ignore speculative preload failures.
  });
}

async function switchI18nLocale(
  nextLocale: SupportedLocale,
  nextPreference: LocalePreference,
): Promise<SupportedLocale> {
  const seq = ++switchSequence;
  const systemLocale = getSystemLocale();
  const loadedDesktopLabels = await ensureLocaleLoaded(nextLocale);
  if (seq !== switchSequence) {
    return currentSnapshot.locale;
  }

  if (i18n.language !== nextLocale) {
    await i18n.changeLanguage(nextLocale);
  }
  if (seq !== switchSequence) {
    return currentSnapshot.locale;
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
    nextPref === currentSnapshot.preference &&
    isClientLocaleLoaded(nextLocale) &&
    i18n.language === nextLocale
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
