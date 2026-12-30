import type {
  MessageAttachment,
  MessageAttachmentKind,
  MessageAttachmentPreviewKind,
} from './types.js';

const INLINE_DOC_EXTS = new Set([
  'md',
  'markdown',
  'mdx',
  'txt',
  'log',
  'csv',
  'tsv',
  'json',
  'yaml',
  'yml',
  'xml',
  'toml',
  'ts',
  'tsx',
  'mts',
  'cts',
  'js',
  'jsx',
  'mjs',
  'cjs',
  'py',
  'go',
  'rs',
  'sql',
  'sh',
  'bash',
  'zsh',
  'css',
  'scss',
  'diff',
  'patch',
  'c',
  'cpp',
  'java',
  'kt',
  'swift',
  'rb',
  'php',
]);

const ACTIVE_EMBED_EXTS = new Set(['html', 'htm', 'xhtml', 'svg', 'pdf']);

const INLINE_DOC_MIMES = new Set([
  'text/markdown',
  'text/x-markdown',
  'text/plain',
  'text/csv',
  'text/tab-separated-values',
  'application/json',
]);

const ACTIVE_EMBED_MIMES = new Set([
  'text/html',
  'application/xhtml+xml',
  'image/svg+xml',
  'application/pdf',
]);

const NON_PREVIEWABLE_BINARY_EXTS = new Set([
  'zip',
  'dmg',
  'tar',
  'gz',
  'tgz',
  '7z',
  'rar',
  'bz2',
  'xz',
  'bin',
  'exe',
  'msi',
  'pkg',
  'iso',
  'deb',
  'rpm',
  'apk',
  'ipa',
  'wasm',
  'woff',
  'woff2',
  'ttf',
  'otf',
]);

export interface ResolvedAttachmentCapabilities {
  kind: MessageAttachmentKind;
  /** Concrete `/api/uploads/...` URL when backed by a single uploaded file. */
  uploadUrl: string | null;
  /** User-facing download URL (`/api/uploads/...` for files, `/api/static/bundle/:id?format=download` for bundles). */
  downloadUrl: string | null;
  /** Authenticated preview-exchange endpoint (`/api/static/upload/...`, `/api/static/bundle/...`, `/api/static/open/...`). */
  previewEndpoint: string | null;
  /** True iff Bots and IM bridges may auto-download this attachment as an upload-backed file. */
  isBotDownloadable: boolean;
  /** True iff this preview depends on a live bot gateway tunnel. */
  isLiveTunnel: boolean;
  /** True iff this attachment represents a hosted multi-file snapshot bundle. */
  isHostedBundle: boolean;
}

function normalizeMime(raw: string | undefined): string {
  return (raw || '').toLowerCase().split(';')[0]?.trim() ?? '';
}

function extractExtension(name: string | undefined): string {
  if (!name) return '';
  const base = name.split('/').pop() ?? name;
  const idx = base.lastIndexOf('.');
  return idx > 0 ? base.slice(idx + 1).toLowerCase() : '';
}

