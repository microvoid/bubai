import {
  ALL_LOCALE_RESOURCES,
  LOCALE_LOADERS,
  type EnResources,
} from './generated/locales/index.js';
import { resolveLocale, type SupportedLocale } from './locales.js';

export type DeepStringify<T> = {
  readonly [K in keyof T]: T[K] extends string ? string : DeepStringify<T[K]>;
};

export type { EnResources };
export type LocaleResources = DeepStringify<EnResources>;
export type DesktopLabels = DeepStringify<EnResources['desktop']>;

export { ALL_LOCALE_RESOURCES, LOCALE_LOADERS };

export function getLocaleResources(
  locale: SupportedLocale | string | null | undefined,
): LocaleResources {
  const resolved = resolveLocale(locale);
  return ALL_LOCALE_RESOURCES[resolved];
}

export async function loadLocaleResources(
  locale: SupportedLocale | string | null | undefined,
): Promise<LocaleResources> {
  const resolved = resolveLocale(locale);
  return LOCALE_LOADERS[resolved]();
}

export function getDesktopLabels(
  locale: SupportedLocale | string | null | undefined,
): DesktopLabels {
  const resolved = resolveLocale(locale);
  return ALL_LOCALE_RESOURCES[resolved].desktop;
}
