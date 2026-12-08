/**
 * Compact borderless message hover action bar (Plan B: ChatGPT/Claude style)
 * placed cleanly beneath the message bubble:
 * - 3 high-frequency actions inline: React, Reply, Copy
 * - Low-frequency actions tucked into a `···` More menu: Pin, Copy link, Terminal, Edit, Delete
 */
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { IconButton } from '../../design-system/ui/IconButton';
import {
  MenuIcon,
  MenuItem,
  MenuPopup,
  MenuRoot,
  MenuSeparator,
  MenuTrigger,
} from '../../design-system/ui/Menu';
import { useToastNotification } from '../../design-system/ui/Toast';
import {
  ArrowsClockwiseIcon,
  CheckIcon,
  CopyIcon,
  DotsThreeIcon,
  LinkIcon,
  PencilSimpleIcon,
  PinIcon,
  PinOffIcon,
  TerminalWindowIcon,
  ThreadIcon,
  TrashIcon,
} from '../../design-system/icons/index';
import { writeClipboardText } from '../../shared/clipboard';
import { BuzzEmojiPicker } from './BuzzEmojiPicker';
import styles from './Messages.module.css';

export function MessageActionBar({
  content,
  canEdit,
  pinned = false,
  replyLabel,
  onReply,
  onTogglePin,
  onOpenTerminal,
  onCopyLink,
  onReact,
  onEdit,
  onDelete,
  onRetryAgentTurn,
  retryingAgentTurn = false,
}: {
  content: string;
  canEdit: boolean;
  pinned?: boolean;
  replyLabel?: string;
  onReply?: () => void;
  onTogglePin?: () => void;
  onOpenTerminal?: () => void;
  onCopyLink?: () => void | Promise<void>;
  onReact: (emoji: string) => void;
  onEdit?: () => void;
  onDelete?: () => void;
  onRetryAgentTurn?: () => void;
  retryingAgentTurn?: boolean;
}) {
  const { t } = useTranslation(['chat', 'common']);
  const notify = useToastNotification();
  const [copied, setCopied] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copyLinkTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      if (copyLinkTimerRef.current) clearTimeout(copyLinkTimerRef.current);
    };
  }, []);

  const handleMenuOpenChange = (open: boolean) => {
    setMenuOpen(open);
    if (!open) {
      if (copyLinkTimerRef.current) {
        clearTimeout(copyLinkTimerRef.current);
        copyLinkTimerRef.current = null;
      }
      setCopiedLink(false);
    }
  };

  const resolvedReplyLabel = replyLabel ?? t('chat:message.replyInThread', 'Reply in thread');
  const hasSecondaryGroup = Boolean(onTogglePin || onCopyLink || onOpenTerminal);
  const hasOwnerGroup = Boolean(canEdit && (onEdit || onDelete));
  const hasMoreMenu = hasSecondaryGroup || hasOwnerGroup;

  return (
    <div className={styles.messageActionsSlot}>
      <div
        className={styles.messageActions}
        data-message-actions=""
        data-open={menuOpen ? '' : undefined}
        data-pinned-actions={onRetryAgentTurn ? '' : undefined}
        role="group"
        aria-label={t('chat:message.actionsAria', 'Message actions')}
      >
        <BuzzEmojiPicker reaction onSelect={onReact} />
        {onReply && (
          <IconButton
            hint="familiar"
            size="xs"
            aria-label={resolvedReplyLabel}
            title={resolvedReplyLabel}
            icon={<ThreadIcon size={15} />}
            onClick={onReply}
          />
        )}
        <IconButton
          hint="familiar"
          size="xs"
          data-action="copy-message"
          aria-label={t('chat:message.copyMessage', 'Copy message')}
          title={copied ? t('common:actions.copied', 'Copied') : t('chat:message.copyMessage', 'Copy message')}
          icon={copied ? <CheckIcon size={15} /> : <CopyIcon size={15} />}
          onClick={() => {
            void writeClipboardText(content)
              .then(() => {
                setCopied(true);
                notify(t('common:feedback.copySuccess', 'Copied to clipboard'), 'success');
                if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
                copyTimerRef.current = setTimeout(() => {
                  setCopied(false);
                  copyTimerRef.current = null;
                }, 1400);
              })
              .catch(() => {
                setCopied(false);
                notify(t('common:feedback.copyFailed', 'Failed to copy'), 'error');
              });
          }}
        />
        {hasMoreMenu && (
          <MenuRoot open={menuOpen} onOpenChange={handleMenuOpenChange}>
            <MenuTrigger
              render={
                <IconButton
                  hint="familiar"
                  size="xs"
                  aria-label={t('chat:message.moreActions', 'More message actions')}
                  title={t('chat:message.moreActions', 'More message actions')}
                  icon={<DotsThreeIcon size={15} />}
                />
              }
            />
            <MenuPopup align="end" size="compact" aria-label={t('chat:message.moreActions', 'More message actions')}>
              {onTogglePin && (
                <MenuItem onClick={onTogglePin}>
                  <MenuIcon>{pinned ? <PinOffIcon size={14} /> : <PinIcon size={14} />}</MenuIcon>
                  {pinned ? t('chat:message.unpin', 'Unpin message') : t('chat:message.pin', 'Pin message')}
                </MenuItem>
              )}
              {onCopyLink && (
                <MenuItem
                  closeOnClick={false}
                  data-action="copy-link"
                  onClick={() => {
                    void (async () => {
                      try {
                        await Promise.resolve(onCopyLink());
                        setCopiedLink(true);
                        notify(t('chat:message.linkCopied', 'Link copied'), 'success');
                        if (copyLinkTimerRef.current) clearTimeout(copyLinkTimerRef.current);
                        copyLinkTimerRef.current = setTimeout(() => {
                          setMenuOpen(false);
                          setCopiedLink(false);
                          copyLinkTimerRef.current = null;
                        }, 650);
                      } catch {
                        if (copyLinkTimerRef.current) {
                          clearTimeout(copyLinkTimerRef.current);
                          copyLinkTimerRef.current = null;
                        }
                        setCopiedLink(false);
                        setMenuOpen(false);
                        notify(t('common:feedback.copyFailed', 'Failed to copy'), 'error');
                      }
                    })();
                  }}
                >
                  <MenuIcon>{copiedLink ? <CheckIcon size={14} /> : <LinkIcon size={14} />}</MenuIcon>
                  {copiedLink ? t('chat:message.linkCopied', 'Link copied') : t('chat:message.copyLink', 'Copy link')}
                </MenuItem>
              )}
              {onOpenTerminal && (
                <MenuItem onClick={onOpenTerminal}>
                  <MenuIcon><TerminalWindowIcon size={14} /></MenuIcon>
                  {t('chat:message.openTerminal', 'Open terminal')}
                </MenuItem>
              )}
              {hasSecondaryGroup && hasOwnerGroup && <MenuSeparator />}
              {canEdit && onEdit && (
                <MenuItem onClick={onEdit}>
                  <MenuIcon><PencilSimpleIcon size={14} /></MenuIcon>
                  {t('chat:message.editMessage', 'Edit message')}
                </MenuItem>
              )}
              {canEdit && onDelete && (
                <MenuItem tone="danger" onClick={onDelete}>
                  <MenuIcon><TrashIcon size={14} /></MenuIcon>
                  {t('chat:message.deleteMessage', 'Delete message')}
                </MenuItem>
              )}
            </MenuPopup>
          </MenuRoot>
        )}
        {onRetryAgentTurn && (
          <IconButton
            hint="familiar"
            size="xs"
            data-retry-agent-turn=""
            disabled={retryingAgentTurn}
            aria-label={t('common:actions.retry', 'Retry')}
            title={
              retryingAgentTurn
                ? t('chat:message.retrying', 'Retrying...')
                : t('chat:message.regenerateReply', 'Regenerate reply')
            }
            icon={
              <ArrowsClockwiseIcon
                size={15}
                className={retryingAgentTurn ? styles.messageRetrySpinner : undefined}
              />
            }
            onClick={onRetryAgentTurn}
          />
        )}
      </div>
    </div>
  );
}
