import { Injectable } from '@nestjs/common';
import type { Request, Response } from 'express';

export interface BuildSpaCspOptions {
  isProduction?: boolean;
  extraAssetOrigins?: readonly (string | null | undefined)[];
  extraFrameOrigins?: readonly (string | null | undefined)[];
}

export interface ApplySecurityHeadersOptions extends BuildSpaCspOptions {
  csp?: string;
}

const SCRIPT_OR_LINK_TAG_RE = /<(?:script|link)\b([^>]*)>/gi;
const SRC_OR_HREF_ATTR_RE =
  /(?:^|\s)(?:src|href)\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s"'=<>`]+))/gi;

@Injectable()
export class SecurityHeadersPolicy {
  static normalizeHttpsOrigin(raw: string | null | undefined): string | null {
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== 'https:' || !parsed.origin || parsed.origin === 'null') {
        return null;
      }
      return parsed.origin;
    } catch {
      return null;
    }
  }

  static extractAssetOriginsFromHtml(html: string): string[] {
    if (!html) return [];
    const origins = new Set<string>();
    for (const tagMatch of html.matchAll(SCRIPT_OR_LINK_TAG_RE)) {
      const attrs = tagMatch[1] ?? '';
      for (const attrMatch of attrs.matchAll(SRC_OR_HREF_ATTR_RE)) {
        const candidate = attrMatch[1] ?? attrMatch[2] ?? attrMatch[3] ?? '';
        const origin = SecurityHeadersPolicy.normalizeHttpsOrigin(candidate);
        if (origin) origins.add(origin);
      }
    }
    return [...origins];
  }

  static normalizeFrameOrigin(
    raw: string | null | undefined,
    isProduction: boolean,
  ): string | null {
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;
    try {
      const parsed = new URL(trimmed);
      if (!parsed.origin || parsed.origin === 'null') return null;
      if (parsed.protocol === 'https:') return parsed.origin;
      if (
        !isProduction &&
        parsed.protocol === 'http:' &&
        (parsed.hostname === '127.0.0.1' ||
          parsed.hostname === 'localhost' ||
          parsed.hostname === '[::1]')
      ) {
        return parsed.origin;
      }
      return null;
    } catch {
      return null;
    }
  }

  static buildSpaCsp(options: BuildSpaCspOptions = {}): string {
    const isProduction = Boolean(options.isProduction);
    const assetOrigins: string[] = [];
    const seen = new Set<string>();
    for (const raw of options.extraAssetOrigins ?? []) {
      const origin = SecurityHeadersPolicy.normalizeHttpsOrigin(raw);
      if (origin && !seen.has(origin)) {
        seen.add(origin);
        assetOrigins.push(origin);
      }
    }

    const frameOrigins: string[] = [];
    const seenFrames = new Set<string>();
    for (const raw of options.extraFrameOrigins ?? []) {
      const origin = SecurityHeadersPolicy.normalizeFrameOrigin(raw, isProduction);
      if (origin && !seenFrames.has(origin)) {
        seenFrames.add(origin);
        frameOrigins.push(origin);
      }
    }

    const scriptSrc = ["'self'", ...assetOrigins].join(' ');
    const styleSrc = ["'self'", "'unsafe-inline'", ...assetOrigins].join(' ');
    const fontSrc = ["'self'", 'data:', ...assetOrigins].join(' ');
    const frameSrc = ["'self'", ...frameOrigins].join(' ');
    const connectSrc = isProduction
      ? "'self' https: wss:"
      : "'self' https: wss: ws: http://127.0.0.1:* http://localhost:*";

    return [
      "default-src 'self'",
      `script-src ${scriptSrc}`,
      `style-src ${styleSrc}`,
      "img-src 'self' https: blob: data:",
      "media-src 'self' https: blob:",
      `font-src ${fontSrc}`,
      `connect-src ${connectSrc}`,
      `frame-src ${frameSrc}`,
      "frame-ancestors 'none'",
      "object-src 'none'",
      "base-uri 'self'",
    ].join('; ');
  }

  static isHttpsRequest(
    req: Pick<Request, 'secure' | 'headers'>,
    isProduction = false,
  ): boolean {
    if (req.secure || isProduction) return true;
    const rawProto = req.headers?.['x-forwarded-proto'];
    const proto = Array.isArray(rawProto) ? rawProto[0] : rawProto;
    if (typeof proto === 'string') {
      const first = proto.split(',')[0]?.trim().toLowerCase();
      if (first === 'https') return true;
    }
    return false;
  }

  static applySecurityHeaders(
    req: Pick<Request, 'path' | 'originalUrl' | 'url' | 'secure' | 'headers'>,
    res: Pick<Response, 'setHeader' | 'getHeader'>,
    optionsOrIsProduction: boolean | ApplySecurityHeadersOptions = false,
  ): void {
    const isProduction =
      typeof optionsOrIsProduction === 'boolean'
        ? optionsOrIsProduction
        : Boolean(optionsOrIsProduction.isProduction);
    const csp =
      typeof optionsOrIsProduction === 'boolean'
        ? SecurityHeadersPolicy.buildSpaCsp({ isProduction })
        : (optionsOrIsProduction.csp ??
          SecurityHeadersPolicy.buildSpaCsp({
            isProduction,
            extraAssetOrigins: optionsOrIsProduction.extraAssetOrigins,
          }));

    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');

    if (SecurityHeadersPolicy.isHttpsRequest(req, isProduction)) {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }

    const rawPath = req.path || req.originalUrl || req.url || '/';
    const pathname = rawPath.split('?')[0] || '/';
    if (!pathname.startsWith('/api/uploads/') && !res.getHeader('Content-Security-Policy')) {
      res.setHeader('Content-Security-Policy', csp);
    }
  }
}

export const DEFAULT_SPA_CSP = SecurityHeadersPolicy.buildSpaCsp({ isProduction: false });
export const normalizeHttpsOrigin = SecurityHeadersPolicy.normalizeHttpsOrigin;
export const extractAssetOriginsFromHtml = SecurityHeadersPolicy.extractAssetOriginsFromHtml;
export const buildSpaCsp = SecurityHeadersPolicy.buildSpaCsp;
export const isHttpsRequest = SecurityHeadersPolicy.isHttpsRequest;
export const applySecurityHeaders = SecurityHeadersPolicy.applySecurityHeaders;
