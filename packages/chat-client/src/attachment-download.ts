import type { MessageAttachment } from './types.js';
import { resolveAttachmentCapabilities } from './attachment-contract.js';

/**
 * Returns `true` when an attachment represents a concrete uploaded file backed by
 * `/api/uploads/` (including uploads enriched with a `previewUrl` and `staticMeta.mode === 'upload'`),
 * and `false` for non-downloadable static preview cards (`bundle` / `hosted_snapshot`,
 * `live_mount` / `gateway_tunnel` / `upstream_http`, `static-site`, or `/api/static/...` URLs).
 */
export function isDownloadableUploadAttachment(
  attachment:
    | Pick<MessageAttachment, 'kind' | 'url' | 'downloadUrl' | 'previewUrl' | 'previewKind' | 'staticMeta'>
    | null
    | undefined,
): boolean {
  return resolveAttachmentCapabilities(attachment).isBotDownloadable;
}
