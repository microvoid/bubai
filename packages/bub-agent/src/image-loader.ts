import fs from 'node:fs';
import path from 'node:path';
import type { ImageContent } from '@mariozechner/pi-ai';

export const MAX_IMAGE_FILE_BYTES = 20 * 1024 * 1024;
export const MAX_TURN_IMAGE_ATTACHMENTS = 8;

const IMAGE_EXT_TO_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

export function detectImageMimeFromBuffer(buf: Buffer, filePath?: string): string | null {
  if (buf.length >= 8) {
    // PNG: 89 50 4E 47 0D 0A 1A 0A
    if (
      buf[0] === 0x89 &&
      buf[1] === 0x50 &&
      buf[2] === 0x4e &&
      buf[3] === 0x47 &&
      buf[4] === 0x0d &&
      buf[5] === 0x0a &&
      buf[6] === 0x1a &&
      buf[7] === 0x0a
    ) {
      return 'image/png';
    }
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    buf.length >= 6 &&
    buf[0] === 0x47 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x38 &&
    (buf[4] === 0x37 || buf[4] === 0x39) &&
    buf[5] === 0x61
  ) {
    return 'image/gif';
  }
  if (
    buf.length >= 12 &&
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return 'image/webp';
  }
  if (filePath) {
    const ext = path.extname(filePath).toLowerCase();
    const byExt = IMAGE_EXT_TO_MIME[ext];
    // Only trust extension fallback when buffer is non-empty and not obviously plain ASCII text
    if (byExt && buf.length > 0 && buf.some((b) => b === 0 || b > 0x7f)) {
      return byExt;
    }
  }
  return null;
}

export function isImageExtension(filePath: string): boolean {
  return path.extname(filePath).toLowerCase() in IMAGE_EXT_TO_MIME;
}

export function loadImageFileAsContent(
  filePath: string,
  maxBytes = MAX_IMAGE_FILE_BYTES,
): { content: ImageContent; sizeBytes: number } | null {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size <= 0 || stat.size > maxBytes) return null;
    const buf = fs.readFileSync(filePath);
    const mimeType = detectImageMimeFromBuffer(buf, filePath);
    if (!mimeType) return null;
    return {
      content: {
        type: 'image',
        data: buf.toString('base64'),
        mimeType,
      },
      sizeBytes: buf.length,
    };
  } catch {
    return null;
  }
}

export function loadImageAttachments(
  filePaths: readonly string[],
  limit = MAX_TURN_IMAGE_ATTACHMENTS,
): ImageContent[] {
  const images: ImageContent[] = [];
  for (const filePath of filePaths) {
    if (images.length >= limit) break;
    if (!isImageExtension(filePath)) continue;
    const loaded = loadImageFileAsContent(filePath);
    if (loaded) images.push(loaded.content);
  }
  return images;
}
