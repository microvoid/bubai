export const SUPPORTED_LOCALES = [
  'en',
  'zh-CN',
  'zh-TW',
  'ja',
  'ko',
  'es',
  'fr',
  'de',
  'pt-BR',
  'ru',
] as const;

export type SupportedLocale = (typeof SUPPORTED_LOCALES)[number];

export type LocalePreference = SupportedLocale | 'system';

export const DEFAULT_LOCALE: SupportedLocale = 'en';

export const CLIENT_I18N_NAMESPACES = [
  'common',
  'auth',
  'chat',
  'agents',
  'settings',
  'desktop',
] as const;

export type ClientI18nNamespace = (typeof CLIENT_I18N_NAMESPACES)[number];

export const I18N_NAMESPACES = [
  ...CLIENT_I18N_NAMESPACES,
  'server',
] as const;

export type I18nNamespace = (typeof I18N_NAMESPACES)[number];

export const FALLBACK_LNG_MAP: Readonly<Record<string, readonly SupportedLocale[]>> = {
  'zh-TW': ['zh-CN', 'en'],
  default: ['en'],
};

export type TextDirection = 'ltr' | 'rtl';

export interface LocaleMeta {
  readonly code: SupportedLocale;
  readonly autonym: string;
  readonly englishName: string;
  readonly dir: TextDirection;
  readonly fallback: readonly SupportedLocale[];
}

export const LOCALE_META: Readonly<Record<SupportedLocale, LocaleMeta>> = {
  en: {
    code: 'en',
    autonym: 'English',
    englishName: 'English',
    dir: 'ltr',
    fallback: ['en'],
  },
  'zh-CN': {
    code: 'zh-CN',
    autonym: '简体中文',
    englishName: 'Chinese (Simplified)',
    dir: 'ltr',
    fallback: ['en'],
  },
  'zh-TW': {
    code: 'zh-TW',
    autonym: '繁體中文',
    englishName: 'Chinese (Traditional)',
    dir: 'ltr',
    fallback: ['zh-CN', 'en'],
  },
  ja: {
    code: 'ja',
    autonym: '日本語',
    englishName: 'Japanese',
    dir: 'ltr',
    fallback: ['en'],
  },
  ko: {
    code: 'ko',
    autonym: '한국어',
    englishName: 'Korean',
    dir: 'ltr',
    fallback: ['en'],
  },
  es: {
    code: 'es',
    autonym: 'Español',
    englishName: 'Spanish',
    dir: 'ltr',
    fallback: ['en'],
  },
  fr: {
    code: 'fr',
    autonym: 'Français',
    englishName: 'French',
    dir: 'ltr',
    fallback: ['en'],
  },
  de: {
    code: 'de',
    autonym: 'Deutsch',
    englishName: 'German',
    dir: 'ltr',
    fallback: ['en'],
  },
  'pt-BR': {
    code: 'pt-BR',
    autonym: 'Português (Brasil)',
    englishName: 'Portuguese (Brazil)',
    dir: 'ltr',
    fallback: ['en'],
  },
  ru: {
    code: 'ru',
    autonym: 'Русский',
    englishName: 'Russian',
    dir: 'ltr',
    fallback: ['en'],
  },
};

const SUPPORTED_LOCALE_SET = new Set<string>(SUPPORTED_LOCALES);
const LOWERCASE_LOCALE_MAP = new Map<string, SupportedLocale>(
  SUPPORTED_LOCALES.map((locale) => [locale.toLowerCase(), locale]),
);

const SIMPLE_LANGUAGE_MAP: Readonly<Record<string, SupportedLocale>> = {
  en: 'en',
  ja: 'ja',
  ko: 'ko',
  es: 'es',
  fr: 'fr',
  de: 'de',
  pt: 'pt-BR',
  ru: 'ru',
};

export function isSupportedLocale(value: unknown): value is SupportedLocale {
  return typeof value === 'string' && SUPPORTED_LOCALE_SET.has(value);
}

