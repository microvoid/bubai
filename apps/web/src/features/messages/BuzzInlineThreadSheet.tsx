import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { MessageMention } from '@bubai/chat-client';
import { serializeMessagePreview } from '@bubx/bot-adapters/workshop';
import { XIcon } from '../../design-system/icons/index';
import { Checkbox } from '../../design-system/ui/Checkbox';
import { calendarDay, toUnixSeconds } from '../../shared/datetime';
import { translate } from '../../shared/i18n';
import { BuzzMessageRow, type BuzzMessageRowProps } from './BuzzMessageRow';
import { ResizableThreadPanel } from './ResizableThreadPanel';
import { continuesMessageGroup } from './message-grouping';
import styles from './Messages.module.css';
import {
  ProseMirrorComposer,
  type ProseMirrorComposerHandle,
  type UploadedAttachment,
} from './ProseMirrorComposer';
import type { MentionCandidate } from '../conversation/MentionCompletions';
import type { ChatMessage, MessageFocus, Participant } from './types';

export interface BuzzInlineThreadSheetProps {
  open: boolean;
  channelName: string;
  compose: boolean;
  approvalActions?: (reply: ChatMessage) => ReactNode;
  root: ChatMessage | null;
  replies: readonly ChatMessage[];
  channelMessages?: readonly ChatMessage[];
  quotedMessages?: readonly ChatMessage[];
  resolvingReplyIds?: ReadonlySet<string>;
  loading?: boolean;
  loadError?: string | null;
  onRetryLoad?: () => void;
  onJumpToMessage?: (msg: ChatMessage) => void;
  messageFocus?: MessageFocus;
  participants: readonly Participant[];
  mentionCandidates?: readonly MentionCandidate[];
  currentUserId: string;
  serverHttp: string;
  editingMessageId: string | null;
  editingDraft: string;
  onEditingDraftChange: (value: string) => void;
  onStartEdit: (msg: ChatMessage) => void;
  onSaveEdit: (messageId: string) => void;
  onCancelEdit: () => void;
  onDelete: (messageId: string) => void;
  onTogglePin: (msg: ChatMessage) => void;
  onToggleReaction: (messageId: string, emoji: string) => void;
  onRetryDelivery?: (messageId: string) => void;
  onRetryAgentTurn?: (messageId: string) => void | Promise<void>;
  onContinueMentionRelay?: (messageId: string) => void | Promise<void>;
  onFetchRawThread?: BuzzMessageRowProps['onFetchRawThread'];
  onOpenTerminal: (sessionId: string) => void;
  onOpenMedia: (attachments: readonly UploadedAttachment[], selectedId: string) => void;
  onOpenAgentProfile?: (agentId: string) => void;
  onUploadFile: (file: File) => Promise<UploadedAttachment | null>;
  onSendReply: (
    text: string,
    attachments: UploadedAttachment[],
    messageId: string,
    replyToId?: string,
    share?: boolean,
    mentions?: MessageMention[],
  ) => Promise<boolean | void>;
  onClose: () => void;
}

