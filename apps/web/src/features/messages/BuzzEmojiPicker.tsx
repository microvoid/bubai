/**
 * Composer & reaction emoji picker backed by Buzz's real emoji-mart + @emoji-mart/data
 * inside Buzz's PopoverRoot / PopoverTrigger / PopoverPopup.
 * Thinly adapted from references/buzz-app/src/bundled/emoji/EmojiPicker.tsx & emoji-mart.ts.
 */
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { SupportedLocale } from '@bubai/i18n';
import { SmileyIcon, SmileyPlusIcon } from '../../design-system/icons/index';
import { IconButton } from '../../design-system/ui/IconButton';
import {
  PopoverPopup,
  PopoverRoot,
  PopoverTrigger,
} from '../../design-system/ui/Popover';
import { useLocale } from '../../shared/i18n';
import styles from './EmojiPicker.module.css';

type EmojiMartBundle = {
  Picker: (typeof import('emoji-mart'))['Picker'];
  data: unknown;
};

let emojiMartBundlePromise: Promise<EmojiMartBundle> | null = null;

function loadEmojiMartBundle(): Promise<EmojiMartBundle> {
  if (!emojiMartBundlePromise) {
    emojiMartBundlePromise = Promise.all([
      import('emoji-mart'),
      import('@emoji-mart/data'),
    ])
      .then(([emojiMart, emojiData]) => ({
        Picker: emojiMart.Picker,
        data:
          'default' in emojiData
            ? (emojiData as { default: unknown }).default
            : emojiData,
      }))
      .catch((error) => {
        emojiMartBundlePromise = null;
        throw error;
      });
  }
  return emojiMartBundlePromise;
}

const EMOJI_MART_LOCALE_MAP: Record<SupportedLocale, string> = {
  en: 'en',
  'zh-CN': 'zh',
  'zh-TW': 'zh',
  ja: 'ja',
  ko: 'ko',
  es: 'es',
  fr: 'fr',
  de: 'de',
  'pt-BR': 'pt',
  ru: 'ru',
};

export function BuzzEmojiPicker({
  disabled = false,
  reaction = false,
  onSelect,
}: {
  disabled?: boolean;
  reaction?: boolean;
  onSelect: (emoji: string) => void;
}) {
  const { t } = useTranslation('chat');
  const { locale } = useLocale();
  const emojiLocale = EMOJI_MART_LOCALE_MAP[locale] ?? 'en';
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [host, setHost] = useState<HTMLDivElement | null>(null);
  const onSelectRef = useRef(onSelect);
  onSelectRef.current = onSelect;

  useEffect(() => {
    if (!open || !host) return;
    let cancelled = false;
    setLoading(true);

    void loadEmojiMartBundle()
      .then(({ Picker, data }) => {
        if (cancelled) return;
        const mode =
          document.documentElement.dataset.colorMode === 'dark' ? 'dark' : 'light';

        const picker = new Picker({
          data,
          locale: emojiLocale,
          theme: mode,
          previewPosition: 'none',
          skinTonePosition: 'search',
          perLine: 8,
          maxFrequentRows: 2,
          onEmojiSelect: (emoji: { native?: string }) => {
            if (emoji.native) {
              onSelectRef.current(emoji.native);
              setOpen(false);
            }
          },
        }) as unknown as HTMLElement;

        host.replaceChildren(picker);
        setLoading(false);
      })
      .catch(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
      host.replaceChildren();
    };
  }, [open, host, emojiLocale]);

  const pickerLabel = t('chat:composer.emojiPicker', 'Emoji picker');
  const triggerLabel = reaction
    ? t('chat:message.addReaction', 'Add reaction')
    : t('chat:composer.insertEmoji', 'Insert emoji');

  return (
    <fieldset className={styles.emojiPicker} data-open={open || undefined} aria-label={pickerLabel}>
      <PopoverRoot open={open} onOpenChange={setOpen}>
        <PopoverTrigger
          render={
            <IconButton
              hint="familiar"
              size="sm"
              variant="ghost"
              disabled={disabled}
              aria-label={triggerLabel}
              title={reaction ? triggerLabel : t('chat:composer.emoji', 'Emoji')}
              onMouseDown={(event) => {
                if (!reaction) event.preventDefault();
              }}
              icon={
                reaction ? (
                  <SmileyPlusIcon size={16} aria-hidden="true" />
                ) : (
                  <SmileyIcon size={16} aria-hidden="true" />
                )
              }
            />
          }
        />
        <PopoverPopup
          side="top"
          align="start"
          padding="none"
          aria-label={pickerLabel}
        >
          <div className={styles.emojiContent}>
            <div className={styles.emojiMart} aria-busy={loading || undefined}>
              <div ref={setHost} />
            </div>
          </div>
        </PopoverPopup>
      </PopoverRoot>
    </fieldset>
  );
}
