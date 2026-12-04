/**
 * Compact borderless message hover action bar (Plan B: ChatGPT/Claude style)
 * placed cleanly beneath the message bubble:
 * - 3 high-frequency actions inline: React, Reply, Copy
 * - Low-frequency actions tucked into a `···` More menu: Pin, Copy link, Terminal, Edit, Delete
 */
import { useState } from 'react';
import { IconButton } from '../../design-system/ui/IconButton';
import {
  MenuIcon,
  MenuItem,
  MenuPopup,
  MenuRoot,
  MenuSeparator,
  MenuTrigger,
} from '../../design-system/ui/Menu';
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
  replyLabel = 'Reply in thread',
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
  onCopyLink?: () => void;
  onReact: (emoji: string) => void;
  onEdit?: () => void;
  onDelete?: () => void;
  onRetryAgentTurn?: () => void;
  retryingAgentTurn?: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);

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
        aria-label="Message actions"
      >
        <BuzzEmojiPicker reaction onSelect={onReact} />
        {onReply && (
          <IconButton
            hint="familiar"
            size="xs"
            aria-label={replyLabel}
            title={replyLabel}
            icon={<ThreadIcon size={15} />}
            onClick={onReply}
          />
        )}
        <IconButton
          hint="familiar"
          size="xs"
          aria-label="Copy message"
          title={copied ? 'Copied' : 'Copy message'}
          icon={copied ? <CheckIcon size={15} /> : <CopyIcon size={15} />}
          onClick={() => {
            void writeClipboardText(content)
              .then(() => {
                setCopied(true);
                window.setTimeout(() => setCopied(false), 1400);
              })
              .catch(() => undefined);
          }}
        />
        {hasMoreMenu && (
          <MenuRoot open={menuOpen} onOpenChange={setMenuOpen}>
            <MenuTrigger
              render={
                <IconButton
                  hint="familiar"
                  size="xs"
                  aria-label="More message actions"
                  title="更多操作"
                  icon={<DotsThreeIcon size={15} />}
                />
              }
            />
            <MenuPopup align="end" size="compact" aria-label="More message actions">
              {onTogglePin && (
                <MenuItem onClick={onTogglePin}>
                  <MenuIcon>{pinned ? <PinOffIcon size={14} /> : <PinIcon size={14} />}</MenuIcon>
                  {pinned ? '取消置顶' : '置顶消息'}
                </MenuItem>
              )}
              {onCopyLink && (
                <MenuItem
                  onClick={() => {
                    onCopyLink();
                    setCopiedLink(true);
                    window.setTimeout(() => setCopiedLink(false), 1400);
                  }}
                >
                  <MenuIcon>{copiedLink ? <CheckIcon size={14} /> : <LinkIcon size={14} />}</MenuIcon>
                  {copiedLink ? '已复制链接' : '复制消息链接'}
                </MenuItem>
              )}
              {onOpenTerminal && (
                <MenuItem onClick={onOpenTerminal}>
                  <MenuIcon><TerminalWindowIcon size={14} /></MenuIcon>
                  打开终端
                </MenuItem>
              )}
              {hasSecondaryGroup && hasOwnerGroup && <MenuSeparator />}
              {canEdit && onEdit && (
                <MenuItem onClick={onEdit}>
                  <MenuIcon><PencilSimpleIcon size={14} /></MenuIcon>
                  编辑消息
                </MenuItem>
              )}
              {canEdit && onDelete && (
                <MenuItem tone="danger" onClick={onDelete}>
                  <MenuIcon><TrashIcon size={14} /></MenuIcon>
                  删除消息
                </MenuItem>
              )}
            </MenuPopup>
          </MenuRoot>
        )}
        {onRetryAgentTurn && (
          <button
            type="button"
            className={styles.messageRetryAction}
            data-retry-agent-turn=""
            disabled={retryingAgentTurn}
            aria-label="重试"
            title="重新生成回复"
            onClick={onRetryAgentTurn}
          >
            <ArrowsClockwiseIcon
              size={13}
              className={retryingAgentTurn ? styles.messageRetrySpinner : undefined}
              aria-hidden="true"
            />
            <span>{retryingAgentTurn ? '重试中…' : '重试'}</span>
          </button>
        )}
      </div>
    </div>
  );
}
