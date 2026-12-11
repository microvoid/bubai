import { memo, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Avatar } from '../../design-system/ui/Avatar';
import { Button } from '../../design-system/ui/Button';
import { IconButton } from '../../design-system/ui/IconButton';
import { Input } from '../../design-system/ui/Input';
import {
  ArrowsClockwiseIcon,
  ArrowsOutIcon,
  CaretRightIcon,
  DownloadIcon,
  PinIcon,
  RobotIcon,
  ThreadIcon,
} from '../../design-system/icons/index';
import { BuzzMessageMarkdown } from './BuzzMessageMarkdown';
import { resolveInlineMarkdownImages } from './inline-markdown-images';
import { isMarkdownAttachment, MarkdownAttachmentDialog } from './MarkdownAttachmentDialog';
import { AgentProgressCard } from './AgentProgressCard';
import { hasStructuredProgress } from './progress-narrative';
import {
  handleAttachmentDownloadClick,
  resolveAttachmentSource,
  UploadAudio,
  UploadVideo,
  useUploadImage,
} from './upload-image';
import { writeClipboardText } from '../../shared/clipboard';
import { isTauriDesktop } from '../../shared/desktop-bridge';
import { AUTH_SERVER_HTTP } from '../auth/auth-client';
import { buildMessageLink } from '../channel-navigation/workspace-route';
import { FileTypeIcon } from './FileTypeIcon';
import { MessageActionBar } from './MessageActionBar';
import { MessageReactions } from './MessageReactions';
import {
  DayDivider,
  MessageTimestamp,
  MessageTimestampHint,
} from './MessageTimestamp';
import styles from './Messages.module.css';
import type { UploadedAttachment } from './ProseMirrorComposer';
import type { ChatMessage, MessageCardStatus, Participant } from './types';

const RETRYABLE_AGENT_STATUSES = new Set<MessageCardStatus>([
  'failed',
  'interrupted',
  'timeout',
  'dispatch_failed',
]);

const MAX_IMAGE_WIDTH = 360;
const MAX_IMAGE_HEIGHT = 320;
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

