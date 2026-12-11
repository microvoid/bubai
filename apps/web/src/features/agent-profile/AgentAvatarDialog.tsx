import {
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { useTranslation } from 'react-i18next';
import { Avatar } from '../../design-system/ui/Avatar';
import { Button } from '../../design-system/ui/Button';
import { Dialog } from '../../design-system/ui/Dialog';
import { Field } from '../../design-system/ui/Field';
import { Input } from '../../design-system/ui/Input';
import { Slider } from '../../design-system/ui/Slider';
import { Tabs } from '../../design-system/ui/Tabs';
import { ImageIcon, SmileyIcon } from '../../design-system/icons';
import { ProfileBackdrop } from './ProfileBackdrop';
import styles from './AgentProfilePanel.module.css';
import type { AgentDetail } from './types';

// Buzz official avatar palette (from buzz-app AgentAvatarPicker.tsx)
const AVATAR_BACKGROUNDS = [
  '#F43F5E',
  '#EC4899',
  '#D946EF',
  '#8E4EC6',
  '#6366F1',
  '#0090FF',
  '#0EA5E9',
  '#06B6D4',
  '#14B8A6',
  '#30A46C',
  '#22C55E',
  '#84CC16',
  '#F59E0B',
  '#F97316',
  '#EA580C',
  '#EF4444',
  '#FBBF24',
  '#334155',
  '#18181B',
] as const;

const QUICK_EMOJIS = [
  '🤖',
  '🦊',
  '⚡',
  '✨',
  '🧠',
  '🚀',
  '🐝',
  '🦉',
  '🐙',
  '🔮',
  '🛠️',
  '🎯',
] as const;

function renderEmojiAvatarDataUrl(emoji: string, bg: string): string {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 256;
  const ctx = canvas.getContext('2d');
  if (!ctx) return '';
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, 256, 256);
  ctx.font =
    '120px "Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(emoji, 128, 136);
  return canvas.toDataURL('image/png');
}

async function renderCroppedImageDataUrl(
  src: string,
  zoom: number,
  panX: number,
  panY: number,
): Promise<string> {
  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.crossOrigin = 'anonymous';
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error('Could not decode image'));
    el.src = src;
  });
  const size = 256;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) return src;

  const naturalMin = Math.min(img.naturalWidth, img.naturalHeight) || 1;
  const baseScale = size / naturalMin;
  const drawW = img.naturalWidth * baseScale * zoom;
  const drawH = img.naturalHeight * baseScale * zoom;
  const offsetX = (size - drawW) / 2 + panX * size;
  const offsetY = (size - drawH) / 2 + panY * size;
  ctx.drawImage(img, offsetX, offsetY, drawW, drawH);
  return canvas.toDataURL('image/png');
}

async function dataUrlToPngFile(dataUrl: string, filename: string): Promise<File> {
  const res = await fetch(dataUrl);
  const blob = await res.blob();
  return new File([blob], filename, { type: 'image/png' });
}

type AvatarMode = 'emoji' | 'image';

