import { memo, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { resolveAttachmentCapabilities } from '@bubai/chat-client';
import { parseForwardedMessageContent } from '@bubx/bot-adapters/workshop';
import { Avatar } from '../../design-system/ui/Avatar';
import { Button } from '../../design-system/ui/Button';
import { IconButton } from '../../design-system/ui/IconButton';
import { Input } from '../../design-system/ui/Input';
import {
  ArrowsClockwiseIcon,
  ArrowsOutIcon,
  ArrowUpRightIcon,
  CaretRightIcon,
  DownloadIcon,
  PinIcon,
  PlayFilledIcon,
  RobotIcon,
  ThreadIcon,
} from '../../design-system/icons/index';
import { BuzzMessageMarkdown } from './BuzzMessageMarkdown';
import { BuzzAttachmentImage, ImageFilmstrip } from './ImageFilmstrip';
import { resolveInlineMarkdownImages } from './inline-markdown-images';
import {
  classifyAttachmentPreview,
  FilePreviewDialog,
} from './FilePreviewDialog';
import { AgentProgressCard } from './AgentProgressCard';
import { hasStructuredProgress } from './progress-narrative';
import {
  handleAttachmentDownloadClick,
  openStaticPreviewInNewTab,
  resolveAttachmentSource,
  UploadAudio,
  UploadVideo,
} from './upload-image';
import { writeClipboardText } from '../../shared/clipboard';
import { isTauriDesktop } from '../../shared/desktop-bridge';
import { AUTH_SERVER_HTTP } from '../auth/auth-client';
import { buildMessageLink } from '../channel-navigation/workspace-route';
import { FileTypeIcon } from './FileTypeIcon';
import { ForwardedMessagesBlock } from './ForwardedMessagesBlock';
import { MessageActionBar } from './MessageActionBar';
import { MentionRelayPausedBar } from './MentionRelayPausedBar';
import { MessageDeliverablesBar } from './MessageDeliverablesBar';
import { TurnUsageChip } from './TurnUsageChip';
import { MessageReactions } from './MessageReactions';
import {
  canExportRawThread,
  copyMessageRawThread,
  downloadMessageRawThread,
  extractRawThreadHints,
  type RawThreadExportPayload,
} from './raw-thread-export';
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

function formatVideoDuration(seconds: number): string | null {
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  const total = Math.round(seconds);
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

function VideoPreviewCard({
  attachment,
  fullUrl,
  inThread,
  onOpen,
}: {
  attachment: UploadedAttachment;
  fullUrl: string;
  inThread: boolean;
  onOpen?: () => void;
}) {
  const { t } = useTranslation(['chat']);
  const [measuredRatio, setMeasuredRatio] = useState<number | undefined>(() =>
    attachment.width && attachment.height && attachment.width > 0 && attachment.height > 0
      ? attachment.width / attachment.height
      : undefined,
  );
  const [duration, setDuration] = useState<string | null>(null);

  const clampedRatio = measuredRatio
    ? Math.min(2.4, Math.max(0.45, measuredRatio))
    : undefined;
  const previewStyle: CSSProperties | undefined = clampedRatio
    ? ({ '--media-ratio': Number(clampedRatio.toFixed(4)) } as CSSProperties)
    : undefined;

  if (!onOpen) {
    return (
      <div
        className={`${styles.mediaPreview} ${inThread ? styles.mediaPreviewThread : ''}`}
        data-video-preview=""
        style={previewStyle}
      >
        <UploadVideo
          lazy
          className={styles.mediaVideo}
          src={fullUrl}
          width={attachment.width}
          height={attachment.height}
          controls
          playsInline
          preload="metadata"
        />
      </div>
    );
  }

  return (
    <div
      className={`${styles.mediaPreview} ${styles.videoHeroCard} ${inThread ? styles.mediaPreviewThread : ''}`}
      data-video-preview=""
      style={previewStyle}
    >
      <div className={styles.mediaPreviewPixels}>
        <UploadVideo
          lazy
          className={styles.mediaVideo}
          src={fullUrl}
          width={attachment.width}
          height={attachment.height}
          preload="metadata"
          playsInline
          muted
          onLoadedMetadata={(e) => {
            const video = e.currentTarget;
            if (video.videoWidth > 0 && video.videoHeight > 0) {
              setMeasuredRatio(video.videoWidth / video.videoHeight);
            }
            const formatted = formatVideoDuration(video.duration);
            if (formatted) setDuration(formatted);
          }}
        />
      </div>

      <button
        type="button"
        className={styles.videoHeroTrigger}
        aria-label={t('chat:attachment.playVideo', 'Play video {name}', { name: attachment.name })}
        onClick={onOpen}
      >
        <span className={styles.videoPlaySpotlight} aria-hidden="true">
          <span className={styles.videoPlayInner}>
            <PlayFilledIcon size={18} />
          </span>
        </span>
      </button>

      <div className={styles.videoHeroFooter}>
        <div className={styles.videoHeroMeta}>
          <span className={styles.videoHeroName} title={attachment.name}>
            {attachment.name}
          </span>
          {(duration || attachment.size > 0) && (
            <span className={styles.videoHeroSub}>
              {[duration, attachment.size > 0 ? formatBytes(attachment.size) : null]
                .filter(Boolean)
                .join(' · ')}
            </span>
          )}
        </div>
        <div className={styles.videoHeroActions}>
          <IconButton
            size="xs"
            variant="glass"
            shape="round"
            type="button"
            aria-label={t(
              'chat:attachment.openFullscreen',
              'Open {name} in fullscreen viewer',
              { name: attachment.name },
            )}
            title={t(
              'chat:attachment.openFullscreen',
              'Open {name} in fullscreen viewer',
              { name: attachment.name },
            )}
            onClick={onOpen}
            icon={<ArrowsOutIcon size={14} aria-hidden="true" />}
          />
          <IconButton
            nativeButton={false}
            role="link"
            render={
              <a
                href={fullUrl}
                download={attachment.name}
                onClick={(e) => handleAttachmentDownloadClick(e, fullUrl, attachment.name)}
              />
            }
            size="xs"
            variant="glass"
            shape="round"
            aria-label={t('chat:attachment.download', 'Download {name}', { name: attachment.name })}
            title={t('chat:attachment.download', 'Download {name}', { name: attachment.name })}
            icon={<DownloadIcon size={14} aria-hidden="true" />}
          />
        </div>
      </div>
    </div>
  );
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
  isLast?: boolean;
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
  onToggleReaction?: (messageId: string, emoji: string) => void;
  disableCopyLink?: boolean;
  onRetryDelivery?: (messageId: string) => void;
  onRetryAgentTurn?: (messageId: string) => void | Promise<void>;
  onContinueMentionRelay?: (messageId: string) => void | Promise<void>;
  onFetchRawThread?: (
    messageId: string,
    options?: { download?: boolean; fallbackCliId?: string; fallbackSessionId?: string },
  ) => Promise<RawThreadExportPayload>;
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
  isLast = true,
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
  disableCopyLink = false,
  onRetryDelivery,
  onRetryAgentTurn,
  onContinueMentionRelay,
  onFetchRawThread,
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
  const rowRef = useRef<HTMLDivElement | null>(null);
  const [previewFile, setPreviewFile] = useState<{
    attachment: UploadedAttachment;
    url: string;
    botOffline: boolean;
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
  const isRasterImageAttachment = (a: UploadedAttachment) => {
    const mime = (a.mimeType || '').toLowerCase().split(';')[0]?.trim() ?? '';
    if (!mime.startsWith('image/')) return false;
    if (mime === 'image/svg+xml' || /\.svg$/i.test(a.name || '')) return false;
    if (a.previewKind === 'static-site') return false;
    return true;
  };
  const imageAttachments = attachments.filter(isRasterImageAttachment);
  const videoAttachments = attachments.filter((a) => a.mimeType.startsWith('video/'));
  const audioAttachments = attachments.filter((a) => a.mimeType.startsWith('audio/'));
  const fileAttachments = attachments.filter(
    (a) =>
      !isRasterImageAttachment(a) &&
      !a.mimeType.startsWith('video/') &&
      !a.mimeType.startsWith('audio/'),
  );

  const cardStatus = msg.card?.status;
  const showRawThreadExport = Boolean(
    onFetchRawThread && !delivery && canExportRawThread(msg, sender),
  );
  const rawThreadHints = showRawThreadExport ? extractRawThreadHints(msg, sender) : null;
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
  const parsedForwarded = useMemo(
    () => (isAgent ? null : parseForwardedMessageContent(msg.content)),
    [isAgent, msg.content],
  );
  const hasForwardedBlock = Boolean(parsedForwarded?.hasForwarded);
  const renderedMarkdownText = hasForwardedBlock
    ? (parsedForwarded?.userRequest ?? '')
    : msg.content;
  const showMarkdownContent =
    !(isAgent && cardStatus === 'running') && Boolean(renderedMarkdownText.trim());
  const inlineImages = useMemo(
    () =>
      showMarkdownContent
        ? resolveInlineMarkdownImages(renderedMarkdownText, attachments, serverHttp)
        : null,
    [showMarkdownContent, renderedMarkdownText, attachments, serverHttp],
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
  const hasBubble = Boolean(showMarkdownContent || hasForwardedBlock || hasProgressCard || isEditing);
  const isStandaloneProgressSurface = Boolean(
    hasProgressCard && !showMarkdownContent && !isEditing && cardStatus !== 'completed',
  );
  const attachmentOnly = !hasBubble && hasAttachments;
  const ownBubble = isViewer && alignViewer && !attachmentOnly;
  const markdownCollapse = useMemo(
    () => ({
      messageId: msg.id,
      scope: inThread ? ('thread' as const) : ('timeline' as const),
      enabled: !isLast && !isEditing,
      own: ownBubble,
      rowRef,
    }),
    [msg.id, inThread, isLast, isEditing, ownBubble],
  );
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
      ref={rowRef}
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
                <span className={styles.authorWithStatus} data-byline-author="">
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
                  onCopyLink={
                    disableCopyLink
                      ? undefined
                      : () => {
                          const url = buildMessageLink(
                            msg.channelId,
                            msg.id,
                            isTauriDesktop() ? AUTH_SERVER_HTTP : window.location.origin,
                            AUTH_SERVER_HTTP,
                          );
                          return writeClipboardText(url);
                        }
                  }
                  onCopyRawThread={
                    showRawThreadExport && onFetchRawThread
                      ? () =>
                          copyMessageRawThread(() =>
                            onFetchRawThread(msg.id, {
                              fallbackCliId: rawThreadHints?.cliId,
                              fallbackSessionId: rawThreadHints?.sessionId,
                            }),
                          )
                      : undefined
                  }
                  onDownloadRawThread={
                    showRawThreadExport && onFetchRawThread
                      ? () =>
                          downloadMessageRawThread(() =>
                            onFetchRawThread(msg.id, {
                              download: true,
                              fallbackCliId: rawThreadHints?.cliId,
                              fallbackSessionId: rawThreadHints?.sessionId,
                            }),
                          )
                      : undefined
                  }
                  onReact={
                    onToggleReaction ? (emoji) => onToggleReaction(msg.id, emoji) : undefined
                  }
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
              progressCard={hasProgressCard}
            >
              {replyQuote}
              {hasBubble && (
                <div
                  className={styles.messageBubble}
                  data-message-action-anchor={delivery ? undefined : ''}
                  data-own={ownBubble || undefined}
                  data-progress-card={hasProgressCard || undefined}
                  data-progress-standalone={isStandaloneProgressSurface || undefined}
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
                      {hasForwardedBlock && parsedForwarded && (
                        <ForwardedMessagesBlock parsed={parsedForwarded} />
                      )}
                      {showMarkdownContent && (
                        <>
                          <BuzzMessageMarkdown
                            content={inlineImages ? inlineImages.content : renderedMarkdownText}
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
                            collapse={markdownCollapse}
                          />
                          {isAgent && cardStatus !== 'running' && (
                            <>
                              <MessageDeliverablesBar content={msg.content} />
                              <TurnUsageChip usage={msg.card?.usage} botId={msg.senderId} />
                            </>
                          )}
                        </>
                      )}
                    </>
                  )}

                  {!delivery && (
                    <MessageReactions
                      reactions={msg.reactions}
                      currentUserId={currentUserId}
                      participantMap={participantMap}
                      onToggle={
                        onToggleReaction ? (emoji) => onToggleReaction(msg.id, emoji) : undefined
                      }
                    />
                  )}
                </div>
              )}

              {hasVisibleAttachments && (
                <div className={styles.messageAttachments} data-message-attachments="">
                  {visibleImageAttachments.length > 0 && (
                    <div className={styles.imageGroup}>
                      {visibleImageAttachments.length >= 2 ? (
                        <ImageFilmstrip
                          images={visibleImageAttachments}
                          allAttachments={attachments}
                          serverHttp={serverHttp}
                          inThread={inThread}
                          onOpenMedia={onOpenMedia}
                        />
                      ) : (
                        <div
                          className={styles.imageList}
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
                                variant="single"
                                intrinsicWidth={att.width}
                                intrinsicHeight={att.height}
                                onClick={() => onOpenMedia?.(attachments, att.id)}
                              />
                            );
                          })}
                        </div>
                      )}
                    </div>
                  )}

                  {videoAttachments.map((att) => {
                    const fullUrl = resolveAttachmentSource(att.url, serverHttp);
                    return (
                      <VideoPreviewCard
                        key={att.id}
                        attachment={att}
                        fullUrl={fullUrl}
                        inThread={inThread}
                        onOpen={onOpenMedia ? () => onOpenMedia(attachments, att.id) : undefined}
                      />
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
                        const caps = resolveAttachmentCapabilities(att);
                        const previewCategory = classifyAttachmentPreview(att);
                        if (previewCategory !== null) {
                          const isStaticSite = att.previewKind === 'static-site';
                          const isHostedSnapshot = caps.isHostedBundle;
                          const isPureTunnel = caps.isLiveTunnel;
                          const fileDownloadUrl =
                            caps.kind === 'file' && caps.downloadUrl
                              ? resolveAttachmentSource(caps.downloadUrl, serverHttp) || fullUrl
                              : fullUrl;
                          const boundBotId = att.staticMeta?.botId || (isAgent ? msg.senderId : undefined);
                          const boundParticipant =
                            (boundBotId ? participantMap?.get(boundBotId) : undefined) ??
                            (boundBotId === msg.senderId ? sender : undefined);
                          const isBotOffline = Boolean(
                            isPureTunnel &&
                              boundParticipant &&
                              boundParticipant.status === 'offline',
                          );
                          const sizeText = att.size > 0 ? formatBytes(att.size) : null;
                          const metaText = isBotOffline
                            ? sizeText
                              ? `${sizeText} · ${t('chat:attachment.botOffline', 'Bot offline')}`
                              : `${t('chat:attachment.staticSite', 'Static site')} · ${t('chat:attachment.botOffline', 'Bot offline')}`
                            : isStaticSite
                              ? `${t('chat:attachment.staticSite', 'Static site')} · ${t('chat:attachment.openPreview', 'Open preview')}`
                              : sizeText
                                ? `${sizeText} · ${t('chat:attachment.clickToPreview', 'Click to preview')}`
                                : t('chat:attachment.clickToPreview', 'Click to preview');

                          return (
                            <div
                              key={att.id}
                              className={styles.filePreviewAttachment}
                              data-file-preview-attachment={att.name}
                              data-preview-category={previewCategory}
                              data-markdown-attachment={
                                previewCategory === 'markdown' ? att.name : undefined
                              }
                            >
                              <button
                                type="button"
                                className={styles.filePreviewButton}
                                aria-label={t('chat:attachment.preview', 'Preview {name}', { name: att.name })}
                                onClick={(event) => {
                                  if (event.metaKey || event.ctrlKey) {
                                    event.preventDefault();
                                    void openStaticPreviewInNewTab(att, serverHttp);
                                    return;
                                  }
                                  setPreviewFile({
                                    attachment: att,
                                    url: fullUrl,
                                    botOffline: isBotOffline,
                                  });
                                }}
                              >
                                <FileTypeIcon
                                  name={att.name}
                                  mime={att.mimeType}
                                  previewKind={att.previewKind}
                                />
                                <span className={styles.fileAttachmentBody}>
                                  <span className={styles.fileAttachmentName}>{att.name}</span>
                                  <span className={styles.fileAttachmentMeta}>{metaText}</span>
                                </span>
                              </button>
                              {isStaticSite || isPureTunnel || isHostedSnapshot ? (
                                <button
                                  type="button"
                                  className={styles.filePreviewDownload}
                                  aria-label={t('chat:attachment.openInNewTab', 'Open {name} in new tab', { name: att.name })}
                                  title={t('chat:attachment.openInNewTab', 'Open {name} in new tab', { name: att.name })}
                                  onClick={() => void openStaticPreviewInNewTab(att, serverHttp)}
                                >
                                  <ArrowUpRightIcon size={14} aria-hidden="true" />
                                </button>
                              ) : (
                                <a
                                  href={fileDownloadUrl}
                                  download={att.name}
                                  onClick={(e) => handleAttachmentDownloadClick(e, fileDownloadUrl, att.name)}
                                  className={styles.filePreviewDownload}
                                  aria-label={t('chat:attachment.download', 'Download {name}', { name: att.name })}
                                  title={t('chat:attachment.download', 'Download {name}', { name: att.name })}
                                >
                                  <DownloadIcon size={14} aria-hidden="true" />
                                </a>
                              )}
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
                            data-file-download-attachment={att.name}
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

          {!delivery && isAgent && (
            <MentionRelayPausedBar
              messageId={msg.id}
              adapterMeta={msg.adapterMeta}
              onContinue={onContinueMentionRelay}
            />
          )}

          {!delivery && !hasBubble && (
            <MessageReactions
              reactions={msg.reactions}
              currentUserId={currentUserId}
              participantMap={participantMap}
              onToggle={
                onToggleReaction ? (emoji) => onToggleReaction(msg.id, emoji) : undefined
              }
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
      <FilePreviewDialog
        attachment={previewFile?.attachment ?? null}
        url={previewFile?.url ?? null}
        serverHttp={serverHttp}
        botOffline={previewFile?.botOffline ?? false}
        onClose={() => setPreviewFile(null)}
      />
    </div>
  );
});
