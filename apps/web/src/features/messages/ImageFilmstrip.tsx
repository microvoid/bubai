import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
} from 'react';
import { useTranslation } from 'react-i18next';
import { CaretLeftIcon, CaretRightIcon } from '../../design-system/icons/index';
import styles from './Messages.module.css';
import type { UploadedAttachment } from './ProseMirrorComposer';
import { resolveAttachmentSource, useUploadImage } from './upload-image';

const MAX_IMAGE_WIDTH = 360;
const MAX_IMAGE_HEIGHT = 320;
const FILMSTRIP_MIN_RATIO = 0.58;
const FILMSTRIP_MAX_RATIO = 1.85;
const FILMSTRIP_DEFAULT_RATIO = 4 / 3;
const SCROLL_EPSILON_PX = 2;
const MAX_DIMENSION_CACHE_SIZE = 500;

const imageDimensionCache = new Map<string, { width: number; height: number }>();

function rememberImageDimensions(src: string, width: number, height: number): void {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return;
  }
  if (imageDimensionCache.size >= MAX_DIMENSION_CACHE_SIZE && !imageDimensionCache.has(src)) {
    const oldest = imageDimensionCache.keys().next().value;
    if (oldest) imageDimensionCache.delete(oldest);
  }
  imageDimensionCache.set(src, { width, height });
}

function clampFilmstripAspectRatio(width?: number, height?: number): number {
  if (
    !width ||
    !height ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return FILMSTRIP_DEFAULT_RATIO;
  }
  return Math.min(FILMSTRIP_MAX_RATIO, Math.max(FILMSTRIP_MIN_RATIO, width / height));
}

export interface BuzzAttachmentImageProps {
  src: string;
  alt: string;
  variant: 'single' | 'filmstrip';
  intrinsicWidth?: number;
  intrinsicHeight?: number;
  onDimensionsChange?: () => void;
  onClick: () => void;
}

export const BuzzAttachmentImage = memo(function BuzzAttachmentImage({
  src,
  alt,
  variant,
  intrinsicWidth,
  intrinsicHeight,
  onDimensionsChange,
  onClick,
}: BuzzAttachmentImageProps) {
  const { t } = useTranslation(['chat']);
  const imgRef = useRef<HTMLImageElement>(null);
  const image = useUploadImage(src, imgRef);
  const onDimensionsChangeRef = useRef(onDimensionsChange);
  onDimensionsChangeRef.current = onDimensionsChange;

  const intrinsic =
    intrinsicWidth && intrinsicHeight && intrinsicWidth > 0 && intrinsicHeight > 0
      ? { width: intrinsicWidth, height: intrinsicHeight }
      : undefined;
  const [dimensions, setDimensions] = useState<{ width: number; height: number } | undefined>(
    () => imageDimensionCache.get(src) ?? intrinsic,
  );
  const [ready, setReady] = useState(() => imageDimensionCache.has(src));

  const syncFromImage = useCallback(
    (img: HTMLImageElement | null) => {
      if (!img || !img.complete || img.naturalWidth <= 0 || img.naturalHeight <= 0) {
        return;
      }
      const next = { width: img.naturalWidth, height: img.naturalHeight };
      rememberImageDimensions(src, next.width, next.height);
      setDimensions((prev) => {
        if (prev && prev.width === next.width && prev.height === next.height) {
          return prev;
        }
        return next;
      });
      setReady(true);
      onDimensionsChangeRef.current?.();
    },
    [src],
  );

  useLayoutEffect(() => {
    const cached = imageDimensionCache.get(src);
    if (cached) {
      setDimensions(cached);
      setReady(true);
      onDimensionsChangeRef.current?.();
      return;
    }
    setDimensions(
      intrinsicWidth && intrinsicHeight && intrinsicWidth > 0 && intrinsicHeight > 0
        ? { width: intrinsicWidth, height: intrinsicHeight }
        : undefined,
    );
    setReady(false);
    syncFromImage(imgRef.current);
  }, [src, intrinsicWidth, intrinsicHeight, syncFromImage]);

  let style: CSSProperties | undefined;
  if (variant === 'filmstrip') {
    const ratio = clampFilmstripAspectRatio(dimensions?.width, dimensions?.height);
    style = {
      ['--tile-ratio' as string]: ratio.toFixed(4),
    };
  } else if (dimensions) {
    const previewWidth = Math.max(
      1,
      Math.min(
        MAX_IMAGE_WIDTH,
        dimensions.width,
        (MAX_IMAGE_HEIGHT * dimensions.width) / dimensions.height,
      ),
    );
    const previewHeight = Math.max(1, (previewWidth * dimensions.height) / dimensions.width);
    if (Number.isFinite(previewWidth) && Number.isFinite(previewHeight)) {
      style = {
        width: previewWidth,
        aspectRatio: `${previewWidth} / ${previewHeight}`,
      };
    }
  }

  return (
    <button
      type="button"
      className={
        variant === 'filmstrip'
          ? `${styles.attachmentImage} ${styles.filmstripTile}`
          : styles.attachmentImage
      }
      style={style}
      data-media-preview=""
      data-image-ready={ready || undefined}
      aria-label={t('chat:attachment.viewImage', 'View image {name}', { name: alt })}
      onClick={onClick}
    >
      <span className={styles.attachmentImagePixels}>
        {image.failed ? (
          <span className={styles.attachmentImageUnavailable}>
            {t('chat:attachment.imageUnavailable', 'Image unavailable')}
          </span>
        ) : (
          <img
            ref={imgRef}
            src={image.src}
            alt={alt}
            loading="lazy"
            onLoad={(e) => syncFromImage(e.currentTarget)}
          />
        )}
      </span>
      <span className={styles.imageOutline} data-image-outline="" aria-hidden="true" />
    </button>
  );
});

