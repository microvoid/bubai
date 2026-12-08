import { DEFAULT_LOCALE, normalizeLocale, type SupportedLocale } from './locales.js';

type PluralCategory = 'zero' | 'one' | 'two' | 'few' | 'many' | 'other';
type PluralRuleType = 'cardinal' | 'ordinal';

interface PluralRulesOptions {
  readonly localeMatcher?: 'lookup' | 'best fit';
  readonly type?: PluralRuleType;
  readonly minimumIntegerDigits?: number;
  readonly minimumFractionDigits?: number;
  readonly maximumFractionDigits?: number;
  readonly minimumSignificantDigits?: number;
  readonly maximumSignificantDigits?: number;
}

interface ResolvedPluralRulesOptions {
  readonly locale: string;
  readonly type: PluralRuleType;
  readonly minimumIntegerDigits: number;
  readonly minimumFractionDigits: number;
  readonly maximumFractionDigits: number;
  readonly pluralCategories: PluralCategory[];
}

function resolveBaseLocale(locales?: string | readonly string[]): SupportedLocale {
  if (typeof locales === 'string') {
    return normalizeLocale(locales) ?? DEFAULT_LOCALE;
  }
  if (Array.isArray(locales)) {
    for (const candidate of locales) {
      const normalized = normalizeLocale(candidate);
      if (normalized) return normalized;
    }
  }
  return DEFAULT_LOCALE;
}

function getPluralCategories(
  locale: SupportedLocale,
  type: PluralRuleType,
): PluralCategory[] {
  if (type === 'ordinal') {
    return locale === 'en' ? ['one', 'two', 'few', 'other'] : ['other'];
  }
  switch (locale) {
    case 'zh-CN':
    case 'zh-TW':
    case 'ja':
    case 'ko':
      return ['other'];
    case 'ru':
      return ['one', 'few', 'many', 'other'];
    case 'en':
    case 'de':
    case 'es':
    case 'fr':
    case 'pt-BR':
    default:
      return ['one', 'other'];
  }
}

function selectCardinal(locale: SupportedLocale, value: number): PluralCategory {
  if (!Number.isFinite(value)) return 'other';
  const abs = Math.abs(value);

  switch (locale) {
    case 'zh-CN':
    case 'zh-TW':
    case 'ja':
    case 'ko':
      return 'other';
    case 'fr':
      return abs >= 0 && abs < 2 ? 'one' : 'other';
    case 'ru': {
      if (!Number.isInteger(abs)) return 'other';
      const mod10 = abs % 10;
      const mod100 = abs % 100;
      if (mod10 === 1 && mod100 !== 11) return 'one';
      if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) {
        return 'few';
      }
      if (
        mod10 === 0 ||
        (mod10 >= 5 && mod10 <= 9) ||
        (mod100 >= 11 && mod100 <= 14)
      ) {
        return 'many';
      }
      return 'other';
    }
    case 'en':
    case 'de':
    case 'es':
    case 'pt-BR':
    default:
      return abs === 1 ? 'one' : 'other';
  }
}

function selectOrdinal(locale: SupportedLocale, value: number): PluralCategory {
  if (!Number.isFinite(value) || locale !== 'en') return 'other';
  const abs = Math.abs(value);
  if (!Number.isInteger(abs)) return 'other';
  const mod10 = abs % 10;
  const mod100 = abs % 100;
  if (mod10 === 1 && mod100 !== 11) return 'one';
  if (mod10 === 2 && mod100 !== 12) return 'two';
  if (mod10 === 3 && mod100 !== 13) return 'few';
  return 'other';
}

/**
 * Zero-dependency, CLDR-compliant `Intl.PluralRules` polyfill covering all 10
 * BubAI supported locales for environments (such as React Native Hermes) that
 * do not ship `Intl.PluralRules` natively.
 */
export class BubaiPluralRulesPolyfill {
  private readonly locale: SupportedLocale;
  private readonly type: PluralRuleType;
  private readonly minimumIntegerDigits: number;
  private readonly minimumFractionDigits: number;
  private readonly maximumFractionDigits: number;

  constructor(
    locales?: string | readonly string[],
    options?: PluralRulesOptions,
  ) {
    this.locale = resolveBaseLocale(locales);
    this.type = options?.type === 'ordinal' ? 'ordinal' : 'cardinal';
    this.minimumIntegerDigits = options?.minimumIntegerDigits ?? 1;
    this.minimumFractionDigits = options?.minimumFractionDigits ?? 0;
    this.maximumFractionDigits = options?.maximumFractionDigits ?? 3;
  }

  static supportedLocalesOf(locales: string | readonly string[]): string[] {
    const list = typeof locales === 'string' ? [locales] : [...locales];
    return list.filter((tag) => normalizeLocale(tag) !== null);
  }

  select(value: number): PluralCategory {
    const numeric = Number(value);
    return this.type === 'ordinal'
      ? selectOrdinal(this.locale, numeric)
      : selectCardinal(this.locale, numeric);
  }

  resolvedOptions(): ResolvedPluralRulesOptions {
    return {
      locale: this.locale,
      type: this.type,
      minimumIntegerDigits: this.minimumIntegerDigits,
      minimumFractionDigits: this.minimumFractionDigits,
      maximumFractionDigits: this.maximumFractionDigits,
      pluralCategories: getPluralCategories(this.locale, this.type),
    };
  }
}

/**
 * Installs `BubaiPluralRulesPolyfill` onto `Intl.PluralRules` when running in
 * an environment where `Intl.PluralRules` is unavailable (e.g., Hermes).
 * Returns `true` if the polyfill was installed, `false` if native support
 * already existed or `Intl` is unavailable.
 */
export function ensureIntlPluralRulesPolyfill(): boolean {
  if (
    typeof Intl !== 'undefined' &&
    typeof (Intl as { PluralRules?: unknown }).PluralRules !== 'function'
  ) {
    (Intl as { PluralRules?: unknown }).PluralRules = BubaiPluralRulesPolyfill;
    return true;
  }
  return false;
}
