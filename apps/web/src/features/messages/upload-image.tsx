import { useEffect, useRef, useState, type ComponentProps, type MouseEvent, type RefObject } from 'react';
import { AUTH_SERVER_HTTP, desktopAuthFetch } from '../auth/auth-client';
import { isTauriDesktop } from '../../shared/desktop-bridge';

const LOCAL_HTTP_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

export function resolveAttachmentSource(url: string, serverHttp: string): string {
  const trimmed = typeof url === 'string' ? url.trim() : '';
  if (!trimmed || trimmed.startsWith('//') || trimmed.includes('\\')) {
    return '';
  }
  if (trimmed.startsWith('/api/uploads/')) {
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

/**
 * Download an `/api/uploads/...` attachment via authenticated fetch -> same-origin
 * Blob URL so:
 * 1. Cross-origin 302 redirects to signed CDN URLs still honor the `download` filename
 *    instead of opening inline previews for PDF/Markdown/text/media files.
 * 2. Tauri Desktop downloads carry the Bearer token via `desktopAuthFetch` instead of
 *    failing with 401 when WKWebView has no session cookie.
 */
export async function downloadUploadAttachment(url: string, filename?: string): Promise<void> {
  const uploadUrl = appUploadUrl(url);
  if (!uploadUrl) {
    triggerAnchorDownload(url, filename);
    return;
  }
  try {
    const response = await desktopAuthFetch(uploadUrl);
    if (!response.ok) {
      throw new Error(`Attachment download failed (${response.status})`);
    }
    const blob = await response.blob();
    const objectUrl = URL.createObjectURL(blob);
    const fallbackName = (() => {
      try {
        const segment = new URL(uploadUrl).pathname.split('/').pop();
        return segment ? decodeURIComponent(segment) : 'download';
      } catch {
        return 'download';
      }
    })();
    triggerAnchorDownload(objectUrl, filename || fallbackName);
    window.setTimeout(() => URL.revokeObjectURL(objectUrl), 10_000);
  } catch {
    triggerAnchorDownload(uploadUrl, filename, true);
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
  const uploadUrl = appUploadUrl(url);
  if (!uploadUrl) return;
  event.preventDefault();
  void downloadUploadAttachment(uploadUrl, filename);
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
