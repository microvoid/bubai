/**
 * In-app media viewer ported from references/buzz-app/src/features/messages/MediaAttachment.tsx
 * (MediaViewer) and ImageReviewStage.tsx (zoom/pan/gallery navigation/download),
 * enhanced with Magic UI HeroVideoDialog motion/react spring presentation.
 */
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { AnimatePresence, motion, useIsPresent, useReducedMotion } from 'motion/react';
import {
  ArrowsInIcon,
  ArrowsOutIcon,
  CaretLeftIcon,
  CaretRightIcon,
  DownloadIcon,
  HeadphonesIcon,
  MinusIcon,
  PlusIcon,
  XIcon,
} from '../../design-system/icons/index';
import { Button } from '../../design-system/ui/Button';
import { IconButton } from '../../design-system/ui/IconButton';
import { PanelHeader, PanelHeaderLabel } from '../../design-system/ui/PanelHeader';
import styles from './Messages.module.css';
import type { UploadedAttachment } from './ProseMirrorComposer';
import { MIN_ZOOM, useImageViewport } from './use-image-viewport';
import { useModalBoundary } from './useModalBoundary';
import {
  handleAttachmentDownloadClick,
  resolveAttachmentSource,
  UploadAudio,
  UploadVideo,
  useUploadImage,
} from './upload-image';

const ZOOM_STEP = 0.25;
const ZOOM_PRESETS = [0.5, 1, 1.5, 2];
const CLICK_SLOP = 4;

export interface MediaViewerSelection {
  attachments: readonly UploadedAttachment[];
  selectedId: string;
}

export function BuzzMediaViewer({
  selection,
  serverHttp,
  onSelectId,
  onClose,
}: {
  selection: MediaViewerSelection | null;
  serverHttp: string;
  onSelectId: (id: string) => void;
  onClose: () => void;
}) {
  if (typeof document === 'undefined') return null;
  return createPortal(
    <AnimatePresence>
      {selection && (
        <BuzzMediaViewerOverlay
          key="buzz-media-viewer"
          selection={selection}
          serverHttp={serverHttp}
          onSelectId={onSelectId}
          onClose={onClose}
        />
      )}
    </AnimatePresence>,
    document.body,
  );
}