export function normalizeLocale(
  input: string | null | undefined,
): SupportedLocale | null {
  if (typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (!trimmed || trimmed === '*' || trimmed.toLowerCase() === 'system') {
    return null;
  }

  const normalized = trimmed.replace(/_/g, '-').toLowerCase();
  const exact = LOWERCASE_LOCALE_MAP.get(normalized);
  if (exact) return exact;

  const subtags = normalized.split('-').filter(Boolean);
  if (subtags.length === 0) return null;

  const primary = subtags[0];

  if (primary === 'zh') {
    if (
      subtags.includes('hant') ||
      subtags.includes('tw') ||
      subtags.includes('hk') ||
      subtags.includes('mo')
    ) {
      return 'zh-TW';
    }
    if (
      subtags.includes('hans') ||
      subtags.includes('cn') ||
      subtags.includes('sg') ||
      subtags.includes('my')
    ) {
      return 'zh-CN';
    }
    return 'zh-CN';
  }

  return SIMPLE_LANGUAGE_MAP[primary] ?? null;
}

export function parseAcceptLanguage(
  header: string | null | undefined,
): SupportedLocale[] {
  if (typeof header !== 'string' || !header.trim()) return [];

  const weighted: Array<{ locale: SupportedLocale; q: number; index: number }> =
    [];

  const parts = header.split(',');
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index]?.trim();
    if (!part) continue;

    const [rawTag, ...params] = part.split(';').map((s) => s.trim());
    if (!rawTag) continue;

    let q = 1;
    let invalidQ = false;
    for (const param of params) {
      const match = /^q\s*=\s*([0-9.]+)$/i.exec(param);
      if (match) {
        const parsed = Number.parseFloat(match[1]);
        if (Number.isNaN(parsed) || parsed <= 0 || parsed > 1) {
          invalidQ = true;
        } else {
          q = parsed;
        }
        break;
      }
    }
    if (invalidQ) continue;

    const normalized = normalizeLocale(rawTag);
    if (!normalized) continue;

    weighted.push({ locale: normalized, q, index });
  }

  weighted.sort((a, b) => {
    if (b.q !== a.q) return b.q - a.q;
    return a.index - b.index;
  });

  const seen = new Set<SupportedLocale>();
  const result: SupportedLocale[] = [];
  for (const entry of weighted) {
    if (!seen.has(entry.locale)) {
      seen.add(entry.locale);
      result.push(entry.locale);
    }
  }
  return result;
}

export interface ResolveLocaleInput {
  readonly preference?: LocalePreference | string | null;
  readonly systemLocale?: string | null;
  readonly acceptLanguage?: string | null;
  readonly fallback?: SupportedLocale;
}

function resolveSingleCandidate(
  candidate: string | null | undefined,
): SupportedLocale | null {
  if (typeof candidate !== 'string') return null;
  const trimmed = candidate.trim();
  if (!trimmed || trimmed.toLowerCase() === 'system') return null;

  if (trimmed.includes(',') || trimmed.includes(';')) {
    const parsed = parseAcceptLanguage(trimmed);
    return parsed[0] ?? null;
  }

  return normalizeLocale(trimmed);
}

export function resolveLocale(
  input:
    | string
    | readonly (string | null | undefined)[]
    | ResolveLocaleInput
    | null
    | undefined,
  fallback: SupportedLocale = DEFAULT_LOCALE,
): SupportedLocale {
  if (input == null) return fallback;

  if (typeof input === 'string') {
    return resolveSingleCandidate(input) ?? fallback;
  }

  if (Array.isArray(input)) {
    for (const candidate of input) {
      const matched = resolveSingleCandidate(candidate);
      if (matched) return matched;
    }
    return fallback;
  }

  const obj = input as ResolveLocaleInput;
  const effectiveFallback = obj.fallback ?? fallback;
  const candidates = [obj.preference, obj.systemLocale, obj.acceptLanguage];
  for (const candidate of candidates) {
    const matched = resolveSingleCandidate(candidate);
    if (matched) return matched;
  }
  return effectiveFallback;
}
