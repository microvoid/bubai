import { useEffect, useRef, useState, type ComponentProps, type MouseEvent, type RefObject } from 'react';
import { resolveAttachmentCapabilities } from '@bubai/chat-client';
import { apiFetch, AUTH_SERVER_HTTP, desktopAuthFetch } from '../auth/auth-client';
import { isTauriDesktop } from '../../shared/desktop-bridge';
import type { UploadedAttachment } from './ProseMirrorComposer';

const LOCAL_HTTP_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

function hasUnsafePathSegments(pathname: string): boolean {
  return pathname.split('/').some((seg) => {
    if (!seg) return false;
    try {
      const decoded = decodeURIComponent(seg);
      return decoded === '..' || decoded.includes('\\') || decoded.includes('\0');
    } catch {
      return true;
    }
  });
}

export function resolveAttachmentSource(url: string, serverHttp: string): string {
  const trimmed = typeof url === 'string' ? url.trim() : '';
  if (!trimmed || trimmed.startsWith('//') || trimmed.includes('\\')) {
    return '';
  }
  if (
    trimmed.startsWith('/api/uploads/') ||
    trimmed.startsWith('/api/static/open/') ||
    trimmed.startsWith('/api/static/upload/') ||
    trimmed.startsWith('/api/static/bundle/')
  ) {
    if (hasUnsafePathSegments(trimmed.split(/[?#]/)[0] ?? '')) {
      return '';
    }
    return `${serverHttp.replace(/\/+$/, '')}${trimmed}`;
  }
  if (/^blob:/i.test(trimmed)) {
    return trimmed;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return '';
  }
  const protocol = parsed.protocol.toLowerCase();
  if (protocol === 'https:') {
    return parsed.hostname ? trimmed : '';
  }
  if (protocol === 'http:') {
    if (LOCAL_HTTP_HOSTS.has(parsed.hostname.toLowerCase())) {
      return trimmed;
    }
    try {
      const serverOrigin = new URL(serverHttp).origin;
      if (parsed.origin === serverOrigin) {
        return trimmed;
      }
    } catch {
      // Ignore invalid serverHttp
    }
    return '';
  }
  return '';
}

function appUploadUrl(src: string | undefined): string | undefined {
  if (!src) return;
  try {
    const uploads = new URL(`${AUTH_SERVER_HTTP}/api/uploads/`);
    const url = new URL(src, AUTH_SERVER_HTTP);
    if (url.origin === uploads.origin && url.pathname.startsWith(uploads.pathname)) {
      return url.href;
    }
  } catch {
    // Let the media element handle ordinary or malformed sources.
  }
}

// Only the configured server's uploads can receive the desktop session.
function desktopUploadUrl(src: string | undefined): string | undefined {
  if (!isTauriDesktop()) return;
  return appUploadUrl(src);
}

function triggerAnchorDownload(href: string, filename?: string, newTab = false): void {
  const link = document.createElement('a');
  link.href = href;
  if (filename) link.download = filename;
  if (newTab) {
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
  }
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  link.remove();
}

function appDownloadableUrl(src: string | undefined): string | undefined {
  const upload = appUploadUrl(src);
  if (upload) return upload;
  if (!src) return;
  try {
    const serverOrigin = new URL(AUTH_SERVER_HTTP).origin;
    const url = new URL(src, AUTH_SERVER_HTTP);
    if (
      url.origin === serverOrigin &&
      url.pathname.startsWith('/api/static/bundle/') &&
      url.searchParams.get('format') === 'download'
    ) {
      return url.href;
    }
  } catch {
    // Let the caller handle ordinary or malformed sources.
  }
}

/**
 * Download an `/api/uploads/...` or `/api/static/bundle/:id?format=download` attachment via
 * authenticated fetch -> same-origin Blob URL so:
 * 1. Cross-origin 302 redirects to signed CDN URLs still honor the `download` filename
 *    instead of opening inline previews for PDF/Markdown/text/media files.
 * 2. Tauri Desktop downloads carry the Bearer token via `desktopAuthFetch` instead of
 *    failing with 401 when WKWebView has no session cookie.
 */
export async function downloadUploadAttachment(url: string, filename?: string): Promise<void> {
  const targetUrl = appDownloadableUrl(url);
  if (!targetUrl) {
    triggerAnchorDownload(url, filename);
    return;
  }
  try {
    const response = await desktopAuthFetch(targetUrl);
    if (!response.ok) {
      throw new Error(`Attachment download failed (${response.status})`);
    }
    const blob = await response.blob();
    const objectUrl = URL.createObjectURL(blob);
    const fallbackName = (() => {
      try {
        const segment = new URL(targetUrl).pathname.split('/').pop();
        return segment ? decodeURIComponent(segment) : 'download';
      } catch {
        return 'download';
      }
    })();
    triggerAnchorDownload(objectUrl, filename || fallbackName);
    window.setTimeout(() => URL.revokeObjectURL(objectUrl), 10_000);
  } catch {
    triggerAnchorDownload(targetUrl, filename, true);
  }
}

export function handleAttachmentDownloadClick(
  event: MouseEvent<HTMLAnchorElement>,
  url: string | undefined,
  filename?: string,
): void {
  if (!url) return;
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) {
    return;
  }
  const targetUrl = appDownloadableUrl(url);
  if (!targetUrl) return;
  event.preventDefault();
  void downloadUploadAttachment(targetUrl, filename);
}

export class StaticPreviewHttpError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(status: number, message: string, code?: string) {
    super(message);
    this.name = 'StaticPreviewHttpError';
    this.status = status;
    this.code = code;
  }
}

export interface StaticPreviewExchangeResult {
  url: string;
  isolated: boolean;
  expiresInSec?: number;
}

export function extractUploadStoredName(url: string | undefined, serverHttp: string): string | null {
  if (!url) return null;
  const trimmed = url.trim();
  const extractLastSegment = (uploadSubPath: string): string | null => {
    const clean = uploadSubPath.split(/[?#]/)[0] || '';
    if (!clean || hasUnsafePathSegments(clean)) return null;
    const parts = clean.split('/').filter(Boolean);
    const last = parts.at(-1) || '';
    if (!last || last === '.' || last === '..') return null;
    try {
      return decodeURIComponent(last);
    } catch {
      return last;
    }
  };
  if (trimmed.startsWith('/api/uploads/')) {
    return extractLastSegment(trimmed.slice('/api/uploads/'.length));
  }
  try {
    const parsed = new URL(trimmed);
    const serverOrigin = serverHttp
      ? new URL(serverHttp).origin
      : typeof window !== 'undefined'
        ? window.location.origin
        : '';
    if (serverOrigin && parsed.origin === serverOrigin && parsed.pathname.startsWith('/api/uploads/')) {
      return extractLastSegment(parsed.pathname.slice('/api/uploads/'.length));
    }
  } catch {
    return null;
  }
  return null;
}

export function resolveStaticOpenEndpoint(
  attachment: Pick<
    UploadedAttachment,
    'kind' | 'url' | 'downloadUrl' | 'previewUrl' | 'previewKind' | 'staticMeta'
  >,
  serverHttp: string,
): string | null {
  const base = serverHttp.replace(/\/+$/, '');
  const caps = resolveAttachmentCapabilities(attachment);
  if (caps.previewEndpoint) {
    const resolved = resolveAttachmentSource(caps.previewEndpoint, serverHttp);
    if (resolved) return resolved;
  }
  const storedName = extractUploadStoredName(attachment.downloadUrl ?? attachment.url, serverHttp);
  if (storedName) {
    return `${base}/api/static/upload/${encodeURIComponent(storedName)}`;
  }
  return null;
}

export function appendQueryParam(rawUrl: string, key: string, value: string): string {
  try {
    const parsed = new URL(rawUrl, typeof window !== 'undefined' ? window.location.origin : 'http://localhost');
    parsed.searchParams.set(key, value);
    return parsed.href;
  } catch {
    const sep = rawUrl.includes('?') ? '&' : '?';
    return `${rawUrl}${sep}${encodeURIComponent(key)}=${encodeURIComponent(value)}`;
  }
}

export async function exchangeStaticPreviewUrl(
  openEndpoint: string,
  signal?: AbortSignal,
  options?: { embed?: boolean },
): Promise<StaticPreviewExchangeResult> {
  let target = appendQueryParam(openEndpoint, 'format', 'json');
  if (options?.embed) {
    target = appendQueryParam(target, 'embed', '1');
  }
  const res = await apiFetch(target, { signal });
  if (!res.ok) {
    let code: string | undefined;
    let message = `Request failed (${res.status})`;
    try {
      const payload = (await res.json()) as { code?: string; message?: string | string[]; error?: string };
      if (typeof payload.code === 'string') code = payload.code;
      if (typeof payload.message === 'string') message = payload.message;
      else if (Array.isArray(payload.message)) message = payload.message.join(', ');
      else if (typeof payload.error === 'string') message = payload.error;
    } catch {
      // Non-JSON error body
    }
    throw new StaticPreviewHttpError(res.status, message, code);
  }
  const data = (await res.json()) as {
    url?: string;
    isolated?: boolean;
    expiresInSec?: number;
  };
  if (!data.url) {
    throw new StaticPreviewHttpError(500, 'Preview endpoint did not return a URL');
  }
  let resolvedUrl = data.url.trim();
  try {
    const fallbackOrigin =
      typeof window !== 'undefined' ? window.location.origin : 'http://localhost';
    const baseForPreview = new URL(openEndpoint, fallbackOrigin);
    const parsed = new URL(resolvedUrl, baseForPreview);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new StaticPreviewHttpError(500, 'Preview endpoint returned an unsafe URL');
    }
    resolvedUrl = parsed.href;
  } catch (err) {
    if (err instanceof StaticPreviewHttpError) throw err;
    throw new StaticPreviewHttpError(500, 'Preview endpoint returned an invalid URL');
  }
  return {
    url: resolvedUrl,
    isolated: Boolean(data.isolated),
    expiresInSec: data.expiresInSec,
  };
}

export async function openStaticPreviewInNewTab(
  attachment: Pick<UploadedAttachment, 'url' | 'previewUrl'>,
  serverHttp: string,
): Promise<boolean> {
  const openEndpoint = resolveStaticOpenEndpoint(attachment, serverHttp);
  const fallbackUrl = resolveAttachmentSource(attachment.url, serverHttp);
  const targetEndpoint = openEndpoint || fallbackUrl;
  if (!targetEndpoint) return false;

  const pendingWindow = typeof window !== 'undefined' ? window.open('about:blank', '_blank') : null;
  if (pendingWindow) {
    try {
      pendingWindow.opener = null;
    } catch {
      // Ignore cross-context opener protection
    }
  }

  try {
    const finalUrl = openEndpoint
      ? (await exchangeStaticPreviewUrl(openEndpoint)).url
      : targetEndpoint;
    if (pendingWindow && !pendingWindow.closed) {
      pendingWindow.location.replace(finalUrl);
    } else if (typeof window !== 'undefined') {
      window.open(finalUrl, '_blank', 'noopener,noreferrer');
    }
    return true;
  } catch {
    if (pendingWindow && !pendingWindow.closed) {
      pendingWindow.close();
    }
    return false;
  }
}

export function useUploadMedia(src: string | undefined, lazyTarget?: RefObject<HTMLElement | null>) {
  const url = desktopUploadUrl(src);
  const [loaded, setLoaded] = useState<{ url: string; objectUrl?: string }>();

  useEffect(() => {
    setLoaded(undefined);
    if (!url) return;
    const controller = new AbortController();
    let objectUrl: string | undefined;
    async function load(uploadUrl: string) {
      try {
        const response = await desktopAuthFetch(uploadUrl, { signal: controller.signal });
        if (!response.ok) throw new Error(`Media request failed (${response.status})`);
        const bytes = await response.blob();
        if (controller.signal.aborted) return;
        objectUrl = URL.createObjectURL(bytes);
        setLoaded({ url: uploadUrl, objectUrl });
      } catch {
        if (!controller.signal.aborted) setLoaded({ url: uploadUrl });
      }
    }
    // A blob URL is assigned only after fetching, so native lazy loading
    // cannot defer the authenticated request itself.
    let observer: IntersectionObserver | undefined;
    if (lazyTarget?.current && typeof IntersectionObserver !== 'undefined') {
      observer = new IntersectionObserver(entries => {
        if (!entries.some(entry => entry.isIntersecting) || controller.signal.aborted) return;
        observer?.disconnect();
        void load(url);
      }, { rootMargin: '320px' });
      observer.observe(lazyTarget.current);
    } else {
      void load(url);
    }
    return () => {
      observer?.disconnect();
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [url, lazyTarget]);

  if (!url) return { src, failed: false };
  const current = loaded?.url === url ? loaded : undefined;
  return { src: current?.objectUrl, failed: !!current && !current.objectUrl };
}

export const useUploadImage = useUploadMedia;

export function UploadImage({
  src,
  serverHttp = AUTH_SERVER_HTTP,
  ...props
}: ComponentProps<'img'> & { serverHttp?: string }) {
  const normalizedSrc =
    typeof src === 'string' && src.startsWith('/api/uploads/')
      ? resolveAttachmentSource(src, serverHttp)
      : src;
  const image = useUploadMedia(typeof normalizedSrc === 'string' ? normalizedSrc : undefined);
  return <img {...props} src={typeof normalizedSrc === 'string' ? image.src : normalizedSrc} />;
}

export function UploadVideo({ src, lazy = false, ...props }: ComponentProps<'video'> & { lazy?: boolean }) {
  const ref = useRef<HTMLVideoElement>(null);
  const media = useUploadMedia(typeof src === 'string' ? src : undefined, lazy ? ref : undefined);
  return <video {...props} ref={ref} src={typeof src === 'string' ? media.src : src} />;
}

export function UploadAudio({ src, lazy = false, ...props }: ComponentProps<'audio'> & { lazy?: boolean }) {
  const ref = useRef<HTMLAudioElement>(null);
  const media = useUploadMedia(typeof src === 'string' ? src : undefined, lazy ? ref : undefined);
  return <audio {...props} ref={ref} src={typeof src === 'string' ? media.src : src} />;
}