function BuzzMediaViewerOverlay({
  selection,
  serverHttp,
  onSelectId,
  onClose,
}: {
  selection: MediaViewerSelection;
  serverHttp: string;
  onSelectId: (id: string) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const backdrop = useRef<HTMLDivElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const isPresent = useIsPresent();
  const prefersReducedMotion = Boolean(useReducedMotion());
  const [expanded, setExpanded] = useState(false);
  useModalBoundary(backdrop, closeButton, onClose, undefined, isPresent);

  const mediaItems = selection.attachments.filter(
    (a) =>
      a.mimeType.startsWith('image/') ||
      a.mimeType.startsWith('video/') ||
      a.mimeType.startsWith('audio/'),
  );
  const selectedIndex = Math.max(
    0,
    mediaItems.findIndex((a) => a.id === selection.selectedId),
  );
  const selected = mediaItems[selectedIndex] ?? mediaItems[0];
  const source = selected ? resolveAttachmentSource(selected.url, serverHttp) : undefined;
  const isVideo = Boolean(selected?.mimeType.startsWith('video/'));
  const isAudio = Boolean(selected?.mimeType.startsWith('audio/'));
  const title =
    selected?.name ||
    (isVideo ? 'Video attachment' : isAudio ? 'Audio attachment' : 'Image attachment');

  const chooseMedia = useCallback(
    (index: number) => {
      const item = mediaItems[index];
      if (!item || item.id === selected?.id) return;
      onSelectId(item.id);
    },
    [mediaItems, selected?.id, onSelectId],
  );

  useEffect(() => {
    if (!isPresent) return;
    const keydown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey
      ) {
        return;
      }
      const activeTag = document.activeElement?.tagName;
      if (
        activeTag === 'INPUT' ||
        activeTag === 'TEXTAREA' ||
        activeTag === 'SELECT'
      ) {
        return;
      }
      if (event.key === 'f' || event.key === 'F') {
        event.preventDefault();
        setExpanded((prev) => !prev);
        return;
      }
      if (
        mediaItems.length < 2 ||
        (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') ||
        activeTag === 'VIDEO' ||
        activeTag === 'AUDIO'
      ) {
        return;
      }
      event.preventDefault();
      chooseMedia(selectedIndex + (event.key === 'ArrowRight' ? 1 : -1));
    };
    document.addEventListener('keydown', keydown);
    return () => document.removeEventListener('keydown', keydown);
  }, [isPresent, mediaItems.length, selectedIndex, chooseMedia]);

  const expandLabel = expanded
    ? t('chat:lightbox.exitFullPage', 'Exit full page')
    : t('chat:lightbox.expandFullPage', 'Expand to full page');

  const downloadLabel = isVideo
    ? 'Download video'
    : isAudio
      ? 'Download audio'
      : 'Download image';

  const gallerySwitcher = mediaItems.length > 1 && (
    <div className={styles.mediaViewerGalleryBar}>
      <div className={styles.imageReviewSwitcher}>
        <IconButton
          size="sm"
          type="button"
          aria-label="Previous media"
          disabled={selectedIndex === 0}
          onClick={() => chooseMedia(selectedIndex - 1)}
          icon={<CaretLeftIcon size={18} aria-hidden="true" />}
        />
        <span aria-live="polite" aria-atomic="true">
          {selectedIndex + 1} / {mediaItems.length}
        </span>
        <IconButton
          size="sm"
          type="button"
          aria-label="Next media"
          disabled={selectedIndex === mediaItems.length - 1}
          onClick={() => chooseMedia(selectedIndex + 1)}
          icon={<CaretRightIcon size={18} aria-hidden="true" />}
        />
      </div>
    </div>
  );

  return (
    <motion.div
      ref={backdrop}
      className={styles.mediaViewerBackdrop}
      data-expanded={expanded ? 'true' : undefined}
      role="presentation"
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={{
        duration: prefersReducedMotion ? 0.08 : 0.2,
        ease: [0.16, 1, 0.3, 1],
      }}
      style={!isPresent ? { pointerEvents: 'none' } : undefined}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <motion.section
        className={`${styles.mediaViewer} dark`}
        data-color-mode="dark"
        data-expanded={expanded ? 'true' : undefined}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        initial={prefersReducedMotion ? { opacity: 0 } : { scale: 0.88, opacity: 0 }}
        animate={prefersReducedMotion ? { opacity: 1 } : { scale: 1, opacity: 1 }}
        exit={prefersReducedMotion ? { opacity: 0 } : { scale: 0.92, opacity: 0 }}
        transition={
          prefersReducedMotion
            ? { duration: 0.08 }
            : { type: 'spring', damping: 30, stiffness: 320 }
        }
      >
        <div className={styles.mediaViewerHeading}>
          <PanelHeader
            title={<PanelHeaderLabel title={title} />}
            actions={
              <div className={styles.mediaViewerHeaderActions}>
                {(isVideo || isAudio) && selected && source && (
                  <IconButton
                    nativeButton={false}
                    role="link"
                    render={
                      <a
                        href={source}
                        download={selected.name}
                        onClick={(e) => handleAttachmentDownloadClick(e, source, selected.name)}
                      />
                    }
                    size="compact"
                    aria-label={downloadLabel}
                    title={downloadLabel}
                    icon={<DownloadIcon size={17} aria-hidden="true" />}
                  />
                )}
                <span className={styles.mediaViewerExpandBtn}>
                  <IconButton
                    size="compact"
                    type="button"
                    data-media-viewer-expand=""
                    aria-label={expandLabel}
                    aria-pressed={expanded}
                    title={expandLabel}
                    onClick={() => setExpanded((prev) => !prev)}
                    icon={
                      expanded ? (
                        <ArrowsInIcon size={18} aria-hidden="true" />
                      ) : (
                        <ArrowsOutIcon size={18} aria-hidden="true" />
                      )
                    }
                  />
                </span>
                <IconButton
                  size="compact"
                  ref={closeButton}
                  type="button"
                  aria-label="Close fullscreen viewer"
                  onClick={onClose}
                  icon={<XIcon size={20} aria-hidden="true" />}
                />
              </div>
            }
          />
        </div>

        {!selected || !source ? (
          <p className={styles.mediaReviewUnavailable} role="status">
            Media unavailable
          </p>
        ) : isVideo ? (
          <div className={styles.mediaViewerVideoStage}>
            <div className={styles.mediaViewerVideoFrame}>
              <UploadVideo
                key={selected.id}
                className={styles.mediaViewerVideo}
                src={source}
                controls
                autoPlay={!prefersReducedMotion}
                playsInline
              />
            </div>
            {gallerySwitcher}
          </div>
        ) : isAudio ? (
          <div className={styles.mediaViewerAudioStage}>
            <div className={styles.mediaViewerAudioCard}>
              <span className={styles.mediaViewerAudioIcon} aria-hidden="true">
                <HeadphonesIcon size={24} />
              </span>
              <span className={styles.mediaViewerAudioTitle} title={title}>
                {title}
              </span>
              <UploadAudio
                key={selected.id}
                src={source}
                controls
                autoPlay={!prefersReducedMotion}
                className={styles.mediaViewerAudioPlayer}
              />
            </div>
            {gallerySwitcher}
          </div>
        ) : (
          <BuzzImageStage
            totalCount={mediaItems.length}
            selectedIndex={selectedIndex}
            selected={selected}
            serverHttp={serverHttp}
            onChooseIndex={chooseMedia}
          />
        )}
      </motion.section>
    </motion.div>
  );
}

