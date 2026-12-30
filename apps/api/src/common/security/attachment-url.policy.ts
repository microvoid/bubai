import { BadRequestException, Injectable, Optional } from '@nestjs/common';
import { AppConfigService } from '../../config/app-config.service.js';

const LOCAL_HTTP_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export interface AttachmentUrlCheckOptions {
  allowLocalHttp?: boolean;
  trustedOrigins?: readonly string[] | ReadonlySet<string>;
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function isSafeUploadPath(pathname: string): boolean {
  if (!pathname.startsWith('/api/uploads/')) return false;
  try {
    const decoded = decodeURIComponent(pathname);
    if (decoded.includes('..') || decoded.includes('\\') || hasControlChar(decoded)) {
      return false;
    }
    return decoded.startsWith('/api/uploads/') && decoded.length > '/api/uploads/'.length;
  } catch {
    return false;
  }
}

function isSafeStaticPath(pathname: string): boolean {
  const prefix = pathname.startsWith('/api/static/open/')
    ? '/api/static/open/'
    : pathname.startsWith('/api/static/upload/')
      ? '/api/static/upload/'
      : pathname.startsWith('/api/static/bundle/')
        ? '/api/static/bundle/'
        : null;
  if (!prefix) return false;
  try {
    const decoded = decodeURIComponent(pathname.split(/[?#]/)[0] || pathname);
    if (decoded.includes('..') || decoded.includes('\\') || hasControlChar(decoded)) {
      return false;
    }
    return decoded.startsWith(prefix) && decoded.length > prefix.length;
  } catch {
    return false;
  }
}

function isSafeRelativeAttachmentPath(pathname: string): boolean {
  return isSafeUploadPath(pathname) || isSafeStaticPath(pathname);
}

function normalizeOriginSet(
  rawOrigins: readonly string[] | ReadonlySet<string> | undefined,
): Set<string> {
  const out = new Set<string>();
  if (!rawOrigins) return out;
  for (const raw of rawOrigins) {
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (!trimmed) continue;
    try {
      const parsed = new URL(trimmed);
      if (parsed.origin && parsed.origin !== 'null') {
        out.add(parsed.origin);
      }
    } catch {
      // ignore invalid origin
    }
  }
  return out;
}

@Injectable()
export class AttachmentUrlPolicy {
  constructor(@Optional() private readonly config?: AppConfigService) {}

  /**
   * Syntax/protocol-level gate used in static DTO validation before service-layer
   * trusted-origin enforcement runs with AppConfigService.
   */
  static isAllowedAttachmentUrlShape(rawUrl: unknown): boolean {
    if (typeof rawUrl !== 'string') return false;
    const trimmed = rawUrl.trim();
    if (!trimmed || hasControlChar(trimmed) || trimmed.startsWith('//') || trimmed.includes('\\')) {
      return false;
    }
    if (trimmed.startsWith('/')) {
      return isSafeRelativeAttachmentPath(trimmed);
    }
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return false;
    }
    const protocol = parsed.protocol.toLowerCase();
    if (protocol === 'https:') {
      return Boolean(parsed.hostname);
    }
    if (protocol === 'http:') {
      return LOCAL_HTTP_HOSTS.has(parsed.hostname.toLowerCase());
    }
    return false;
  }

  static isSafeAttachmentUrl(
    rawUrl: unknown,
    optionsOrAllowLocalHttp: boolean | AttachmentUrlCheckOptions = true,
  ): boolean {
    if (typeof rawUrl !== 'string') return false;
    const trimmed = rawUrl.trim();
    if (!trimmed || hasControlChar(trimmed)) return false;

    if (trimmed.startsWith('//') || trimmed.includes('\\')) {
      return false;
    }

    if (trimmed.startsWith('/')) {
      return isSafeRelativeAttachmentPath(trimmed);
    }

    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return false;
    }

    const allowLocalHttp =
      typeof optionsOrAllowLocalHttp === 'boolean'
        ? optionsOrAllowLocalHttp
        : (optionsOrAllowLocalHttp.allowLocalHttp ?? true);
    const trustedOrigins =
      typeof optionsOrAllowLocalHttp === 'boolean'
        ? new Set<string>()
        : normalizeOriginSet(optionsOrAllowLocalHttp.trustedOrigins);

    const protocol = parsed.protocol.toLowerCase();
    if (protocol === 'https:') {
      return Boolean(parsed.hostname) && trustedOrigins.has(parsed.origin);
    }
    if (protocol === 'http:') {
      if (!allowLocalHttp) {
        return false;
      }
      if (trustedOrigins.has(parsed.origin)) {
        return true;
      }
      return LOCAL_HTTP_HOSTS.has(parsed.hostname.toLowerCase()) && isSafeRelativeAttachmentPath(parsed.pathname);
    }
    return false;
  }

  static assertSafeAttachmentUrls(
    attachments: ReadonlyArray<{ url?: unknown; previewUrl?: unknown; downloadUrl?: unknown }> | undefined | null,
    optionsOrAllowLocalHttp: boolean | AttachmentUrlCheckOptions = true,
  ): void {
    if (!attachments || attachments.length === 0) return;
    for (const attachment of attachments) {
      if (!AttachmentUrlPolicy.isSafeAttachmentUrl(attachment?.url, optionsOrAllowLocalHttp)) {
        throw new BadRequestException({
          code: 'ATTACHMENT_URL_INVALID',
          message: 'Invalid attachment URL',
        });
      }
      if (
        attachment?.previewUrl !== undefined &&
        !AttachmentUrlPolicy.isSafeAttachmentUrl(attachment.previewUrl, optionsOrAllowLocalHttp)
      ) {
        throw new BadRequestException({
          code: 'ATTACHMENT_URL_INVALID',
          message: 'Invalid attachment previewUrl',
        });
      }
      if (
        attachment?.downloadUrl !== undefined &&
        !AttachmentUrlPolicy.isSafeAttachmentUrl(attachment.downloadUrl, optionsOrAllowLocalHttp)
      ) {
        throw new BadRequestException({
          code: 'ATTACHMENT_URL_INVALID',
          message: 'Invalid attachment downloadUrl',
        });
      }
    }
  }

  get allowLocalHttp(): boolean {
    return this.config ? !this.config.isProduction : true;
  }

  get trustedOrigins(): readonly string[] {
    return this.config?.trustedAttachmentOrigins ?? [];
  }

  isSafe(rawUrl: unknown): boolean {
    return AttachmentUrlPolicy.isSafeAttachmentUrl(rawUrl, {
      allowLocalHttp: this.allowLocalHttp,
      trustedOrigins: this.trustedOrigins,
    });
  }

  assertAllSafe(
    attachments: ReadonlyArray<{ url?: unknown; previewUrl?: unknown; downloadUrl?: unknown }> | undefined | null,
  ): void {
    AttachmentUrlPolicy.assertSafeAttachmentUrls(attachments, {
      allowLocalHttp: this.allowLocalHttp,
      trustedOrigins: this.trustedOrigins,
    });
  }
}

export const isAllowedAttachmentUrlShape = AttachmentUrlPolicy.isAllowedAttachmentUrlShape;
export const isSafeAttachmentUrl = AttachmentUrlPolicy.isSafeAttachmentUrl;
export const assertSafeAttachmentUrls = AttachmentUrlPolicy.assertSafeAttachmentUrls;
