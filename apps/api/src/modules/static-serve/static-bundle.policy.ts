import path from 'node:path';
import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import type { MessageAttachment, MessageAttachmentPreviewKind } from '@bubai/db';
import { isHardBlacklistedPath } from '@bubx/bot-adapters/transports/gateway';
import mime from 'mime-types';

export const STATIC_BUNDLE_SCOPE = 'static_bundle';
export const STATIC_BUNDLE_MANIFEST_MIME = 'application/vnd.bubai.static-bundle+json';
export const MAX_BUNDLE_FILES = 200;
export const MAX_BUNDLE_TOTAL_BYTES = 50 * 1024 * 1024;
export const MAX_BUNDLE_TEXT_PREVIEW_BYTES = 2 * 1024 * 1024;
export const BUNDLE_OPAQUE_SANDBOX_CSP = 'sandbox allow-scripts allow-forms allow-popups';
export const BUNDLE_ACTIVE_HTML_SVG_MIME_RE = /^(?:text\/html|application\/xhtml\+xml|image\/svg\+xml)$/i;
export const BUNDLE_ACTIVE_HTML_SVG_EXT_RE = /\.(?:html?|xhtml|svg)$/i;
export const BUNDLE_INLINE_DOC_EXT_RE = /\.(?:md|markdown|mdx|txt|log|csv|tsv|json|yaml|yml|xml|toml)$/i;

export interface BundleUploadFileInput {
  originalname: string;
  mimetype: string;
  size: number;
  buffer?: Buffer;
  tempPath?: string;
}

export interface StoredBundleFileEntry {
  storedName: string;
  objectKey: string;
  mimeType: string;
  size: number;
}

export interface StoredBundleManifest {
  version: 1;
  bundleId: string;
  name: string;
  entryFile: string;
  fileCount: number;
  totalBytes: number;
  botId?: string;
  files: Record<string, StoredBundleFileEntry>;
}

@Injectable()
export class StaticBundlePolicy {
  static manifestStoredName(bundleId: string): string {
    return `bundle-${bundleId}-manifest.json`;
  }

  static parseDeclaredPaths(
    pathsJson: string | undefined,
    files: readonly BundleUploadFileInput[],
  ): string[] {
    if (!pathsJson?.trim()) return files.map((f) => f.originalname);
    let parsed: unknown;
    try {
      parsed = JSON.parse(pathsJson);
    } catch {
      throw new BadRequestException('Invalid paths JSON');
    }
    if (!Array.isArray(parsed) || parsed.length !== files.length) {
      throw new BadRequestException('paths array length must match uploaded files length');
    }
    return parsed.map((p) => {
      if (typeof p !== 'string' || !p.trim()) throw new BadRequestException('Invalid path entry');
      return p;
    });
  }

  static normalizeAndValidateRelPath(raw: string): string {
    if (!raw || raw.includes('\0') || raw.includes('\\') || raw.length > 512) {
      throw new BadRequestException('Invalid bundle file path');
    }
    const stripped = raw.trim().replace(/^\/+/, '');
    if (!stripped) throw new BadRequestException('Empty bundle file path');
    const parts: string[] = [];
    for (const seg of stripped.split('/')) {
      if (!seg || seg === '.') continue;
      if (seg === '..' || seg.includes('\0') || seg.includes('\\')) {
        throw new BadRequestException('Path traversal is forbidden');
      }
      parts.push(seg);
    }
    if (!parts.length) throw new BadRequestException('Empty bundle file path');
    return parts.join('/');
  }

  static assertSafeBundleRelPath(relPath: string): void {
    if (isHardBlacklistedPath({ relSegments: relPath.split('/') })) {
      throw new ForbiddenException(`Refusing to store sensitive file in static bundle: ${relPath}`);
    }
  }

