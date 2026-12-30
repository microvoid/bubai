import { mobileI18n } from '@/i18n';
import {
  resolveAttachmentCapabilities,
  type MessageAttachment,
} from '@bubai/chat-client';
import * as FileSystem from 'expo-file-system';
import * as Sharing from 'expo-sharing';
import { Linking } from 'react-native';

export interface ResolvedMediaSource {
  uri: string;
  headers?: Record<string, string>;
}

const inFlightDownloads = new Map<string, Promise<string>>();

/**
 * Resolve a server-relative or absolute upload URL against `serverUrl`
 * (preserving any reverse-proxy path prefix) and attach Bearer auth only for
 * private `/api/uploads/...` paths on the selected server.
 */
export function resolveUploadSource(
  raw: string | null | undefined,
  serverUrl: string | null | undefined,
  token: string | null,
): ResolvedMediaSource | undefined {
  if (!raw) return undefined;
  try {
    const base = serverUrl?.replace(/\/+$/, '');
    const url =
      raw.startsWith('/api/uploads/') && base
        ? new URL(base + raw)
        : new URL(raw, base ? base + '/' : undefined);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
      return undefined;
    }
    const privateUpload = Boolean(base && url.href.startsWith(base + '/api/uploads/'));
    return {
      uri: url.href,
      headers: privateUpload && token ? { Authorization: 'Bearer ' + token } : undefined,
    };
  } catch {
    return undefined;
  }
}

export function attachmentSource(
  serverUrl: string,
  path: string,
  token: string | null,
): ResolvedMediaSource {
  const resolved = resolveUploadSource(path, serverUrl, token);
  if (!resolved) throw new Error(mobileI18n.t('chat:attachments.invalidLink', 'Invalid attachment link'));
  return resolved;
}

function extractSafeExtension(name?: string, url?: string): string {
  const candidate = name || (url ? url.split('?')[0].split('/').pop() : '') || '';
  const match = candidate.match(/(\.[A-Za-z0-9]{1,12})$/);
  return match ? match[1].toLowerCase() : '';
}

function sanitizeCacheKey(key: string): string {
  return key.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120) || 'attachment';
}

/**
 * Download an attachment to `FileSystem.cacheDirectory` keyed by `attachment.id`
 * and reuse the cached file on subsequent plays/opens. Avoids cross-origin 302
 * signed-URL redirect issues and expired-signature 403s in native media players.
 */
export async function resolveCachedAttachmentUri(
  serverUrl: string,
  attachment: Pick<MessageAttachment, 'id' | 'url'> & { name?: string },
  token: string | null,
): Promise<string> {
  const { uri, headers } = attachmentSource(serverUrl, attachment.url, token);
  const cacheRoot = FileSystem.cacheDirectory;
  if (!cacheRoot) return uri;

  const cacheDir = cacheRoot + 'bubai-media/';
  const filename = sanitizeCacheKey(attachment.id) + extractSafeExtension(attachment.name, attachment.url);
  const target = cacheDir + filename;

  const existing = await FileSystem.getInfoAsync(target);
  if (existing.exists && !existing.isDirectory && (existing.size ?? 0) > 0) {
    return target;
  }

  const inflight = inFlightDownloads.get(target);
  if (inflight) return inflight;

  const downloadPromise = (async () => {
    await FileSystem.makeDirectoryAsync(cacheDir, { intermediates: true });
    const tmp = `${target}.${Date.now()}-${Math.random().toString(36).slice(2, 8)}.tmp`;
    try {
      const result = await FileSystem.downloadAsync(
        uri,
        tmp,
        headers ? { headers } : undefined,
      );
      if (result.status !== 200) {
        throw new Error(
          mobileI18n.t('chat:attachments.downloadFailed', {
            defaultValue: 'Download failed (HTTP {status})',
            status: result.status,
          }),
        );
      }
      await FileSystem.deleteAsync(target, { idempotent: true });
      await FileSystem.moveAsync({ from: tmp, to: target });
      return target;
    } catch (error) {
      await FileSystem.deleteAsync(tmp, { idempotent: true }).catch(() => {});
      throw error;
    } finally {
      inFlightDownloads.delete(target);
    }
  })();

  inFlightDownloads.set(target, downloadPromise);
  return downloadPromise;
}

export function resolveStaticPreviewSource(
  raw: string | null | undefined,
  serverUrl: string | null | undefined,
  token: string | null,
): ResolvedMediaSource | undefined {
  if (!raw) return undefined;
  try {
    const base = serverUrl?.replace(/\/+$/, '');
    const url =
      raw.startsWith('/api/static/') && base
        ? new URL(base + raw)
        : new URL(raw, base ? base + '/' : undefined);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
      return undefined;
    }
    const isPrivateStatic = Boolean(base && url.href.startsWith(base + '/api/static/'));
    return {
      uri: url.href,
      headers: isPrivateStatic && token ? { Authorization: 'Bearer ' + token } : undefined,
    };
  } catch {
    return undefined;
  }
}

export async function exchangeStaticPreviewLink(
  serverUrl: string,
  previewEndpoint: string,
  token: string | null,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const source = resolveStaticPreviewSource(previewEndpoint, serverUrl, token);
  if (!source) {
    throw new Error(mobileI18n.t('chat:attachments.invalidLink', 'Invalid attachment link'));
  }
  const target = new URL(source.uri);
  target.searchParams.set('format', 'json');
  const res = await fetchImpl(target.href, {
    headers: {
      Accept: 'application/json',
      ...(source.headers ?? {}),
    },
  });
  if (!res.ok) {
    throw new Error(
      mobileI18n.t('chat:attachments.downloadFailed', {
        defaultValue: 'Download failed (HTTP {status})',
        status: res.status,
      }),
    );
  }
  const payload = (await res.json()) as { url?: string };
  if (!payload?.url || typeof payload.url !== 'string') {
    throw new Error(mobileI18n.t('chat:attachments.invalidLink', 'Invalid attachment link'));
  }
  const resolved = new URL(payload.url.trim(), source.uri);
  if (!['http:', 'https:'].includes(resolved.protocol)) {
    throw new Error(mobileI18n.t('chat:attachments.invalidLink', 'Invalid attachment link'));
  }
  return resolved.href;
}

export async function openAttachment(
  serverUrl: string,
  attachment: MessageAttachment,
  token: string | null,
) {
  const caps = resolveAttachmentCapabilities(attachment);
  if (caps.kind !== 'file' && caps.previewEndpoint) {
    const ticketUrl = await exchangeStaticPreviewLink(serverUrl, caps.previewEndpoint, token);
    return Linking.openURL(ticketUrl);
  }
  const primaryUrl = caps.uploadUrl ?? attachment.url;
  const { uri, headers } = attachmentSource(serverUrl, primaryUrl, token);
  if (!headers) return Linking.openURL(uri);
  const local = await resolveCachedAttachmentUri(
    serverUrl,
    { ...attachment, url: primaryUrl },
    token,
  );
  await Sharing.shareAsync(local, { mimeType: attachment.mimeType });
}