export function BuzzInlineThreadSheet({
  open, channelName, compose, approvalActions,
  root,
  replies,
  channelMessages,
  quotedMessages,
  resolvingReplyIds,
  loading = false,
  loadError = null,
  onRetryLoad,
  onJumpToMessage,
  messageFocus,
  participants,
  mentionCandidates,
  currentUserId,
  serverHttp,
  editingMessageId,
  editingDraft,
  onEditingDraftChange,
  onStartEdit,
  onSaveEdit,
  onCancelEdit,
  onDelete,
  onTogglePin,
  onToggleReaction,
  onRetryDelivery,
  onRetryAgentTurn,
  onContinueMentionRelay,
  onFetchRawThread,
  onOpenTerminal,
  onOpenMedia,
  onOpenAgentProfile,
  onUploadFile,
  onSendReply,
  onClose,
}: BuzzInlineThreadSheetProps) {
  const { t } = useTranslation(['chat', 'common']);
  const [replyTarget, setReplyTarget] = useState<ChatMessage | null>(null);
  const [share, setShare] = useState(false);
  const [newReplies, setNewReplies] = useState(false);
  const [jumpHighlightId, setJumpHighlightId] = useState<string | null>(null);
  const jumpHighlightTimerRef = useRef<number | null>(null);
  const scrollerRef = useRef<HTMLElement | null>(null);
  const placedFocus = useRef<number | undefined>(undefined);
  const initialScrolledRootRef = useRef<string | null>(null);
  const followBottomRef = useRef(true);
  const userScrolledRef = useRef(false);
  const lastScrollTopRef = useRef(0);
  const threadComposerRef = useRef<ProseMirrorComposerHandle | null>(null);
  const handleMentionParticipant = useCallback(
    (p: { id: string; name: string; role: 'human' | 'agent' }) => {
      threadComposerRef.current?.insertMention(p);
    },
    [],
  );

  const participantMap = useMemo(
    () => new Map(participants.map((p) => [p.id, p])),
    [participants],
  );

  const replyLookup = useMemo(() => {
    const map = new Map<string, ChatMessage>();
    if (quotedMessages) {
      for (const msg of quotedMessages) map.set(msg.id, msg);
    }
    if (channelMessages) {
      for (const msg of channelMessages) {
        map.set(msg.id, msg);
        for (const preview of msg.replyPreviews ?? []) {
          if (!map.has(preview.id)) map.set(preview.id, preview);
        }
      }
    }
    if (root) map.set(root.id, root);
    for (const reply of replies) map.set(reply.id, reply);
    return map;
  }, [channelMessages, quotedMessages, replies, root]);

  const clearJumpHighlight = () => {
    if (jumpHighlightTimerRef.current !== null) {
      window.clearTimeout(jumpHighlightTimerRef.current);
      jumpHighlightTimerRef.current = null;
    }
    setJumpHighlightId(null);
  };

  useEffect(() => () => {
    if (jumpHighlightTimerRef.current !== null) {
      window.clearTimeout(jumpHighlightTimerRef.current);
      jumpHighlightTimerRef.current = null;
    }
  }, []);

  // Reset reply target & highlight state when switching threads
  useEffect(() => {
    setReplyTarget(null);
    setShare(false);
    setNewReplies(false);
    clearJumpHighlight();
    prevReplyCount.current = 0;
    initialScrolledRootRef.current = null;
    followBottomRef.current = !messageFocus;
    userScrolledRef.current = Boolean(messageFocus);
    lastScrollTopRef.current = 0;
  }, [root?.id, open]);

  // Default scroll to latest reply when opening a thread without an explicit messageFocus
  useEffect(() => {
    if (!open || !root?.id || messageFocus || replies.length === 0) return;
    if (initialScrolledRootRef.current === root.id) return;

    let frame = 0;
    let attempts = 0;
    const settleToBottom = () => {
      const el = scrollerRef.current;
      const rows = el?.querySelector<HTMLElement>('[data-thread-rows]');
      if ((!el || !rows || rows.getBoundingClientRect().height === 0) && attempts++ < 30) {
        frame = requestAnimationFrame(settleToBottom);
        return;
      }
      if (!el) return;
      followBottomRef.current = true;
      userScrolledRef.current = false;
      el.scrollTop = el.scrollHeight;
      lastScrollTopRef.current = el.scrollTop;
      initialScrolledRootRef.current = root.id;
      frame = requestAnimationFrame(() => {
        if (scrollerRef.current && followBottomRef.current && !userScrolledRef.current) {
          scrollerRef.current.scrollTop = scrollerRef.current.scrollHeight;
          lastScrollTopRef.current = scrollerRef.current.scrollTop;
        }
      });
    };
    frame = requestAnimationFrame(settleToBottom);
    return () => {
      cancelAnimationFrame(frame);
    };
  }, [messageFocus, open, replies.length, root?.id]);

  // Stick-to-bottom observer for in-place reply expansion (e.g. Agent card -> full reply)
  useEffect(() => {
    if (!open) return;
    if (typeof ResizeObserver === 'undefined') return;
    const el = scrollerRef.current;
    const rows = el?.querySelector<HTMLElement>('[data-thread-rows]');
    if (!el || !rows) return;

    const observer = new ResizeObserver(() => {
      const current = scrollerRef.current;
      if (!current) return;
      if (followBottomRef.current && !userScrolledRef.current && !messageFocus) {
        const dist = current.scrollHeight - current.clientHeight - current.scrollTop;
        if (dist > 1) {
          current.scrollTop = current.scrollHeight;
          lastScrollTopRef.current = current.scrollTop;
        }
      }
    });
    observer.observe(rows);
    observer.observe(el);
    return () => observer.disconnect();
  }, [messageFocus, open, root?.id, replies.length]);

  useEffect(() => {
    if (!open || !messageFocus || messageFocus.sequence === placedFocus.current ||
        !replies.some((reply) => reply.id === messageFocus.id)) return;

    followBottomRef.current = false;
    userScrolledRef.current = true;
    let frame = 0;
    let attempts = 0;
    const reveal = () => {
      const row = scrollerRef.current?.querySelector<HTMLElement>(
        `[data-message-id="${CSS.escape(messageFocus.id)}"]`,
      );
      if ((!row || row.getBoundingClientRect().height === 0) && attempts++ < 30) {
        frame = requestAnimationFrame(reveal);
        return;
      }
      placedFocus.current = messageFocus.sequence;
      if (scrollerRef.current && row) {
        scrollRowIntoContainer(scrollerRef.current, row);
        lastScrollTopRef.current = scrollerRef.current.scrollTop;
      }
    };
    frame = requestAnimationFrame(reveal);
    return () => cancelAnimationFrame(frame);
  }, [messageFocus, open, replies]);

  // Keep viewport at the bottom when new replies arrive (including own replies)
  const prevReplyCount = useRef(0);
  useEffect(() => {
    if (prevReplyCount.current > 0 && replies.length > prevReplyCount.current) {
      const newest = replies[replies.length - 1];
      if (newest) {
        const isOwnReply = newest.senderRole === 'human' && newest.senderId === currentUserId;
        const el = scrollerRef.current;
        if (!followBottomRef.current && !isOwnReply) setNewReplies(true);
        if (el && (followBottomRef.current || isOwnReply)) {
          followBottomRef.current = true;
          userScrolledRef.current = false;
          requestAnimationFrame(() => {
            if (scrollerRef.current && followBottomRef.current && !userScrolledRef.current) {
              scrollerRef.current.scrollTop = scrollerRef.current.scrollHeight;
              lastScrollTopRef.current = scrollerRef.current.scrollTop;
            }
          });
        }
      }
    }
    prevReplyCount.current = replies.length;
  }, [currentUserId, replies]);

  const replyCount = Math.max(replies.length, root?.replyCount ?? 0);
  const description =
    replyCount > 0
      ? t(
          'chat:message.threadReplies',
          '{count, plural, =0 {No replies} one {# reply} other {# replies}}',
          { count: replyCount },
        )
      : undefined;

  const jumpToMessage = (targetId: string, quoted?: ChatMessage) => {
    const el = scrollerRef.current;
    const row = el?.querySelector<HTMLElement>(
      `[data-message-id="${CSS.escape(targetId)}"]`,
    );
    if (el && row) {
      followBottomRef.current = false;
      userScrolledRef.current = true;
      scrollRowIntoContainer(el, row, 'smooth');
      clearJumpHighlight();
      requestAnimationFrame(() => {
        setJumpHighlightId(targetId);
        jumpHighlightTimerRef.current = window.setTimeout(() => {
          setJumpHighlightId(null);
          jumpHighlightTimerRef.current = null;
        }, 2200);
      });
      return;
    }
    const target = quoted ?? replyLookup.get(targetId);
    if (target && onJumpToMessage) {
      onJumpToMessage(target);
    }
  };

  const isShareLinkMessage = (msg: ChatMessage | undefined) =>
    Boolean(msg?.content?.startsWith('[View thread reply](#channel='));

  const hasQuoteFor = (msg: ChatMessage | undefined) =>
    Boolean(msg?.replyToId && msg.replyToId !== root?.id && !isShareLinkMessage(msg));

  const renderReplyQuote = (msg: ChatMessage | undefined): ReactNode => {
    if (!hasQuoteFor(msg) || !msg?.replyToId) return null;
    const quoted = replyLookup.get(msg.replyToId);
    if (quoted) {
      const quotedAuthor =
        participantMap.get(quoted.senderId)?.name || quoted.senderId;
      const quotedExcerpt = replyTargetExcerpt(quoted);
      return (
        <button
          type="button"
          className={styles.replyQuote}
          data-reply-quote=""
          data-reply-target-id={quoted.id}
          onClick={() => jumpToMessage(quoted.id, quoted)}
          title={quotedExcerpt ? `${quotedAuthor}: ${quotedExcerpt}` : quotedAuthor}
        >
          <span className={styles.replyQuoteAuthor}>{quotedAuthor}</span>
          {quotedExcerpt && (
            <span className={styles.replyQuoteText}>{quotedExcerpt}</span>
          )}
        </button>
      );
    }
    if (loading || resolvingReplyIds?.has(msg.replyToId)) {
      return null;
    }
    return (
      <div
        className={styles.replyQuote}
        data-reply-quote=""
        data-reply-quote-missing=""
      >
        <span className={styles.replyQuoteText}>
          {t('chat:thread.originalUnavailable', 'Original message unavailable')}
        </span>
      </div>
    );
  };

  const renderReplies = (): ReactNode =>
    replies.map((row, index) => {
      const prev = replies[index - 1];
      const next = replies[index + 1];
      const hasQuote = hasQuoteFor(row);
      const nextHasQuote = hasQuoteFor(next);

      const stackPrevious = !hasQuote && continuesMessageGroup(prev, row);
      const stackNext = next
        ? !nextHasQuote && continuesMessageGroup(row, next)
        : false;
      const day =
        index > 0 &&
        calendarDay(toUnixSeconds(prev!.createdAt)) !==
          calendarDay(toUnixSeconds(row.createdAt));

      const sender = participantMap.get(row.senderId);
      const layout = stackPrevious ? 'continuation' : 'thread';
      const replyQuote = renderReplyQuote(row);

      return (
        <li key={row.id} className={styles.replyItem}>
          <BuzzMessageRow
            msg={row}
            sender={sender}
            participantMap={participantMap}
            currentUserId={currentUserId}
            serverHttp={serverHttp}
            layout={layout}
            stackPrevious={stackPrevious}
            stackNext={stackNext}
            day={day}
            inThread
            isLast={index === replies.length - 1}
            highlighted={row.id === messageFocus?.id || row.id === jumpHighlightId}
            replyQuote={replyQuote}
            isEditing={editingMessageId === row.id}
            editingDraft={editingDraft}
            onEditingDraftChange={onEditingDraftChange}
            onStartEdit={onStartEdit}
            onSaveEdit={onSaveEdit}
            onCancelEdit={onCancelEdit}
            onDelete={onDelete}
            onTogglePin={onTogglePin}
            onToggleReaction={onToggleReaction}
            onRetryDelivery={onRetryDelivery}
            onRetryAgentTurn={onRetryAgentTurn}
            onContinueMentionRelay={onContinueMentionRelay}
            onFetchRawThread={onFetchRawThread}
            onReply={() => setReplyTarget(row)}
            onOpenTerminal={onOpenTerminal}
            onOpenMedia={onOpenMedia}
            onOpenAgentProfile={onOpenAgentProfile}
            onMentionParticipant={handleMentionParticipant}
          />
          {row.card?.status === 'waiting_approval' && approvalActions?.(row)}
        </li>
      );
    });

  const targetAuthor = replyTarget
    ? participantMap.get(replyTarget.senderId)?.name || replyTarget.senderId
    : '';

  if (!open || !root) return null;
  const excerpt = replyTargetExcerpt(root).split('\n')[0];
  return (
    <ResizableThreadPanel>
      <header className={styles.topicHeader}>
        <button
          className={styles.topicBack}
          type="button"
          onClick={onClose}
          aria-label={`${channelName} — ${t('chat:thread.backToChannel', 'Back to channel')}`}
        >
          <span aria-hidden="true">‹</span> {channelName}
        </button>
        <strong>{t('common:nav.thread', 'Thread')}</strong>
        <span>
          {channelName} · {description || t('chat:thread.newConversation', 'New conversation')}
        </span>
        <button
          type="button"
          onClick={onClose}
          aria-label={t('chat:thread.closeThread', 'Close thread')}
        >
          <XIcon size={18} />
        </button>
      </header>
          <div className={styles.threadHistoryFrame} data-thread-history-frame="">
            <section
              ref={scrollerRef}
              data-message-scroller=""
              data-base-ui-swipe-ignore=""
              className={styles.threadHistory}
              aria-label={t('chat:thread.messagesAria', 'Thread messages')}
              tabIndex={0}
              onTouchMove={() => { userScrolledRef.current = true; }}
              onWheel={(event) => {
                if (event.deltaY < 0) userScrolledRef.current = true;
              }}
              onPointerDown={(event) => {
                if (event.target === event.currentTarget) {
                  const rect = event.currentTarget.getBoundingClientRect();
                  if (event.clientX >= rect.left + event.currentTarget.clientWidth) {
                    userScrolledRef.current = true;
                  }
                }
              }}
              onKeyDown={(event) => {
                if (event.key === 'ArrowUp' || event.key === 'PageUp' || event.key === 'Home') {
                  userScrolledRef.current = true;
                }
              }}
              onScroll={(event) => {
                const el = event.currentTarget;
                if (el.scrollTop < lastScrollTopRef.current - 2) {
                  userScrolledRef.current = true;
                }
                const atBottom = el.scrollHeight - el.clientHeight - el.scrollTop < 80;
                if (atBottom) {
                  setNewReplies(false);
                  followBottomRef.current = true;
                  userScrolledRef.current = false;
                } else if (followBottomRef.current && !userScrolledRef.current && !messageFocus) {
                  el.scrollTop = el.scrollHeight;
                } else {
                  followBottomRef.current = false;
                }
                lastScrollTopRef.current = el.scrollTop;
              }}
            >
              <div data-thread-rows="">
                <div className={styles.threadRootWrap} data-thread-root="">
                  <BuzzMessageRow
                    msg={root}
                    sender={participantMap.get(root.senderId)}
                    participantMap={participantMap}
                    currentUserId={currentUserId}
                    serverHttp={serverHttp}
                    layout="thread"
                    inThread
                    isLast={replies.length === 0}
                    highlighted={root.id === jumpHighlightId}
                    replyQuote={renderReplyQuote(root)}
                    isEditing={editingMessageId === root.id}
                    editingDraft={editingDraft}
                    onEditingDraftChange={onEditingDraftChange}
                    onStartEdit={onStartEdit}
                    onSaveEdit={onSaveEdit}
                    onCancelEdit={onCancelEdit}
                    onDelete={onDelete}
                    onTogglePin={onTogglePin}
                    onToggleReaction={onToggleReaction}
                    onRetryDelivery={onRetryDelivery}
                    onRetryAgentTurn={onRetryAgentTurn}
                    onContinueMentionRelay={onContinueMentionRelay}
                    onFetchRawThread={onFetchRawThread}
                    onReply={() => setReplyTarget(null)}
                    onOpenTerminal={onOpenTerminal}
                    onOpenMedia={onOpenMedia}
                    onOpenAgentProfile={onOpenAgentProfile}
                    onMentionParticipant={handleMentionParticipant}
                  />
                </div>

                {replyCount > 0 && (
                  <div className={styles.threadRepliesDivider}>
                    <span>{description}</span>
                  </div>
                )}

                {loading && replies.length === 0 && (root.replyCount ?? 0) > 0 && (
                  <div className={styles.threadStatusNotice} role="status">
                    {t('chat:thread.loadingReplies', 'Loading replies...')}
                  </div>
                )}

                {loadError && replies.length === 0 && (
                  <div className={styles.threadStatusNotice} role="alert">
                    <span>{loadError}</span>
                    {onRetryLoad && (
                      <button type="button" className={styles.threadRetryButton} onClick={onRetryLoad}>
                        {t('common:actions.retry', 'Retry')}
                      </button>
                    )}
                  </div>
                )}

                <ol className={styles.threadList}>{renderReplies()}</ol>

                <div className={styles.timelineEnd} data-thread-end="" aria-hidden="true" />
              </div>
            </section>
          </div>

          {newReplies && <button type="button" className={styles.newReplies} onClick={() => {
            const el = scrollerRef.current;
            if (el) el.scrollTop = el.scrollHeight;
            followBottomRef.current = true;
            userScrolledRef.current = false;
            setNewReplies(false);
          }}>{t('chat:thread.newReplies', 'New replies ↓')}</button>}
          <div className={styles.topicFooter}>
            <ProseMirrorComposer
              composerRef={threadComposerRef}
              composerLocation="thread"
              candidates={mentionCandidates ?? participants}
              draftScope={JSON.stringify([currentUserId, root?.id, replyTarget?.id])}
              serverHttp={serverHttp}
              onUploadFile={onUploadFile}
              autoFocus={compose || Boolean(replyTarget)}
              replyContext={
                replyTarget
                  ? {
                      author: targetAuthor,
                      excerpt: replyTargetExcerpt(replyTarget),
                      onCancel: () => setReplyTarget(null),
                    }
                  : null
              }
              onSend={(text, attachments, messageId, mentions) => {
                followBottomRef.current = true;
                userScrolledRef.current = false;
                return onSendReply(text, attachments, messageId, replyTarget?.id, share, mentions);
              }}
              isMessageAccepted={(id) => replies.some((row) =>
                row.id === id && row.channelId === root.channelId && row.threadId === root.id &&
                row.replyToId === replyTarget?.id && row.senderRole === 'human' && row.senderId === currentUserId
              )}
              onDraftAccepted={(draftCleared) => {
                if (!draftCleared) return;
                setShare(false);
                setReplyTarget((current) => (current?.id === replyTarget?.id ? null : current));
              }}
              placeholder={
                replyTarget
                  ? t('chat:thread.replyToAuthor', 'Reply to {author}...', {
                      author: targetAuthor,
                    })
                  : t('chat:thread.replyToExcerpt', 'Reply to “{excerpt}”…', {
                      excerpt: excerpt.slice(0, 52),
                    })
              }
            />
            <div className={styles.shareReply}>
              <Checkbox
                size="sm"
                checked={share}
                onCheckedChange={(checked) => setShare(Boolean(checked))}
                label={t('chat:thread.alsoSendToChannel', 'Also send to {channel}', {
                  channel: channelName,
                })}
              />
            </div>
          </div>
    </ResizableThreadPanel>
  );
}

function scrollRowIntoContainer(
  container: HTMLElement,
  row: HTMLElement,
  behavior: ScrollBehavior = 'auto',
): void {
  const containerRect = container.getBoundingClientRect();
  const rowRect = row.getBoundingClientRect();
  const delta = rowRect.top - containerRect.top - (container.clientHeight - rowRect.height) / 2;
  const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight);
  const targetTop = Math.max(0, Math.min(maxScroll, container.scrollTop + delta));
  const prefersReducedMotion =
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (behavior === 'smooth' && !prefersReducedMotion) {
    container.scrollTo({ top: targetTop, behavior: 'smooth' });
  } else {
    container.scrollTop = targetTop;
  }
}

export function replyTargetExcerpt(target: Pick<ChatMessage, 'content' | 'card' | 'attachments'>): string {
  const text = serializeMessagePreview(target.content, { maxLength: 160 });
  if (text) return text;
  const cardText = target.card?.title?.trim() || target.card?.summary?.trim();
  if (cardText) return cardText;
  if (target.attachments && target.attachments.length > 0) {
    return translate('chat:message.attachmentFallback', '[attachment]');
  }
  return '';
}