function BuzzImageStage({
  totalCount,
  selectedIndex,
  selected,
  serverHttp,
  onChooseIndex,
}: {
  totalCount: number;
  selectedIndex: number;
  selected: UploadedAttachment;
  serverHttp: string;
  onChooseIndex: (index: number) => void;
}) {
  const stage = useRef<HTMLDivElement>(null);
  const image = useRef<HTMLImageElement>(null);
  const previousButton = useRef<HTMLButtonElement>(null);
  const nextButton = useRef<HTMLButtonElement>(null);
  const zoomHint = useId();
  const [dragging, setDragging] = useState(false);

  const press = useRef<
    | {
        pointer: number;
        origin: { x: number; y: number };
        offset: { x: number; y: number };
        panning: boolean;
        click: boolean;
      }
    | undefined
  >(undefined);

  const { src: source, failed } = useUploadImage(resolveAttachmentSource(selected.url, serverHttp));
  const { zoom, offset, maxZoom, zoomTo, toggleZoomAt, panTo, constrain } =
    useImageViewport(stage, image, source);
  const pannable = zoom > 1;
  const nextZoom = ZOOM_PRESETS.find((preset) => preset > zoom) ?? MIN_ZOOM;

  const choose = useCallback(
    (index: number) => {
      if (index < 0 || index >= totalCount || index === selectedIndex) return;
      zoomTo(1);
      onChooseIndex(index);
    },
    [totalCount, selectedIndex, zoomTo, onChooseIndex],
  );

  useEffect(() => {
    zoomTo(1);
  }, [selected.id, zoomTo]);

  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
      const activeTag = document.activeElement?.tagName;
      if (activeTag === 'INPUT' || activeTag === 'TEXTAREA' || activeTag === 'SELECT') return;
      if (event.key === '+' || event.key === '=') {
        event.preventDefault();
        zoomTo(zoom + ZOOM_STEP);
      } else if (event.key === '-' || event.key === '_') {
        event.preventDefault();
        zoomTo(zoom - ZOOM_STEP);
      } else if (event.key === '0') {
        event.preventDefault();
        zoomTo(1);
      }
    };
    document.addEventListener('keydown', keydown);
    return () => document.removeEventListener('keydown', keydown);
  }, [zoom, zoomTo]);

  return (
    <div
      ref={stage}
      role="group"
      aria-label="Image gallery"
      tabIndex={-1}
      data-controls-revealed=""
      data-review-zoomed={zoom !== 1 || undefined}
      className={`${styles.imageReviewStage} ${pannable ? styles.imageReviewPannable : ''} ${dragging ? styles.imageReviewDragging : ''}`}
      style={{ background: 'var(--bg-media-canvas)' }}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        press.current = {
          pointer: event.pointerId,
          origin: { x: event.clientX, y: event.clientY },
          offset,
          panning: pannable,
          click: event.isPrimary && event.target === image.current,
        };
        event.currentTarget.setPointerCapture(event.pointerId);
        setDragging(pannable);
      }}
      onPointerMove={(event) => {
        const active = press.current;
        if (!active || active.pointer !== event.pointerId) return;
        const dx = event.clientX - active.origin.x;
        const dy = event.clientY - active.origin.y;
        if (Math.hypot(dx, dy) > CLICK_SLOP) active.click = false;
        if (active.panning) {
          panTo({ x: active.offset.x + dx, y: active.offset.y + dy });
        }
      }}
      onPointerUp={(event) => {
        const active = press.current;
        if (active?.pointer !== event.pointerId) return;
        press.current = undefined;
        setDragging(false);
        event.currentTarget.releasePointerCapture(event.pointerId);
        if (active.click) toggleZoomAt(event.clientX, event.clientY);
      }}
      onPointerCancel={() => {
        press.current = undefined;
        setDragging(false);
      }}
    >
      {failed ? (
        <p className={styles.mediaReviewUnavailable} role="status">
          Image unavailable
        </p>
      ) : (
        <img
          ref={image}
          data-review-media=""
          src={source}
          alt={selected.name}
          aria-describedby={zoomHint}
          draggable={false}
          onLoad={constrain}
          style={{
            transform:
              zoom === 1
                ? 'none'
                : `translate(${offset.x}px, ${offset.y}px) scale(${zoom})`,
          }}
        />
      )}
      <p id={zoomHint} className="sr-only">
        Click the image to zoom, or press plus, minus, and zero.
      </p>
      <div
        className={styles.imageReviewToolbar}
        data-image-controls=""
        onPointerDown={(event) => event.stopPropagation()}
      >
        {totalCount > 1 && (
          <>
            <div className={styles.imageReviewSwitcher}>
              <IconButton
                size="sm"
                type="button"
                ref={previousButton}
                aria-label="Previous image"
                disabled={selectedIndex === 0}
                onClick={() => choose(selectedIndex - 1)}
                icon={<CaretLeftIcon size={18} aria-hidden="true" />}
              />
              <span aria-live="polite" aria-atomic="true">
                {selectedIndex + 1} / {totalCount}
              </span>
              <IconButton
                size="sm"
                type="button"
                ref={nextButton}
                aria-label="Next image"
                disabled={selectedIndex === totalCount - 1}
                onClick={() => choose(selectedIndex + 1)}
                icon={<CaretRightIcon size={18} aria-hidden="true" />}
              />
            </div>
            <span className={styles.imageReviewDockDivider} aria-hidden="true" />
          </>
        )}
        <div className={styles.imageReviewZoom}>
          <IconButton
            size="sm"
            type="button"
            aria-label="Zoom out"
            disabled={zoom <= MIN_ZOOM}
            onClick={() => zoomTo(zoom - ZOOM_STEP)}
            icon={<MinusIcon size={16} aria-hidden="true" />}
          />
          <Button
            variant="ghost"
            size="sm"
            type="button"
            aria-label={`Image zoom: ${Math.round(zoom * 100)}%. Zoom to ${nextZoom * 100}%`}
            onClick={() => zoomTo(nextZoom)}
          >
            {Math.round(zoom * 100)}%
          </Button>
          <IconButton
            size="sm"
            type="button"
            aria-label="Zoom in"
            disabled={zoom >= maxZoom}
            onClick={() => zoomTo(zoom + ZOOM_STEP)}
            icon={<PlusIcon size={16} aria-hidden="true" />}
          />
        </div>
        <span className={styles.imageReviewDockDivider} aria-hidden="true" />
        <IconButton
          nativeButton={false}
          role="link"
          render={
            <a
              href={source}
              download={selected.name}
              onClick={(e) => handleAttachmentDownloadClick(e, source, selected.name)}
            />
          }
          disabled={!source}
          size="sm"
          aria-label="Download image"
          title="Download image"
          icon={<DownloadIcon size={17} />}
        />
      </div>
    </div>
  );
}
