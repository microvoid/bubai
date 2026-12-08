import { AsyncLocalStorage } from 'node:async_hooks';
import type { IncomingHttpHeaders } from 'node:http';
import { createParamDecorator, type ExecutionContext } from '@nestjs/common';
import {
  DEFAULT_LOCALE,
  normalizeLocale,
  parseAcceptLanguage,
  type SupportedLocale,
} from '@bubai/i18n';

export const BUBAI_LOCALE_HEADER = 'x-bubai-locale';

type HeaderBag = IncomingHttpHeaders | Record<string, string | string[] | undefined>;

export interface RequestLike {
  headers?: HeaderBag;
}

export interface AmbientLocaleContext {
  explicitLocale: SupportedLocale | null;
  acceptLanguageLocale: SupportedLocale | null;
}

const ambientLocaleStorage = new AsyncLocalStorage<AmbientLocaleContext>();

function readHeaderValue(headers: HeaderBag | undefined, name: string): string | null {
  if (!headers) return null;
  const raw = headers[name] ?? headers[name.toLowerCase()];
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return trimmed || null;
  }
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === 'string' && item.trim()) {
        return item.trim();
      }
    }
  }
  return null;
}

export class RequestLocaleContext {
  static extractExplicitLocaleHeader(req?: RequestLike | null): SupportedLocale | null {
    const header = readHeaderValue(req?.headers, BUBAI_LOCALE_HEADER);
    return header ? normalizeLocale(header) : null;
  }

  static extractAcceptLanguageLocale(req?: RequestLike | null): SupportedLocale | null {
    const header = readHeaderValue(req?.headers, 'accept-language');
    if (!header) return null;
    return parseAcceptLanguage(header)[0] ?? null;
  }

  static extractRequestLocale(req?: RequestLike | null): SupportedLocale {
    return (
      RequestLocaleContext.extractExplicitLocaleHeader(req) ??
      RequestLocaleContext.extractAcceptLanguageLocale(req) ??
      DEFAULT_LOCALE
    );
  }

  static runWithRequestLocale<T>(req: RequestLike | null | undefined, fn: () => T): T {
    const ctx: AmbientLocaleContext = {
      explicitLocale: RequestLocaleContext.extractExplicitLocaleHeader(req),
      acceptLanguageLocale: RequestLocaleContext.extractAcceptLanguageLocale(req),
    };
    return ambientLocaleStorage.run(ctx, fn);
  }

  static getAmbientLocaleContext(): AmbientLocaleContext | null {
    return ambientLocaleStorage.getStore() ?? null;
  }
}

export const CurrentLocale = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): SupportedLocale => {
    const req = ctx.switchToHttp().getRequest<RequestLike>();
    return RequestLocaleContext.extractRequestLocale(req);
  },
);