export interface ImageFilmstripProps {
  images: readonly UploadedAttachment[];
  allAttachments: readonly UploadedAttachment[];
  serverHttp: string;
  inThread?: boolean;
  onOpenMedia?: (attachments: readonly UploadedAttachment[], selectedId: string) => void;
}

export const ImageFilmstrip = memo(function ImageFilmstrip({
  images,
  allAttachments,
  serverHttp,
  inThread = false,
  onOpenMedia,
}: ImageFilmstripProps) {
  const { t } = useTranslation(['chat']);
  const trackRef = useRef<HTMLDivElement>(null);
  const [scrollState, setScrollState] = useState({ left: false, right: false });

  const syncScrollState = useCallback(() => {
    const track = trackRef.current;
    if (!track) return;
    const maxScroll = track.scrollWidth - track.clientWidth;
    const nextLeft = track.scrollLeft > SCROLL_EPSILON_PX;
    const nextRight = maxScroll - track.scrollLeft > SCROLL_EPSILON_PX;
    setScrollState((prev) =>
      prev.left === nextLeft && prev.right === nextRight
        ? prev
        : { left: nextLeft, right: nextRight },
    );
  }, []);

  const scheduleSyncScroll = useCallback(() => {
    if (typeof window === 'undefined') return;
    window.requestAnimationFrame(() => {
      syncScrollState();
    });
  }, [syncScrollState]);

  useEffect(() => {
    const track = trackRef.current;
    if (!track) return;
    syncScrollState();
    const rafId = window.requestAnimationFrame(syncScrollState);

    if (typeof ResizeObserver === 'undefined') {
      return () => window.cancelAnimationFrame(rafId);
    }
    const observer = new ResizeObserver(() => {
      syncScrollState();
    });
    observer.observe(track);
    for (const child of Array.from(track.children)) {
      observer.observe(child);
    }
    return () => {
      window.cancelAnimationFrame(rafId);
      observer.disconnect();
    };
  }, [images.length, syncScrollState]);

  const scrollByViewport = useCallback((direction: -1 | 1) => {
    const track = trackRef.current;
    if (!track) return;
    const prefersReducedMotion =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const distance = Math.max(160, Math.round(track.clientWidth * 0.75));
    track.scrollBy({
      left: direction * distance,
      behavior: prefersReducedMotion ? 'auto' : 'smooth',
    });
  }, []);

  const isScrollable = scrollState.left || scrollState.right;
  const imageCountLabel = t(
    'chat:attachment.imageCount',
    '{count, plural, one {# image} other {# images}}',
    { count: images.length },
  );

  return (
    <div
      className={`${styles.imageFilmstrip} ${inThread ? styles.imageFilmstripThread : ''}`}
      data-image-filmstrip=""
      data-image-count={String(images.length)}
      data-scrollable={isScrollable ? '' : undefined}
      data-can-scroll-left={scrollState.left ? '' : undefined}
      data-can-scroll-right={scrollState.right ? '' : undefined}
      role="group"
      aria-label={imageCountLabel}
    >
      <div className={styles.filmstripViewport}>
        <div
          ref={trackRef}
          className={styles.filmstripTrack}
          onScroll={syncScrollState}
        >
          {images.map((att) => {
            const fullUrl = resolveAttachmentSource(att.url, serverHttp);
            return (
              <BuzzAttachmentImage
                key={att.id}
                src={fullUrl}
                alt={att.name}
                variant="filmstrip"
                intrinsicWidth={att.width}
                intrinsicHeight={att.height}
                onDimensionsChange={scheduleSyncScroll}
                onClick={() => onOpenMedia?.(allAttachments, att.id)}
              />
            );
          })}
        </div>

        {scrollState.left && (
          <button
            type="button"
            className={`${styles.filmstripNavBtn} ${styles.filmstripNavPrev}`}
            data-filmstrip-nav="prev"
            aria-label={t('chat:attachment.scrollPrevious', 'Previous images')}
            onClick={() => scrollByViewport(-1)}
          >
            <span className={styles.filmstripNavIcon} aria-hidden="true">
              <CaretLeftIcon size={16} />
            </span>
          </button>
        )}

        {scrollState.right && (
          <button
            type="button"
            className={`${styles.filmstripNavBtn} ${styles.filmstripNavNext}`}
            data-filmstrip-nav="next"
            aria-label={t('chat:attachment.scrollNext', 'Next images')}
            onClick={() => scrollByViewport(1)}
          >
            <span className={styles.filmstripNavIcon} aria-hidden="true">
              <CaretRightIcon size={16} />
            </span>
          </button>
        )}
      </div>

      {(images.length >= 3 || isScrollable) && (
        <div className={styles.filmstripMeta} data-filmstrip-meta="">
          <span className={styles.filmstripCount}>{imageCountLabel}</span>
        </div>
      )}
    </div>
  );
});
