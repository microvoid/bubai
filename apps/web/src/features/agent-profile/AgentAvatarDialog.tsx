import { useEffect, useRef, useState, type ChangeEvent } from 'react';
import { Avatar } from '../../design-system/ui/Avatar';
import { Button } from '../../design-system/ui/Button';
import { Dialog } from '../../design-system/ui/Dialog';
import { Field } from '../../design-system/ui/Field';
import { Input } from '../../design-system/ui/Input';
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
  const [mode, setMode] = useState<AvatarMode>('image');
  const [avatarUrl, setAvatarUrl] = useState(agent.avatarUrl);
  const [emoji, setEmoji] = useState<string>('🤖');
  const [bgColor, setBgColor] = useState<string>(AVATAR_BACKGROUNDS[5]);
  const [emojiPreview, setEmojiPreview] = useState<string>('');
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    setAvatarUrl(agent.avatarUrl);
    setMode(agent.avatarUrl ? 'image' : 'emoji');
    setUploading(false);
    setError(null);
  }, [open, agent.id, agent.avatarUrl]);

  useEffect(() => {
    if (!open) return;
    setEmojiPreview(renderEmojiAvatarDataUrl(emoji.trim() || '🤖', bgColor));
  }, [open, emoji, bgColor]);

  const trimmed = avatarUrl.trim();
  const previewSrc = mode === 'emoji' ? emojiPreview : trimmed || undefined;
  const dirty =
    mode === 'emoji'
      ? Boolean(emojiPreview)
      : trimmed !== agent.avatarUrl.trim();
  const busy = saving || uploading;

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

  const handleFileChange = async (event: ChangeEvent<HTMLInputElement>) => {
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
    if (onUploadFile) {
      const resolved = await uploadAndResolve(file);
      if (resolved) {
        setAvatarUrl(resolved);
        setMode('image');
      }
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        setAvatarUrl(reader.result);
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
                  data-selected={emoji === item ? '' : undefined}
                  onClick={() => setEmoji(item)}
                >
                  {item}
                </button>
              ))}
            </div>
            <div className={styles.colorSwatches} role="group" aria-label="Choose background color">
              {AVATAR_BACKGROUNDS.map((color) => (
                <button
                  key={color}
                  type="button"
                  aria-label={`Background ${color}`}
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
            <div className={styles.avatarPreviewActions}>
              <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                hidden
                onChange={(event) => void handleFileChange(event)}
              />
              <Button
                size="sm"
                variant="outline"
                loading={uploading}
                disabled={saving}
                onClick={() => fileInputRef.current?.click()}
              >
                Upload image
              </Button>
              {trimmed && (
                <Button
                  size="sm"
                  variant="subtle"
                  disabled={busy}
                  onClick={() => {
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
              description="Paste an image link or upload a file above."
              error={error ?? undefined}
            >
              <Input
                value={avatarUrl}
                onChange={(event) => {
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
