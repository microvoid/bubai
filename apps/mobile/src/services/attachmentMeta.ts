import { mobileI18n } from '@/i18n';

export const MAX_ATTACHMENT_BYTES = 100 * 1024 * 1024;

export type PickedAssetInput = {
  uri: string;
  name?: string | null;
  fileName?: string | null;
  mimeType?: string | null;
  type?: string | null;
  fileSize?: number | null;
  size?: number | null;
};

const EXTENSION_MIME_MAP: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.heic': 'image/heic',
  '.heif': 'image/heic',
};

function isValidMimeType(value?: string | null): value is string {
  if (!value) return false;
  const trimmed = value.trim();
  const slashIndex = trimmed.indexOf('/');
  return slashIndex > 0 && slashIndex < trimmed.length - 1 && !/\s/.test(trimmed);
}

function extractExtension(nameOrPath: string): string | null {
  const clean = nameOrPath.split(/[?#]/)[0] ?? '';
  const basename = clean.split('/').pop() ?? '';
  const dotIndex = basename.lastIndexOf('.');
  if (dotIndex <= 0 || dotIndex >= basename.length - 1) return null;
  return basename.slice(dotIndex).toLowerCase();
}

function resolveRawName(asset: PickedAssetInput): string {
  const candidate = asset.name?.trim() || asset.fileName?.trim();
  if (candidate) return candidate;
  const cleanUri = asset.uri.split(/[?#]/)[0] ?? '';
  const segment = cleanUri.split('/').pop()?.trim();
  if (segment) return segment;
  return 'attachment';
}

export function resolvePickedAssetMeta(asset: PickedAssetInput): { name: string; mimeType: string } {
  let name = resolveRawName(asset);

  const byteSize =
    typeof asset.fileSize === 'number'
      ? asset.fileSize
      : typeof asset.size === 'number'
        ? asset.size
        : undefined;
  if (byteSize !== undefined && byteSize > MAX_ATTACHMENT_BYTES) {
    throw new Error(
      mobileI18n.t('chat:composer.fileTooLarge', {
        defaultValue: 'File "{name}" exceeds the 100MB limit. Please compress it before sending.',
        name,
      }),
    );
  }

  if (isValidMimeType(asset.mimeType)) {
    return { name, mimeType: asset.mimeType.trim() };
  }

  const ext = extractExtension(name) ?? extractExtension(asset.uri);
  if (ext && EXTENSION_MIME_MAP[ext]) {
    return { name, mimeType: EXTENSION_MIME_MAP[ext] };
  }

  if (asset.type === 'video') {
    if (!extractExtension(name)) {
      name = `${name}.mp4`;
    }
    return { name, mimeType: 'video/mp4' };
  }

  if (asset.type === 'image') {
    if (!extractExtension(name)) {
      name = `${name}.jpg`;
    }
    return { name, mimeType: 'image/jpeg' };
  }

  return { name, mimeType: 'application/octet-stream' };
}
