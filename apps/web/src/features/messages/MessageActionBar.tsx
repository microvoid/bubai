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
  CircleNotchIcon,
  CopyIcon,
  DotsThreeIcon,
  DownloadIcon,
  FileCodeIcon,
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
import {
  formatDisplayFilename,
  resolveRawThreadErrorMessage,
  type CopyRawThreadResult,
  type RawThreadExportPayload,
} from './raw-thread-export';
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
  onCopyRawThread,
  onDownloadRawThread,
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
  onCopyRawThread?: () => Promise<CopyRawThreadResult>;
  onDownloadRawThread?: () => Promise<RawThreadExportPayload>;
  onReact?: (emoji: string) => void;
  onEdit?: () => void;
  onDelete?: () => void;
  onRetryAgentTurn?: () => void;
  retryingAgentTurn?: boolean;
}) {
  const { t } = useTranslation(['chat', 'common']);
  const notify = useToastNotification();
  const [copied, setCopied] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);
  const [copiedRawThread, setCopiedRawThread] = useState(false);
  const [rawThreadAction, setRawThreadAction] = useState<'copy' | 'download' | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const mountedRef = useRef(true);
  const menuOpenRef = useRef(false);
  const rawThreadBusyRef = useRef(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copyLinkTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copyRawThreadTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      if (copyLinkTimerRef.current) clearTimeout(copyLinkTimerRef.current);
      if (copyRawThreadTimerRef.current) clearTimeout(copyRawThreadTimerRef.current);
    };
  }, []);

  const handleMenuOpenChange = (open: boolean) => {
    menuOpenRef.current = open;
    setMenuOpen(open);
    if (!open) {
      if (copyLinkTimerRef.current) {
        clearTimeout(copyLinkTimerRef.current);
        copyLinkTimerRef.current = null;
      }
      if (copyRawThreadTimerRef.current) {
        clearTimeout(copyRawThreadTimerRef.current);
        copyRawThreadTimerRef.current = null;
      }
      setCopiedLink(false);
      setCopiedRawThread(false);
    }
  };

  const handleCopyRawThread = () => {
    if (!onCopyRawThread || rawThreadBusyRef.current) return;
    rawThreadBusyRef.current = true;
    setCopiedRawThread(false);
    setRawThreadAction('copy');

    // Keep onCopyRawThread() invocation synchronous inside the click handler
    // so ClipboardItem registration retains browser user activation.
    let request: Promise<CopyRawThreadResult>;
    try {
      request = onCopyRawThread();
    } catch (error) {
      rawThreadBusyRef.current = false;
      setRawThreadAction(null);
      menuOpenRef.current = false;
      setMenuOpen(false);
      notify(resolveRawThreadErrorMessage(error, t), 'error');
      return;
    }

    void request.then(
      (result) => {
        rawThreadBusyRef.current = false;
        if (mountedRef.current) {
          setRawThreadAction(null);
        }
        if (result.outcome === 'downloaded_fallback') {
          if (mountedRef.current) {
            setCopiedRawThread(false);
            menuOpenRef.current = false;
            setMenuOpen(false);
          }
          notify(
            t(
              'chat:message.rawThreadDownloadedFallback',
              'Clipboard unavailable; downloaded {filename} instead',
              { filename: formatDisplayFilename(result.payload.filename) },
            ),
            'info',
          );
          return;
        }

        notify(t('chat:message.rawThreadCopied', 'Raw thread JSON copied'), 'success');
        if (mountedRef.current && menuOpenRef.current) {
          setCopiedRawThread(true);
          if (copyRawThreadTimerRef.current) clearTimeout(copyRawThreadTimerRef.current);
          copyRawThreadTimerRef.current = setTimeout(() => {
            if (mountedRef.current) {
              menuOpenRef.current = false;
              setMenuOpen(false);
              setCopiedRawThread(false);
            }
            copyRawThreadTimerRef.current = null;
          }, 650);
        }
      },
      (error) => {
        rawThreadBusyRef.current = false;
        if (copyRawThreadTimerRef.current) {
          clearTimeout(copyRawThreadTimerRef.current);
          copyRawThreadTimerRef.current = null;
        }
        if (mountedRef.current) {
          setRawThreadAction(null);
          setCopiedRawThread(false);
          menuOpenRef.current = false;
          setMenuOpen(false);
        }
        notify(resolveRawThreadErrorMessage(error, t), 'error');
      },
    );
  };

  const handleDownloadRawThread = () => {
    if (!onDownloadRawThread || rawThreadBusyRef.current) return;
    rawThreadBusyRef.current = true;
    setRawThreadAction('download');

    let request: Promise<RawThreadExportPayload>;
    try {
      request = onDownloadRawThread();
    } catch (error) {
      rawThreadBusyRef.current = false;
      setRawThreadAction(null);
      menuOpenRef.current = false;
      setMenuOpen(false);
      notify(resolveRawThreadErrorMessage(error, t), 'error');
      return;
    }

    void request.then(
      (payload) => {
        rawThreadBusyRef.current = false;
        if (mountedRef.current) {
          setRawThreadAction(null);
          menuOpenRef.current = false;
          setMenuOpen(false);
        }
        notify(
          t('chat:message.rawThreadDownloaded', 'Downloaded {filename}', {
            filename: formatDisplayFilename(payload.filename),
          }),
          'success',
        );
      },
      (error) => {
        rawThreadBusyRef.current = false;
        if (mountedRef.current) {
          setRawThreadAction(null);
          menuOpenRef.current = false;
          setMenuOpen(false);
        }
        notify(resolveRawThreadErrorMessage(error, t), 'error');
      },
    );
  };

  const resolvedReplyLabel = replyLabel ?? t('chat:message.replyInThread', 'Reply in thread');
  const rawThreadBusy = rawThreadAction !== null;
  const isCopyingRawThread = rawThreadAction === 'copy';
  const isDownloadingRawThread = rawThreadAction === 'download';
  const copyRawThreadLabel = isCopyingRawThread
    ? t('chat:message.copyingRawThread', 'Fetching thread JSON…')
    : copiedRawThread
      ? t('chat:message.rawThreadCopied', 'Raw thread JSON copied')
      : t('chat:message.copyRawThread', 'Copy raw thread JSON');
  const downloadRawThreadLabel = isDownloadingRawThread
    ? t('chat:message.downloadingRawThread', 'Downloading Thread.json…')
    : t('chat:message.downloadRawThread', 'Download Thread.json');
  const pinLabel = pinned
    ? t('chat:message.unpin', 'Unpin message')
    : t('chat:message.pin', 'Pin message');
  const copyLinkLabel = copiedLink
    ? t('chat:message.linkCopied', 'Link copied')
    : t('chat:message.copyLink', 'Copy link');
  const openTerminalLabel = t('chat:message.openTerminal', 'Open terminal');
  const editMessageLabel = t('chat:message.editMessage', 'Edit message');
  const deleteMessageLabel = t('chat:message.deleteMessage', 'Delete message');
  const hasSecondaryGroup = Boolean(
    onTogglePin || onCopyLink || onCopyRawThread || onDownloadRawThread || onOpenTerminal,
  );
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
        {onReact && <BuzzEmojiPicker reaction onSelect={onReact} />}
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
                <MenuItem onClick={onTogglePin} title={pinLabel}>
                  <MenuIcon>{pinned ? <PinOffIcon size={14} /> : <PinIcon size={14} />}</MenuIcon>
                  <span className={styles.menuItemLabel}>{pinLabel}</span>
                </MenuItem>
              )}
              {onCopyLink && (
                <MenuItem
                  closeOnClick={false}
                  data-action="copy-link"
                  title={copyLinkLabel}
                  onClick={() => {
                    void (async () => {
                      try {
                        await Promise.resolve(onCopyLink());
                        setCopiedLink(true);
                        notify(t('chat:message.linkCopied', 'Link copied'), 'success');
                        if (copyLinkTimerRef.current) clearTimeout(copyLinkTimerRef.current);
                        copyLinkTimerRef.current = setTimeout(() => {
                          menuOpenRef.current = false;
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
                        menuOpenRef.current = false;
                        setMenuOpen(false);
                        notify(t('common:feedback.copyFailed', 'Failed to copy'), 'error');
                      }
                    })();
                  }}
                >
                  <MenuIcon>
                    {copiedLink ? (
                      <CheckIcon size={14} className={styles.menuActionSuccessIcon} />
                    ) : (
                      <LinkIcon size={14} />
                    )}
                  </MenuIcon>
                  <span className={styles.menuItemLabel}>{copyLinkLabel}</span>
                </MenuItem>
              )}
              {onCopyRawThread && (
                <MenuItem
                  closeOnClick={false}
                  data-action="copy-raw-thread"
                  data-loading={isCopyingRawThread ? '' : undefined}
                  disabled={rawThreadBusy}
                  aria-busy={isCopyingRawThread || undefined}
                  title={copyRawThreadLabel}
                  onClick={handleCopyRawThread}
                >
                  <MenuIcon>
                    {isCopyingRawThread ? (
                      <CircleNotchIcon size={14} className={styles.menuActionSpinner} />
                    ) : copiedRawThread ? (
                      <CheckIcon size={14} className={styles.menuActionSuccessIcon} />
                    ) : (
                      <FileCodeIcon size={14} />
                    )}
                  </MenuIcon>
                  <span
                    className={styles.menuItemLabel}
                    data-loading={isCopyingRawThread ? '' : undefined}
                  >
                    {copyRawThreadLabel}
                  </span>
                </MenuItem>
              )}
              {onDownloadRawThread && (
                <MenuItem
                  closeOnClick={false}
                  data-action="download-raw-thread"
                  data-loading={isDownloadingRawThread ? '' : undefined}
                  disabled={rawThreadBusy}
                  aria-busy={isDownloadingRawThread || undefined}
                  title={downloadRawThreadLabel}
                  onClick={handleDownloadRawThread}
                >
                  <MenuIcon>
                    {isDownloadingRawThread ? (
                      <CircleNotchIcon size={14} className={styles.menuActionSpinner} />
                    ) : (
                      <DownloadIcon size={14} />
                    )}
                  </MenuIcon>
                  <span
                    className={styles.menuItemLabel}
                    data-loading={isDownloadingRawThread ? '' : undefined}
                  >
                    {downloadRawThreadLabel}
                  </span>
                </MenuItem>
              )}
              {onOpenTerminal && (
                <MenuItem onClick={onOpenTerminal} title={openTerminalLabel}>
                  <MenuIcon><TerminalWindowIcon size={14} /></MenuIcon>
                  <span className={styles.menuItemLabel}>{openTerminalLabel}</span>
                </MenuItem>
              )}
              {hasSecondaryGroup && hasOwnerGroup && <MenuSeparator />}
              {canEdit && onEdit && (
                <MenuItem onClick={onEdit} title={editMessageLabel}>
                  <MenuIcon><PencilSimpleIcon size={14} /></MenuIcon>
                  <span className={styles.menuItemLabel}>{editMessageLabel}</span>
                </MenuItem>
              )}
              {canEdit && onDelete && (
                <MenuItem tone="danger" onClick={onDelete} title={deleteMessageLabel}>
                  <MenuIcon><TrashIcon size={14} /></MenuIcon>
                  <span className={styles.menuItemLabel}>{deleteMessageLabel}</span>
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