function parseUrlPathname(rawUrl: string | undefined): string | null {
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!trimmed || trimmed.startsWith('//') || trimmed.includes('\\')) return null;
  if (trimmed.startsWith('/')) {
    return trimmed.split(/[?#]/)[0] || null;
  }
  try {
    return new URL(trimmed).pathname;
  } catch {
    return null;
  }
}

export function isStaticPreviewPathname(rawUrl: string | undefined): boolean {
  const pathname = parseUrlPathname(rawUrl);
  return Boolean(pathname && pathname.startsWith('/api/static/'));
}

export function extractUploadStoredNameFromUrl(rawUrl: string | undefined): string | null {
  const pathname = parseUrlPathname(rawUrl);
  if (!pathname || !pathname.startsWith('/api/uploads/')) return null;
  const subPath = pathname.slice('/api/uploads/'.length);
  const parts = subPath.split('/').filter(Boolean);
  if (!parts.length) return null;
  for (const part of parts) {
    try {
      const decoded = decodeURIComponent(part);
      if (
        decoded === '..' ||
        decoded === '.' ||
        decoded.includes('/') ||
        decoded.includes('\\') ||
        decoded.includes('\0')
      ) {
        return null;
      }
    } catch {
      return null;
    }
  }
  const last = parts[parts.length - 1]!;
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
}

export function extractBundleIdFromUrl(rawUrl: string | undefined): string | null {
  const pathname = parseUrlPathname(rawUrl);
  if (!pathname || !pathname.startsWith('/api/static/bundle/')) return null;
  const rest = pathname.slice('/api/static/bundle/'.length);
  const seg = rest.split('/').filter(Boolean)[0] || '';
  if (!seg || seg === '.' || seg === '..') return null;
  try {
    const decoded = decodeURIComponent(seg);
    if (
      !decoded ||
      decoded === '.' ||
      decoded === '..' ||
      decoded.includes('/') ||
      decoded.includes('\\') ||
      decoded.includes('\0')
    ) {
      return null;
    }
    return decoded;
  } catch {
    return null;
  }
}

/**
 * Classifies whether a single uploaded file should receive an isolated preview endpoint
 * (`/api/static/upload/:storedName`). Inline raster images, video, audio, and binary archives
 * are handled natively or downloaded directly and do not need static-preview enrichment.
 */
export function classifySingleFilePreviewKind(
  name: string,
  mimeType?: string,
): Exclude<MessageAttachmentPreviewKind, 'static-site'> | null {
  const ext = extractExtension(name);
  const mime = normalizeMime(mimeType);
  if (NON_PREVIEWABLE_BINARY_EXTS.has(ext)) return null;
  if (
    (mime.startsWith('image/') && mime !== 'image/svg+xml') ||
    mime.startsWith('video/') ||
    mime.startsWith('audio/')
  ) {
    return null;
  }
  if (ACTIVE_EMBED_EXTS.has(ext) || ACTIVE_EMBED_MIMES.has(mime)) {
    return 'static-file';
  }
  if (INLINE_DOC_EXTS.has(ext) || INLINE_DOC_MIMES.has(mime)) {
    return 'inline-doc';
  }
  return null;
}

export function buildUploadPreviewFields(params: {
  storedName: string;
  name: string;
  mimeType?: string;
  uploadUrl: string;
}): Pick<MessageAttachment, 'kind' | 'downloadUrl' | 'previewUrl' | 'previewKind'> {
  const previewKind = classifySingleFilePreviewKind(params.name, params.mimeType);
  return {
    kind: 'file',
    downloadUrl: params.uploadUrl,
    ...(previewKind
      ? {
          previewUrl: `/api/static/upload/${encodeURIComponent(params.storedName)}`,
          previewKind,
        }
      : {}),
  };
}

export function resolveAttachmentKind(
  attachment: Pick<MessageAttachment, 'kind' | 'url' | 'previewUrl' | 'previewKind' | 'staticMeta'> | null | undefined,
): MessageAttachmentKind {
  if (!attachment) return 'file';
  if (
    attachment.kind === 'file' ||
    attachment.kind === 'bundle' ||
    attachment.kind === 'live_mount'
  ) {
    return attachment.kind;
  }
  const mode = attachment.staticMeta?.mode;
  if (mode === 'hosted_snapshot' || attachment.staticMeta?.bundleId) {
    return 'bundle';
  }
  if (mode === 'gateway_tunnel' || mode === 'upstream_http') {
    return 'live_mount';
  }
  if (mode === 'upload') {
    return 'file';
  }
  const primaryPath = parseUrlPathname(attachment.url);
  if (primaryPath?.startsWith('/api/static/bundle/')) return 'bundle';
  if (primaryPath?.startsWith('/api/static/open/')) return 'live_mount';
  if (attachment.previewKind === 'static-site') {
    const previewPath = parseUrlPathname(attachment.previewUrl);
    if (previewPath?.startsWith('/api/static/bundle/')) return 'bundle';
    return 'live_mount';
  }
  return 'file';
}

export function resolveAttachmentCapabilities(
  attachment:
    | Pick<MessageAttachment, 'kind' | 'url' | 'downloadUrl' | 'previewUrl' | 'previewKind' | 'staticMeta'>
    | null
    | undefined,
): ResolvedAttachmentCapabilities {
  if (!attachment) {
    return {
      kind: 'file',
      uploadUrl: null,
      downloadUrl: null,
      previewEndpoint: null,
      isBotDownloadable: false,
      isLiveTunnel: false,
      isHostedBundle: false,
    };
  }

  const kind = resolveAttachmentKind(attachment);
  const rawUrl = typeof attachment.url === 'string' ? attachment.url.trim() : '';
  const rawDownloadUrl = typeof attachment.downloadUrl === 'string' ? attachment.downloadUrl.trim() : '';
  const rawPreviewUrl = typeof attachment.previewUrl === 'string' ? attachment.previewUrl.trim() : '';

  const isHostedBundle = kind === 'bundle';
  const isLiveTunnel = kind === 'live_mount' && attachment.staticMeta?.mode !== 'upstream_http';

  const uploadCandidate = rawDownloadUrl || rawUrl;
  const uploadUrl =
    kind === 'file' && uploadCandidate && !isStaticPreviewPathname(uploadCandidate)
      ? uploadCandidate
      : null;

  let downloadUrl: string | null = null;
  if (kind === 'file') {
    downloadUrl = uploadUrl;
  } else if (kind === 'bundle') {
    if (rawDownloadUrl) {
      downloadUrl = rawDownloadUrl;
    } else {
      const bundleId =
        attachment.staticMeta?.bundleId?.trim() ||
        extractBundleIdFromUrl(rawUrl) ||
        extractBundleIdFromUrl(rawPreviewUrl);
      if (bundleId) {
        downloadUrl = `/api/static/bundle/${encodeURIComponent(bundleId)}?format=download`;
      }
    }
  }

  let previewEndpoint: string | null = null;
  if (rawPreviewUrl) {
    previewEndpoint = rawPreviewUrl;
  } else if (isStaticPreviewPathname(rawUrl)) {
    previewEndpoint = rawUrl;
  } else if (uploadUrl) {
    const storedName = extractUploadStoredNameFromUrl(uploadUrl);
    if (storedName) {
      previewEndpoint = `/api/static/upload/${encodeURIComponent(storedName)}`;
    }
  }

  const isBotDownloadable =
    kind === 'file' &&
    uploadUrl !== null &&
    attachment.previewKind !== 'static-site' &&
    !attachment.staticMeta?.bundleId;

  return {
    kind,
    uploadUrl,
    downloadUrl,
    previewEndpoint,
    isBotDownloadable,
    isLiveTunnel,
    isHostedBundle,
  };
}