function BuzzAttachmentImage({
  src,
  alt,
  compact,
  intrinsicWidth,
  intrinsicHeight,
  onClick,
}: {
  src: string;
  alt: string;
  compact: boolean;
  intrinsicWidth?: number;
  intrinsicHeight?: number;
  onClick: () => void;
}) {
  const { t } = useTranslation(['chat']);
  const imgRef = useRef<HTMLImageElement>(null);
  const image = useUploadImage(src, imgRef);
  const intrinsic =
    intrinsicWidth && intrinsicHeight && intrinsicWidth > 0 && intrinsicHeight > 0
      ? { width: intrinsicWidth, height: intrinsicHeight }
      : undefined;
  const [dimensions, setDimensions] = useState<{ width: number; height: number } | undefined>(
    () => imageDimensionCache.get(src) ?? intrinsic,
  );
  const [ready, setReady] = useState(() => imageDimensionCache.has(src));

  const syncFromImage = (img: HTMLImageElement | null) => {
    if (!img || !img.complete || img.naturalWidth <= 0 || img.naturalHeight <= 0) {
      return;
    }
    const next = { width: img.naturalWidth, height: img.naturalHeight };
    rememberImageDimensions(src, next.width, next.height);
    setDimensions(next);
    setReady(true);
  };

  useLayoutEffect(() => {
    const cached = imageDimensionCache.get(src);
    if (cached) {
      setDimensions(cached);
      setReady(true);
      return;
    }
    setDimensions(
      intrinsicWidth && intrinsicHeight && intrinsicWidth > 0 && intrinsicHeight > 0
        ? { width: intrinsicWidth, height: intrinsicHeight }
        : undefined,
    );
    setReady(false);
    syncFromImage(imgRef.current);
  }, [src, intrinsicWidth, intrinsicHeight]);

  let style: CSSProperties | undefined;
  if (compact) {
    style = { width: '100%', height: 0, paddingBottom: '100%', aspectRatio: 'auto' };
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
      className={styles.attachmentImage}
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
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatCliBadgeLabel(cliId?: string): string | null {
  if (!cliId) return null;
  const normalized = cliId.trim().toLowerCase();
  if (!normalized) return null;
  if (normalized === 'antigravity') return 'Antigravity';
  if (normalized === 'codex' || normalized === 'codex-app' || normalized === 'codex-cli') {
    return 'Codex';
  }
  if (normalized === 'claude' || normalized === 'claude-code') return 'Claude';
  if (normalized === 'cursor' || normalized === 'cursor-cli') return 'Cursor';
  if (normalized === 'opencode') return 'OpenCode';
  if (normalized === 'gemini' || normalized === 'gemini-cli') return 'Gemini';
  return normalized.charAt(0).toUpperCase() + normalized.slice(1);
}

function formatWorkingDirShort(workingDir?: string): string | null {
  if (!workingDir) return null;
  const cleaned = workingDir.replace(/\/+$/, '');
  const idx = cleaned.lastIndexOf('/');
  return idx >= 0 ? cleaned.slice(idx + 1) : cleaned;
}

export interface BuzzMessageRowProps {
  msg: ChatMessage;
  sender?: Participant;
  participantMap?: ReadonlyMap<string, Participant>;
  currentUserId: string;
  serverHttp: string;
  layout?: 'timeline' | 'thread' | 'continuation';
  stackPrevious?: boolean;
  stackNext?: boolean;
  day?: boolean;
  alignViewer?: boolean;
  inThread?: boolean;
  threadOpen?: boolean;
  highlighted?: boolean;
  isEditing?: boolean;
  editingDraft?: string;
  onEditingDraftChange?: (value: string) => void;
  onStartEdit?: (msg: ChatMessage) => void;
  onSaveEdit?: (messageId: string) => void;
  onCancelEdit?: () => void;
  onDelete?: (messageId: string) => void;
  onTogglePin?: (msg: ChatMessage) => void;
  onToggleReaction: (messageId: string, emoji: string) => void;
  onRetryDelivery?: (messageId: string) => void;
  onRetryAgentTurn?: (messageId: string) => void | Promise<void>;
  onOpenThread?: (messageId: string, compose?: boolean) => void;
  replyQuote?: ReactNode;
  replyPreview?: ReactNode;
  hasRunningReply?: boolean;
  onReply?: () => void;
  onOpenTerminal?: (sessionId: string) => void;
  onOpenMedia?: (attachments: readonly UploadedAttachment[], selectedId: string) => void;
  onOpenAgentProfile?: (agentId: string) => void;
  onMentionParticipant?: (participant: { id: string; name: string; role: 'human' | 'agent' }) => void;
}

export const BuzzMessageRow = memo(function BuzzMessageRow({
  msg,
  sender,
  participantMap,
  currentUserId,
  serverHttp,
  layout = 'timeline',
  stackPrevious = layout === 'continuation',
  stackNext = false,
  day = false,
  alignViewer = true,
  inThread = false,
  threadOpen = false,
  highlighted = false,
  isEditing: editRequested = false,
  editingDraft = '',
  onEditingDraftChange,
  onStartEdit,
  onSaveEdit,
  onCancelEdit,
  onDelete,
  onTogglePin,
  onToggleReaction,
  onRetryDelivery,
  onRetryAgentTurn,
  onOpenThread,
  replyQuote,
  replyPreview,
  hasRunningReply = false,
  onReply,
  onOpenTerminal,
  onOpenMedia,
  onOpenAgentProfile,
  onMentionParticipant,
}: BuzzMessageRowProps) {
  const { t } = useTranslation(['chat', 'common', 'agents']);
  const deliveryLabels = {
    queued: t('chat:delivery.queued', 'Waiting to send…'),
    unconfirmed: t('chat:delivery.unconfirmed', 'Delivery not yet confirmed.'),
    failed: t('chat:delivery.failed', 'Could not send this message.'),
  };
  const [previewMarkdown, setPreviewMarkdown] = useState<{
    attachment: UploadedAttachment;
    url: string;
  } | null>(null);
  const [retryingAgentTurn, setRetryingAgentTurn] = useState(false);
  const isAgent = msg.senderRole === 'agent';
  const isScheduleTurn = Boolean(msg.adapterMeta?.scheduleId);
  const canRetryAgentTurn = Boolean(
    isAgent &&
      onRetryAgentTurn &&
      msg.card &&
      RETRYABLE_AGENT_STATUSES.has(msg.card.status) &&
      msg.card.triggerMessageId &&
      !isScheduleTurn,
  );
  const isViewer = msg.senderRole === 'human' && msg.senderId === currentUserId;
  const delivery = isViewer ? msg.delivery : undefined;
  const isEditing = editRequested && !delivery;
  const senderName = sender?.name || msg.senderId;
  const terminalSessionId = msg.botmuxSessionId;

  const attachments = msg.attachments ?? [];
  const hasAttachments = attachments.length > 0;
  const imageAttachments = attachments.filter((a) => a.mimeType.startsWith('image/'));
  const videoAttachments = attachments.filter((a) => a.mimeType.startsWith('video/'));
  const audioAttachments = attachments.filter((a) => a.mimeType.startsWith('audio/'));
  const fileAttachments = attachments.filter(
    (a) =>
      !a.mimeType.startsWith('image/') &&
      !a.mimeType.startsWith('video/') &&
      !a.mimeType.startsWith('audio/'),
  );

  const cardStatus = msg.card?.status;
  const hasTools = hasStructuredProgress(msg.card?.progress);
  const hasProgressCard = Boolean(
    isAgent &&
      msg.card &&
      (cardStatus === 'running' ||
        cardStatus === 'failed' ||
        cardStatus === 'interrupted' ||
        cardStatus === 'timeout' ||
        cardStatus === 'dispatch_failed' ||
        cardStatus === 'waiting_approval' ||
        hasTools),
  );
  const showMarkdownContent =
    !(isAgent && cardStatus === 'running') && Boolean(msg.content.trim());
  const inlineImages = useMemo(
    () =>
      showMarkdownContent
        ? resolveInlineMarkdownImages(msg.content, attachments, serverHttp)
        : null,
    [showMarkdownContent, msg.content, attachments, serverHttp],
  );
  const visibleImageAttachments =
    inlineImages && inlineImages.embeddedAttachmentIds.size > 0
      ? imageAttachments.filter((a) => !inlineImages.embeddedAttachmentIds.has(a.id))
      : imageAttachments;
  const hasVisibleAttachments =
    visibleImageAttachments.length > 0 ||
    videoAttachments.length > 0 ||
    audioAttachments.length > 0 ||
    fileAttachments.length > 0;
  const hasBubble = Boolean(showMarkdownContent || hasProgressCard || isEditing);
  const attachmentOnly = !hasBubble && hasAttachments;
  const ownBubble = isViewer && alignViewer && !attachmentOnly;
  const avatar = (
    <Avatar
      src={sender?.avatarUrl}
      alt={isAgent ? senderName : t('chat:message.avatarAlt', '{name} avatar', { name: senderName })}
      fallback={senderName}
      size="small"
      shape={isAgent ? 'squircle' : 'circle'}
    />
  );
  const senderAvatar = isAgent && onOpenAgentProfile ? (
    <button
      type="button"
      className={styles.bylineAvatar}
      onClick={() => onOpenAgentProfile(msg.senderId)}
      title={t('agents:profile.viewDetails', 'View {name} details', { name: senderName })}
    >
      {avatar}
    </button>
  ) : (
    <span className={styles.bylineAvatar}>{avatar}</span>
  );

  const replyHandler =
    onReply ?? (!inThread && onOpenThread ? () => onOpenThread(msg.id, true) : undefined);

  return (
    <div
      data-message-id={msg.id}
      data-message-delivery={delivery}
      data-message-highlighted={highlighted || undefined}
      tabIndex={highlighted ? -1 : undefined}
      aria-current={threadOpen ? true : undefined}
    >
      {day && <DayDivider createdAt={msg.createdAt} />}
      <div
        className={highlighted ? `${styles.message} ${styles.messageHighlight}` : styles.message}
        data-highlight-surface=""
        data-thread-open={threadOpen || undefined}
        data-layout={layout}
        data-stack-previous={stackPrevious || undefined}
        data-stack-next={stackNext || undefined}
        data-viewer-message={isViewer && alignViewer ? '' : undefined}
        data-own={ownBubble || undefined}
        data-role={isAgent ? 'agent' : 'human'}
      >
        <div className={styles.messageBody}>
          <div
            className={styles.messageContent}
            data-bubble={hasBubble || undefined}
          >
            <div className={styles.messageHeader} data-continuation={stackPrevious || undefined}>
              <div className={stackPrevious ? 'sr-only select-none' : styles.byline}>
                {!stackPrevious && senderAvatar}
                <span className={styles.authorWithStatus}>
                  {isAgent && !stackPrevious && onMentionParticipant ? (
                    <button
                      type="button"
                      className={`${styles.author} ${styles.authorMentionBtn}`}
                      onClick={() =>
                        onMentionParticipant({
                          id: msg.senderId,
                          name: senderName,
                          role: 'agent',
                        })
                      }
                      title={t('chat:message.clickToMention', 'Click to @{name}', { name: senderName })}
                    >
                      <span className={styles.authorPrefixSlot} aria-hidden="true">
                        <span className={styles.authorPrefixDefault}>
                          <RobotIcon size={14} />
                        </span>
                        <span className={styles.authorPrefixHover}>@</span>
                      </span>
                      <span>{senderName}</span>
                    </button>
                  ) : isAgent && !stackPrevious && onOpenAgentProfile ? (
                    <button
                      type="button"
                      className={`${styles.author} ${styles.authorMentionBtn}`}
                      onClick={() => onOpenAgentProfile(msg.senderId)}
                      title={t('agents:profile.viewDetails', 'View {name} details', { name: senderName })}
                    >
                      <span className={styles.authorPrefixSlot} aria-hidden="true">
                        <RobotIcon size={14} />
                      </span>
                      <span>{senderName}</span>
                    </button>
                  ) : (
                    <strong className={styles.author}>
                      {isAgent && !stackPrevious && (
                        <span className={styles.authorPrefixSlot} aria-hidden="true">
                          <RobotIcon size={14} />
                        </span>
                      )}
                      <span>{senderName}</span>
                    </strong>
                  )}
                </span>
                {isAgent && !stackPrevious && (() => {
                  const engineLabel = formatCliBadgeLabel(sender?.cliId);
                  if (!engineLabel) return null;
                  const dirShort = formatWorkingDirShort(sender?.workingDir);
                  const statusLabel =
                    sender?.status === 'online'
                      ? t('common:status.online', 'Online')
                      : t('common:status.offline', 'Offline');
                  const tooltip = [engineLabel, statusLabel, dirShort]
                    .filter(Boolean)
                    .join(' · ');
                  return (
                    <span className={styles.authorEnginePill} title={tooltip}>
                      {engineLabel}
                    </span>
                  );
                })()}
                {!stackPrevious && <MessageTimestamp createdAt={msg.createdAt} />}
              </div>
              {!delivery && (
                <MessageActionBar
                  content={msg.content}
                  canEdit={isViewer}
                  pinned={Boolean(msg.pinned)}
                  replyLabel={
                    inThread
                      ? t('chat:message.replyToMessage', 'Reply to message')
                      : t('chat:message.replyInThread', 'Reply in thread')
                  }
                  onReply={replyHandler}
                  onTogglePin={onTogglePin ? () => onTogglePin(msg) : undefined}
                  onOpenTerminal={
                    terminalSessionId && onOpenTerminal
                      ? () => onOpenTerminal(terminalSessionId)
                      : undefined
                  }
                  onCopyLink={() => {
                    const url = buildMessageLink(
                      msg.channelId,
                      msg.id,
                      isTauriDesktop() ? AUTH_SERVER_HTTP : window.location.origin,
                      AUTH_SERVER_HTTP,
                    );
                    return writeClipboardText(url);
                  }}
                  onReact={(emoji) => onToggleReaction(msg.id, emoji)}
                  onEdit={onStartEdit ? () => onStartEdit(msg) : undefined}
                  onDelete={onDelete ? () => onDelete(msg.id) : undefined}
                  onRetryAgentTurn={
                    canRetryAgentTurn && onRetryAgentTurn
                      ? () => {
                          if (retryingAgentTurn) return;
                          setRetryingAgentTurn(true);
                          void Promise.resolve(onRetryAgentTurn(msg.id)).finally(() => {
                            setRetryingAgentTurn(false);
                          });
                        }
                      : undefined
                  }
                  retryingAgentTurn={retryingAgentTurn}
                />
              )}
            </div>

            {!delivery && msg.pinned && (
              <div className={styles.pinnedMarker}>
                <span>
                  <PinIcon size={12} aria-hidden="true" />
                  {t('chat:message.pinned', 'Pinned')}
                </span>
              </div>
            )}

            <MessageTimestampHint
              createdAt={stackPrevious ? msg.createdAt : undefined}
              attachments={hasVisibleAttachments}
            >
              {replyQuote}
              {hasBubble && (
                <div
                  className={styles.messageBubble}
                  data-message-action-anchor={delivery ? undefined : ''}
                  data-own={ownBubble || undefined}
                >
                  {isEditing ? (
                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        onSaveEdit?.(msg.id);
                      }}
                      style={{ display: 'flex', gap: 8, alignItems: 'center' }}
                    >
                      <Input
                        aria-label={t('common:a11y.editMessage', 'Edit message')}
                        value={editingDraft}
                        onChange={(e) => onEditingDraftChange?.(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Escape') {
                            e.preventDefault();
                            onCancelEdit?.();
                          }
                        }}
                        autoFocus
                      />
                      <Button type="submit" variant="primary" size="xs">
                        {t('common:actions.save', 'Save')}
                      </Button>
                      <Button
                        type="button"
                        variant="outline"
                        size="xs"
                        onClick={() => onCancelEdit?.()}
                      >
                        {t('common:actions.cancel', 'Cancel')}
                      </Button>
                    </form>
                  ) : (
                    <>
                      {hasProgressCard && msg.card && (
                        <AgentProgressCard
                          card={msg.card}
                          createdAt={msg.createdAt}
                          sessionId={terminalSessionId}
                          onOpenTerminal={onOpenTerminal}
                          hasContent={showMarkdownContent}
                        />
                      )}
                      {showMarkdownContent && (
                        <BuzzMessageMarkdown
                          content={inlineImages ? inlineImages.content : msg.content}
                          edited={Boolean(msg.updatedAt) && !(isAgent && msg.card)}
                          mentions={msg.mentions}
                          participantMap={participantMap}
                          currentUserId={currentUserId}
                          attachments={attachments}
                          serverHttp={serverHttp}
                          urlToAttachmentId={inlineImages?.urlToAttachmentId}
                          unresolvedLocalTargets={inlineImages?.unresolvedLocalTargets}
                          onOpenMedia={onOpenMedia}
                          onOpenAgentProfile={onOpenAgentProfile}
                          onMentionParticipant={onMentionParticipant}
                        />
                      )}
                    </>
                  )}

                  {!delivery && (
                    <MessageReactions
                      reactions={msg.reactions}
                      currentUserId={currentUserId}
                      participantMap={participantMap}
                      onToggle={(emoji) => onToggleReaction(msg.id, emoji)}
                    />
                  )}
                </div>
              )}

              {hasVisibleAttachments && (
                <div className={styles.messageAttachments} data-message-attachments="">
                  {visibleImageAttachments.length > 0 && (
                    <div className={styles.imageGroup}>
                      <div
                        className={`${styles.imageList} ${visibleImageAttachments.length >= 2 ? styles.imageGrid : ''}`}
                        data-image-grid={visibleImageAttachments.length >= 2 || undefined}
                        data-image-count={visibleImageAttachments.length >= 3 ? (visibleImageAttachments.length === 3 ? '3' : '4+') : visibleImageAttachments.length === 2 ? '2' : undefined}
                        role="group"
                        aria-label={t(
                          'chat:attachment.imageCount',
                          '{count, plural, one {# image} other {# images}}',
                          { count: visibleImageAttachments.length },
                        )}
                      >
                        {visibleImageAttachments.map((att) => {
                          const fullUrl = resolveAttachmentSource(att.url, serverHttp);
                          return (
                            <BuzzAttachmentImage
                              key={att.id}
                              src={fullUrl}
                              alt={att.name}
                              compact={visibleImageAttachments.length >= 2}
                              intrinsicWidth={att.width}
                              intrinsicHeight={att.height}
                              onClick={() => onOpenMedia?.(attachments, att.id)}
                            />
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {videoAttachments.map((att) => {
                    const fullUrl = resolveAttachmentSource(att.url, serverHttp);
                    return (
                      <div
                        key={att.id}
                        className={`${styles.mediaPreview} ${inThread ? styles.mediaPreviewThread : ''}`}
                        data-video-preview=""
                      >
                        <UploadVideo
                          lazy
                          className={styles.mediaVideo}
                          src={fullUrl}
                          width={att.width}
                          height={att.height}
                          style={
                            att.width && att.height
                              ? { aspectRatio: `${att.width} / ${att.height}` }
                              : undefined
                          }
                          controls
                          playsInline
                          preload="metadata"
                        />
                        {onOpenMedia && (
                          <div className={styles.mediaExpand}>
                            <IconButton
                              size="sm"
                              variant="glass"
                              shape="round"
                              type="button"
                              aria-label={t(
                                'chat:attachment.openFullscreen',
                                'Open {name} in fullscreen viewer',
                                { name: att.name },
                              )}
                              onClick={() => onOpenMedia(attachments, att.id)}
                              icon={<ArrowsOutIcon size={16} aria-hidden="true" />}
                            />
                          </div>
                        )}
                      </div>
                    );
                  })}

                  {audioAttachments.map((att) => {
                    const fullUrl = resolveAttachmentSource(att.url, serverHttp);
                    return (
                      <div key={att.id} className={styles.audioAttachment}>
                        <UploadAudio lazy src={fullUrl} controls />
                        <IconButton
                          nativeButton={false}
                          role="link"
                          render={
                            <a
                              href={fullUrl}
                              download={att.name}
                              onClick={(e) => handleAttachmentDownloadClick(e, fullUrl, att.name)}
                            />
                          }
                          size="xs"
                          aria-label={t('chat:attachment.download', 'Download {name}', { name: att.name })}
                          title={t('chat:attachment.download', 'Download {name}', { name: att.name })}
                          icon={<DownloadIcon size={14} aria-hidden="true" />}
                        />
                      </div>
                    );
                  })}

                  {fileAttachments.length > 0 && (
                    <div className={styles.fileGroup}>
                      {fileAttachments.map((att) => {
                        const fullUrl = resolveAttachmentSource(att.url, serverHttp);
                        if (isMarkdownAttachment(att)) {
                          return (
                            <div
                              key={att.id}
                              className={styles.filePreviewAttachment}
                              data-markdown-attachment={att.name}
                            >
                              <button
                                type="button"
                                className={styles.filePreviewButton}
                                aria-label={t('chat:attachment.preview', 'Preview {name}', { name: att.name })}
                                onClick={() => setPreviewMarkdown({ attachment: att, url: fullUrl })}
                              >
                                <FileTypeIcon name={att.name} mime={att.mimeType} />
                                <span className={styles.fileAttachmentBody}>
                                  <span className={styles.fileAttachmentName}>{att.name}</span>
                                  <span className={styles.fileAttachmentMeta}>
                                    {formatBytes(att.size)} · {t('chat:attachment.clickToPreview', 'Click to preview')}
                                  </span>
                                </span>
                              </button>
                              <a
                                href={fullUrl}
                                download={att.name}
                                onClick={(e) => handleAttachmentDownloadClick(e, fullUrl, att.name)}
                                className={styles.filePreviewDownload}
                                aria-label={t('chat:attachment.download', 'Download {name}', { name: att.name })}
                                title={t('chat:attachment.download', 'Download {name}', { name: att.name })}
                              >
                                <DownloadIcon size={14} aria-hidden="true" />
                              </a>
                            </div>
                          );
                        }
                        return (
                          <a
                            key={att.id}
                            href={fullUrl}
                            download={att.name}
                            onClick={(e) => handleAttachmentDownloadClick(e, fullUrl, att.name)}
                            className={styles.fileAttachment}
                          >
                            <FileTypeIcon name={att.name} mime={att.mimeType} />
                            <span className={styles.fileAttachmentBody}>
                              <span className={styles.fileAttachmentName}>{att.name}</span>
                              <span className={styles.fileAttachmentMeta}>
                                {formatBytes(att.size)}
                              </span>
                            </span>
                            <DownloadIcon size={14} aria-hidden="true" />
                          </a>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </MessageTimestampHint>
          </div>

          {delivery === 'sending' && (
            <span className="sr-only" role="status">
              {t('chat:delivery.sending', 'Sending message…')}
            </span>
          )}
          {delivery && delivery !== 'sending' && (
            <div className={styles.delivery} data-message-delivery-notice={delivery}>
              <span role="status">{msg.deliveryError || deliveryLabels[delivery]}</span>
              {onRetryDelivery && delivery !== 'queued' && (
                <Button
                  size="inline"
                  variant="ghost"
                  aria-label={t('chat:delivery.retryAria', 'Retry message')}
                  onClick={() => onRetryDelivery(msg.id)}
                >
                  <ArrowsClockwiseIcon size={12} aria-hidden="true" /> {t('common:actions.retry', 'Retry')}
                </Button>
              )}
            </div>
          )}

          {!delivery && !hasBubble && (
            <MessageReactions
              reactions={msg.reactions}
              currentUserId={currentUserId}
              participantMap={participantMap}
              onToggle={(emoji) => onToggleReaction(msg.id, emoji)}
            />
          )}

          {!delivery && replyPreview}
          {!delivery && !inThread && (msg.replyCount ?? 0) > 0 && onOpenThread && (
            <Button
              variant="ghost"
              size="sm"
              data-thread-summary=""
              data-reply-connector=""
              data-thread-unread={(msg.unreadReplyCount ?? 0) > 0 ? 'true' : undefined}
              data-thread-unread-count={(msg.unreadReplyCount ?? 0) > 0 ? msg.unreadReplyCount : undefined}
              data-thread-running={hasRunningReply ? 'true' : undefined}
              type="button"
              onClick={() => onOpenThread(msg.id)}
            >
              {(msg.unreadReplyCount ?? 0) > 0 && (
                <span
                  aria-hidden="true"
                  style={{
                    display: 'inline-block',
                    width: 6,
                    height: 6,
                    borderRadius: '50%',
                    background: 'var(--surface-status-danger)',
                    marginRight: 6,
                    flexShrink: 0,
                  }}
                />
              )}
              <ThreadIcon size={13} className={styles.threadSummaryIcon} aria-hidden="true" />
              <span className={styles.threadSummaryCount}>
                {t(
                  'chat:message.threadReplies',
                  '{count, plural, =0 {No replies} one {# reply} other {# replies}}',
                  { count: msg.replyCount },
                )}
              </span>
              {hasRunningReply && (
                <span className={styles.threadSummaryRunning} data-thread-running-badge="true">
                  <span className={styles.threadSummaryDot} aria-hidden="true" />
                  {t('chat:thread.running', 'Running')}
                </span>
              )}
              {(msg.unreadReplyCount ?? 0) > 0 && (
                <span className={styles.threadSummaryUnread}>
                  · {t('chat:thread.unreadNew', '{count} new', { count: msg.unreadReplyCount })}
                </span>
              )}
              <CaretRightIcon size={12} className={styles.threadSummaryChevron} aria-hidden="true" />
            </Button>
          )}
        </div>
      </div>
      <MarkdownAttachmentDialog
        attachment={previewMarkdown?.attachment ?? null}
        url={previewMarkdown?.url ?? null}
        onClose={() => setPreviewMarkdown(null)}
      />
    </div>
  );
});