export function AgentAvatarDialog({
  open,
  agent,
  saving,
  serverHttp,
  onUploadFile,
  onOpenChange,
  onSave,
}: {
  open: boolean;
  agent: AgentDetail;
  saving: boolean;
  serverHttp?: string;
  onUploadFile?: (file: File) => Promise<{ url?: string } | null>;
  onOpenChange: (open: boolean) => void;
  onSave: (avatarUrl: string | null) => Promise<void>;
}) {
  const { t } = useTranslation(['common']);
  const [mode, setMode] = useState<AvatarMode>('image');
  const [avatarUrl, setAvatarUrl] = useState(agent.avatarUrl);
  const [localCropSrc, setLocalCropSrc] = useState<string | null>(null);
  const [cropZoom, setCropZoom] = useState(1);
  const [cropPan, setCropPan] = useState({ x: 0, y: 0 });
  const [emoji, setEmoji] = useState<string>('🤖');
  const [bgColor, setBgColor] = useState<string>(AVATAR_BACKGROUNDS[5]);
  const [emojiPreview, setEmojiPreview] = useState<string>('');
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const dragStartRef = useRef<{
    clientX: number;
    clientY: number;
    panX: number;
    panY: number;
  } | null>(null);

  useEffect(() => {
    if (!open) return;
    setAvatarUrl(agent.avatarUrl);
    setLocalCropSrc(null);
    setCropZoom(1);
    setCropPan({ x: 0, y: 0 });
    setMode(agent.avatarUrl ? 'image' : 'emoji');
    setUploading(false);
    setError(null);
  }, [open, agent.id, agent.avatarUrl]);

  useEffect(() => {
    if (!open) return;
    setEmojiPreview(renderEmojiAvatarDataUrl(emoji.trim() || '🤖', bgColor));
  }, [open, emoji, bgColor]);

  const trimmed = avatarUrl.trim();
  const previewSrc =
    mode === 'emoji' ? emojiPreview : localCropSrc || trimmed || undefined;
  const dirty =
    mode === 'emoji'
      ? Boolean(emojiPreview)
      : Boolean(localCropSrc) || trimmed !== agent.avatarUrl.trim();
  const busy = saving || uploading;

  const clampPan = (val: number, zoom: number) => {
    const maxOffset = Math.max(0, (zoom - 1) / 2);
    return Math.max(-maxOffset, Math.min(maxOffset, val));
  };

  const handleZoomChange = (nextZoom: number) => {
    const clamped = Math.max(1, Math.min(3, nextZoom));
    setCropZoom(clamped);
    setCropPan((prev) => ({
      x: clampPan(prev.x, clamped),
      y: clampPan(prev.y, clamped),
    }));
  };

  const handleCropPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!localCropSrc || mode !== 'image') return;
    event.currentTarget.setPointerCapture(event.pointerId);
    dragStartRef.current = {
      clientX: event.clientX,
      clientY: event.clientY,
      panX: cropPan.x,
      panY: cropPan.y,
    };
  };

  const handleCropPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const start = dragStartRef.current;
    if (!start) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const scale = rect.width || 104;
    const dx = (event.clientX - start.clientX) / scale;
    const dy = (event.clientY - start.clientY) / scale;
    setCropPan({
      x: clampPan(start.panX + dx, cropZoom),
      y: clampPan(start.panY + dy, cropZoom),
    });
  };

  const handleCropPointerUp = () => {
    dragStartRef.current = null;
  };

  const handleCropKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!localCropSrc || mode !== 'image') return;
    const step = event.shiftKey ? 0.1 : 0.05;
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      setCropPan((prev) => ({ x: clampPan(prev.x - step, cropZoom), y: prev.y }));
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      setCropPan((prev) => ({ x: clampPan(prev.x + step, cropZoom), y: prev.y }));
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setCropPan((prev) => ({ x: prev.x, y: clampPan(prev.y - step, cropZoom) }));
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      setCropPan((prev) => ({ x: prev.x, y: clampPan(prev.y + step, cropZoom) }));
    } else if (event.key === 'Home' || event.key === '0') {
      event.preventDefault();
      setCropPan({ x: 0, y: 0 });
    }
  };

  const uploadAndResolve = async (file: File): Promise<string | null> => {
    if (!onUploadFile) return null;
    setUploading(true);
    try {
      const uploaded = await onUploadFile(file);
      if (!uploaded?.url) {
        setError('Upload failed. Please try again.');
        return null;
      }
      return uploaded.url.startsWith('http://') ||
        uploaded.url.startsWith('https://') ||
        uploaded.url.startsWith('data:')
        ? uploaded.url
        : `${serverHttp || ''}${uploaded.url}`;
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Upload failed.');
      return null;
    } finally {
      setUploading(false);
    }
  };

  const handleFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    if (!file.type.startsWith('image/')) {
      setError('Please choose an image file.');
      return;
    }
    if (file.size > 5 * 1024 * 1024) {
      setError('Image must be 5 MB or smaller.');
      return;
    }
    setError(null);
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        setLocalCropSrc(reader.result);
        setCropZoom(1);
        setCropPan({ x: 0, y: 0 });
        setMode('image');
      }
    };
    reader.onerror = () => setError('Could not read image file.');
    reader.readAsDataURL(file);
  };

  const handleSubmit = async () => {
    setError(null);
    try {
      if (mode === 'emoji') {
        if (!emojiPreview) return;
        let finalUrl = emojiPreview;
        if (onUploadFile) {
          const file = await dataUrlToPngFile(
            emojiPreview,
            `${agent.id}-avatar.png`,
          );
          const uploaded = await uploadAndResolve(file);
          if (!uploaded) return;
          finalUrl = uploaded;
        }
        await onSave(finalUrl);
        onOpenChange(false);
        return;
      }
      if (localCropSrc) {
        const cropped = await renderCroppedImageDataUrl(
          localCropSrc,
          cropZoom,
          cropPan.x,
          cropPan.y,
        );
        let finalUrl = cropped;
        if (onUploadFile) {
          const file = await dataUrlToPngFile(
            cropped,
            `${agent.id}-avatar.png`,
          );
          const uploaded = await uploadAndResolve(file);
          if (!uploaded) return;
          finalUrl = uploaded;
        }
        await onSave(finalUrl);
        onOpenChange(false);
        return;
      }
      await onSave(trimmed || null);
      onOpenChange(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update avatar');
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title="Change avatar"
      description={`Update ${agent.name}'s portrait artwork.`}
      size="default"
      preventClose={busy}
      actions={
        <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
          <Button
            variant="subtle"
            size="sm"
            disabled={busy}
            onClick={() => onOpenChange(false)}
          >
            Cancel
          </Button>
          <Button
            variant="prominent"
            size="sm"
            disabled={!dirty || uploading}
            loading={saving || uploading}
            onClick={() => void handleSubmit()}
          >
            Save
          </Button>
        </div>
      }
    >
      <div className={styles.avatarDialogBody}>
        <div className={styles.avatarPreviewStage}>
          <ProfileBackdrop src={previewSrc} />
          {mode === 'image' && localCropSrc ? (
            <div
              className={styles.avatarCropFrame}
              role="application"
              tabIndex={0}
              aria-label={t('common:a11y.repositionAvatar', 'Drag or use arrow keys to reposition avatar')}
              onKeyDown={handleCropKeyDown}
              onPointerDown={handleCropPointerDown}
              onPointerMove={handleCropPointerMove}
              onPointerUp={handleCropPointerUp}
              onPointerCancel={handleCropPointerUp}
            >
              <img
                src={localCropSrc}
                alt={agent.name}
                draggable={false}
                className={styles.avatarCropImg}
                style={{
                  transform: `translate(${cropPan.x * 100}%, ${cropPan.y * 100}%) scale(${cropZoom})`,
                }}
              />
            </div>
          ) : (
            <div className={styles.avatarPreviewPortrait}>
              <Avatar
                src={previewSrc}
                alt={agent.name}
                fallback={agent.name}
                fallbackSurface="panel"
                size="fill"
                shape="squircle"
              />
            </div>
          )}
          <Tabs
            variant="segmented"
            size="sm"
            label="Avatar source"
            value={mode}
            onValueChange={setMode}
            items={[
              {
                value: 'emoji',
                label: 'Emoji',
                icon: <SmileyIcon size={14} aria-hidden="true" />,
              },
              {
                value: 'image',
                label: 'Image',
                icon: <ImageIcon size={14} aria-hidden="true" />,
              },
            ]}
          />
        </div>

        {mode === 'emoji' ? (
          <div className={styles.emojiPickerSection}>
            <div className={styles.emojiGrid} role="group" aria-label="Choose emoji">
              {QUICK_EMOJIS.map((item) => (
                <button
                  key={item}
                  type="button"
                  className={styles.emojiChip}
                  aria-pressed={emoji === item}
                  data-selected={emoji === item ? '' : undefined}
                  onClick={() => setEmoji(item)}
                >
                  {item}
                </button>
              ))}
            </div>
            <div
              className={styles.colorSwatches}
              role="group"
              aria-label="Choose background color"
            >
              {AVATAR_BACKGROUNDS.map((color) => (
                <button
                  key={color}
                  type="button"
                  aria-label={`Background ${color}`}
                  aria-pressed={bgColor === color}
                  className={styles.colorSwatch}
                  data-selected={bgColor === color ? '' : undefined}
                  style={{ background: color }}
                  onClick={() => setBgColor(color)}
                />
              ))}
            </div>
          </div>
        ) : (
          <>
            {localCropSrc && (
              <div className={styles.avatarCropControls}>
                <span
                  id="agent-avatar-zoom-label"
                  className={styles.avatarCropLabel}
                >
                  Zoom ({cropZoom.toFixed(1)}x)
                </span>
                <Slider
                  id="agent-avatar-zoom"
                  aria-labelledby="agent-avatar-zoom-label"
                  min={1}
                  max={3}
                  step={0.05}
                  value={cropZoom}
                  onValueChange={handleZoomChange}
                />
              </div>
            )}

            <div className={styles.avatarPreviewActions}>
              <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                hidden
                onChange={handleFileChange}
              />
              <Button
                size="sm"
                variant="outline"
                loading={uploading}
                disabled={saving}
                onClick={() => fileInputRef.current?.click()}
              >
                {localCropSrc ? 'Choose another image' : 'Upload image'}
              </Button>
              {(localCropSrc || trimmed) && (
                <Button
                  size="sm"
                  variant="subtle"
                  disabled={busy}
                  onClick={() => {
                    setLocalCropSrc(null);
                    setCropZoom(1);
                    setCropPan({ x: 0, y: 0 });
                    setAvatarUrl('');
                    setError(null);
                  }}
                >
                  Remove
                </Button>
              )}
            </div>

            <Field
              label="Image URL"
              optional
              description="Paste an image link or upload a file above to crop and zoom."
              error={error ?? undefined}
            >
              <Input
                value={avatarUrl}
                onChange={(event) => {
                  setLocalCropSrc(null);
                  setAvatarUrl(event.target.value);
                  if (error) setError(null);
                }}
                placeholder="https://..."
                disabled={busy}
              />
            </Field>
          </>
        )}

        {mode === 'emoji' && error && (
          <p role="alert" className="m-0 text-body-sm text-danger">
            {error}
          </p>
        )}
      </div>
    </Dialog>
  );
}
