import { useEffect, useRef, useState, type ComponentProps, type RefObject } from 'react';
import { AUTH_SERVER_HTTP, desktopAuthFetch } from '../auth/auth-client';
import { isTauriDesktop } from '../../shared/desktop-bridge';

export function resolveAttachmentSource(url: string, serverHttp: string): string {
  if (/^(?:https?:|data:|blob:|\/\/)/i.test(url)) return url;
  return `${serverHttp}${url}`;
}

// Only the configured server's uploads can receive the desktop session.
function desktopUploadUrl(src: string | undefined): string | undefined {
  if (!src || !isTauriDesktop()) return;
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

export function UploadImage({ src, ...props }: ComponentProps<'img'>) {
  const image = useUploadMedia(typeof src === 'string' ? src : undefined);
  return <img {...props} src={typeof src === 'string' ? image.src : src} />;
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
