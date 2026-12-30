import type { MessageAttachment } from './types.js';

function isStaticPreviewUrl(rawUrl: string | undefined): boolean {
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!trimmed) return false;
  if (trimmed.startsWith('/api/static/')) return true;
  if (trimmed.startsWith('/')) return false;
  try {
    return new URL(trimmed).pathname.startsWith('/api/static/');
  } catch {
    return false;
  }
}

/**
 * Returns `true` when an attachment represents a concrete uploaded file backed by
 * `/api/uploads/` (including uploads enriched with a `previewUrl` and `staticMeta.mode === 'upload'`),
 * and `false` for non-downloadable static preview cards (`hosted_snapshot`, `gateway_tunnel`,
 * `upstream_http`, `static-site`, or `/api/static/...` URLs).
 */
export function isDownloadableUploadAttachment(
  attachment: Pick<MessageAttachment, 'url' | 'previewKind' | 'staticMeta'> | null | undefined,
): boolean {
  if (!attachment) return false;
  const mode = attachment.staticMeta?.mode;
  if (mode === 'hosted_snapshot' || mode === 'gateway_tunnel' || mode === 'upstream_http') {
    return false;
  }
  if (attachment.staticMeta?.bundleId) {
    return false;
  }
  if (attachment.previewKind === 'static-site') {
    return false;
  }
  if (isStaticPreviewUrl(attachment.url)) {
    return false;
  }
  return true;
}