  static resolveRequestedPath(rawRelPath: string, manifest: StoredBundleManifest): string {
    const cleaned = (rawRelPath || '').replace(/^\/+/, '');
    if (!cleaned) return manifest.entryFile;
    if (cleaned.includes('\0') || cleaned.includes('\\')) throw new BadRequestException('Invalid path');
    const trailingSlash = cleaned.endsWith('/');
    const decodedParts: string[] = [];
    for (const part of cleaned.split('/').filter(Boolean)) {
      let decoded: string;
      try {
        decoded = decodeURIComponent(part);
      } catch {
        throw new BadRequestException('Malformed URI encoding');
      }
      if (
        decoded === '.' ||
        decoded === '..' ||
        decoded.includes('/') ||
        decoded.includes('\\') ||
        decoded.includes('\0')
      ) {
        throw new BadRequestException('Path traversal is forbidden');
      }
      decodedParts.push(decoded);
    }
    const rel = decodedParts.join('/');
    if (!rel) return manifest.entryFile;
    if (trailingSlash) {
      const withIndex = `${rel}/index.html`;
      return manifest.files[withIndex] ? withIndex : rel;
    }
    if (manifest.files[rel]) return rel;
    if (manifest.files[`${rel}/index.html`]) return `${rel}/index.html`;
    return rel;
  }

  static resolveEntryFile(requested: string | undefined, allPaths: readonly string[]): string {
    if (requested?.trim()) {
      const normalized = StaticBundlePolicy.normalizeAndValidateRelPath(requested);
      if (allPaths.includes(normalized)) return normalized;
    }
    if (allPaths.includes('index.html')) return 'index.html';
    const firstHtml = [...allPaths].sort().find((p) => /\.html?$/i.test(p));
    return firstHtml || [...allPaths].sort()[0]!;
  }

  static resolveFileMime(relPath: string, declared?: string): string {
    const inferred = mime.contentType(path.basename(relPath)) || mime.lookup(relPath);
    if (inferred) return inferred;
    const clean = declared?.trim();
    if (clean && clean.toLowerCase() !== 'application/octet-stream') return clean;
    return 'application/octet-stream';
  }

  static encodeRelPath(relPath: string): string {
    return relPath.split('/').filter(Boolean).map((s) => encodeURIComponent(s)).join('/');
  }

  static buildFrameAncestors(origins: ReadonlyArray<string | undefined>): string {
    const allowed = new Set<string>(["'self'"]);
    for (const raw of origins) {
      if (!raw) continue;
      try {
        const u = new URL(raw);
        if (u.protocol === 'http:' || u.protocol === 'https:') allowed.add(u.origin);
      } catch {
        /* ignore invalid origin */
      }
    }
    return `frame-ancestors ${Array.from(allowed).join(' ')}`;
  }

  static buildAttachment(params: {
    bundleId: string;
    displayName: string;
    entryFile: string;
    entryMime: string;
    fileCount: number;
    totalBytes: number;
    kind?: string;
    botId?: string;
  }): { openUrl: string; attachment: MessageAttachment } {
    const openUrl = `/api/static/bundle/${params.bundleId}/${StaticBundlePolicy.encodeRelPath(params.entryFile)}`;
    const downloadUrl = `/api/static/bundle/${params.bundleId}?format=download`;
    const isSite = params.kind === 'site' || params.fileCount > 1;
    const previewKind: MessageAttachmentPreviewKind = isSite
      ? 'static-site'
      : BUNDLE_INLINE_DOC_EXT_RE.test(params.entryFile)
        ? 'inline-doc'
        : 'static-file';
    const attachment: MessageAttachment = {
      id: params.bundleId,
      name: params.displayName,
      mimeType: isSite ? 'text/html' : params.entryMime.split(';')[0]?.trim() || 'application/octet-stream',
      size: params.totalBytes,
      url: openUrl,
      kind: 'bundle',
      downloadUrl,
      previewUrl: openUrl,
      previewKind,
      staticMeta: {
        bundleId: params.bundleId,
        ...(params.botId?.trim() ? { botId: params.botId.trim() } : {}),
        relPath: params.entryFile,
        entryFile: params.entryFile,
        mode: 'hosted_snapshot',
      },
    };
    return { openUrl, attachment };
  }
}
