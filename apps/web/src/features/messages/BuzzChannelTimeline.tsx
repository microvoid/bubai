/**
 * Virtualized channel timeline with Buzz's Virtua Virtualizer, stick-to-bottom
 * locking across async height changes, prepend anchor preservation,
 * bottom-follow-only-at-bottom, and JumpToLatestButton.
 *
 * Adapted from references/buzz-app/src/features/messages/ChannelTimeline.tsx.
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { useTranslation } from 'react-i18next';
import { serializeMessagePreview } from '@bubx/bot-adapters/workshop';
import { Virtualizer, type VirtualizerHandle } from 'virtua';
import { behindActiveOverlay } from '../../design-system/overlayLayer';
import { Button } from '../../design-system/ui/Button';
import { calendarDay, toUnixSeconds } from '../../shared/datetime';
import { translate } from '../../shared/i18n';
import { BuzzMessageRow, type BuzzMessageRowProps } from './BuzzMessageRow';
import { JumpToLatestButton } from './JumpToLatestButton';
import { continuesMessageGroup } from './message-grouping';
import styles from './Messages.module.css';
import type { UploadedAttachment } from './ProseMirrorComposer';
import type { ChatMessage, MessageFocus, Participant } from './types';
import { getActiveNarrativeText, isVerboseRawCommand } from './progress-narrative';

import {
  countMessagesAfter, measureVisibleRows,
  type TimelineReadingState, type ReadingAnchor, type ReadingPosition,
} from './timeline-reading';
export type { TimelineReadingState } from './timeline-reading';

const BOTTOM_THRESHOLD_PX = 80;
const MAX_CACHED_CHANNELS = 24;

type VirtualizerCache = VirtualizerHandle['cache'];
interface CachedTimelineGeometry {
  width: number;
  firstId: string;
  count: number;
  cache: VirtualizerCache;
}

// Retain measured Virtua row sizes per channel so switching back on mobile/desktop
// restores exact layout on frame 1 instead of re-estimating from 40px defaults.
const channelVirtualizerCache = new Map<string, CachedTimelineGeometry>();
// Remember the last measured non-zero timeline width so switching channels can mount
// Virtua immediately on frame 1 without waiting for a post-mount ResizeObserver pass.
let lastMeasuredTimelineWidth = 0;

function rememberChannelGeometry(channelId: string, entry: CachedTimelineGeometry) {
  channelVirtualizerCache.delete(channelId);
  channelVirtualizerCache.set(channelId, entry);
  while (channelVirtualizerCache.size > MAX_CACHED_CHANNELS) {
    const oldest = channelVirtualizerCache.keys().next().value;
    if (oldest === undefined) break;
    channelVirtualizerCache.delete(oldest);
  }
}

export interface FormattedReplyPreview {
  text: string;
  status?: 'running' | 'failed';
}

export function formatReplyPreview(reply: ChatMessage): FormattedReplyPreview {
  const card = reply.card;
  if (card?.status === 'running') {
    const rawActiveLabel = card.progress?.activeLabel?.trim();
    const activeLabel =
      rawActiveLabel && !isVerboseRawCommand(rawActiveLabel)
        ? rawActiveLabel
        : undefined;
    const activeNarrative = getActiveNarrativeText(card.progress);
    const previewLabel = activeLabel || activeNarrative;
    if (previewLabel) {
      return {
        text: translate('chat:message.thinkingPreview', 'Thinking · {label}', {
          label: previewLabel,
        }),
        status: 'running',
      };
    }
    if (card.phase === 'connecting') {
      return {
        text: translate('common:status.connecting', 'Connecting...'),
        status: 'running',
      };
    }
    return {
      text: translate('agents:status.thinking', 'Thinking...'),
      status: 'running',
    };
  }

  if (card?.status === 'waiting_approval') {
    return { text: translate('agents:progress.status.waitingApproval', 'Waiting for approval') };
  }
  const trimmedContent =
    serializeMessagePreview(reply.content, {
      attachments: reply.attachments,
      maxLength: 200,
    }) ?? '';
  if (
    !trimmedContent &&
    (card?.status === 'failed' ||
      card?.status === 'timeout' ||
      card?.status === 'dispatch_failed' ||
      card?.status === 'interrupted')
  ) {
    const summary = card.summary?.trim();
    const label =
      card.status === 'interrupted'
        ? translate('agents:progress.status.interrupted', 'Interrupted')
        : translate('agents:progress.status.failed', 'Execution failed');
    return {
      text: summary && !summary.startsWith('botmux:') ? `${label} · ${summary}` : label,
      status: 'failed',
    };
  }

  const text =
    trimmedContent ||
    reply.attachments?.map((attachment) => attachment.name).join(', ') ||
    translate('chat:message.fallbackLabel', 'Message');
  return { text };
}

function positionAt(scroller: HTMLElement): ReadingPosition {
  const bottom =
    scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop <
    BOTTOM_THRESHOLD_PX;
  const { anchor } = measureVisibleRows(
    scroller.querySelectorAll<HTMLElement>('[data-message-id]'),
    scroller.getBoundingClientRect(),
  );
  return anchor ? { bottom, anchor } : { bottom };
}

function alignReadingAnchor(element: HTMLElement, anchor: ReadingAnchor): boolean {
  const row = element.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(anchor.id)}"]`);
  if (!row) return false;
  const box = row.getBoundingClientRect();
  if (!box.height) return false;
  // An edit may shorten the message itself; keep its last pixel in view in that case.
  const target = Math.max(1 - box.height, anchor.y);
  const drift = box.top - element.getBoundingClientRect().top - target;
  if (Math.abs(drift) <= 1) return true;
  element.scrollTop += drift;
  return false;
}

export interface BuzzChannelTimelineProps {
  channelId: string;
  messages: readonly ChatMessage[];
  participants: readonly Participant[];
  currentUserId: string;
  serverHttp: string;
  hasMore: boolean;
  loadingMore: boolean;
  onLoadOlder: () => void;
  activeThreadRootId: string | null;
  messageFocus?: MessageFocus;
  unreadSince?: number | null;
  firstUnreadMessageId?: string | null;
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
  onOpenThread: (messageId: string, compose?: boolean) => void;
  onOpenReply: (message: ChatMessage) => void;
  onOpenTerminal: (sessionId: string) => void;
  onOpenMedia?: (attachments: readonly UploadedAttachment[], selectedId: string) => void;
  onOpenAgentProfile?: (agentId: string) => void;
  onMentionParticipant?: (participant: { id: string; name: string; role: 'human' | 'agent' }) => void;
  emptyState: ReactNode;
  readingState: TimelineReadingState;
  historyStatus: 'loading' | 'ready' | 'error';
  hasHistoryPage: boolean;
  readTrackingEnabled?: boolean;
  gapBeforeId?: string;
  onRetryHistory: () => void;
  onVisibleMessages: (ids: string[]) => void;
}

const EMPTY_MESSAGES: readonly ChatMessage[] = [];

function latestPublishedMessage(messages: readonly ChatMessage[]): ChatMessage | undefined {
  for (let index = messages.length - 1; index >= 0; index--) {
    if (!messages[index].delivery) return messages[index];
  }
}

/** Keyed by channelId (matching Buzz's ChannelTimeline) so switching channels
 * cleanly persists the outgoing position and restores the incoming channel's. */
export function BuzzChannelTimeline(props: BuzzChannelTimelineProps) {
  const { t } = useTranslation(['chat', 'common']);
  // History changes asynchronously after channel selection. Only position the
  // new timeline once its own rows arrive.
  const messages = props.messages[0]?.channelId === props.channelId ? props.messages : EMPTY_MESSAGES;
  return (
    <>
      <Timeline key={JSON.stringify([props.channelId, props.hasHistoryPage])} {...props} messages={messages} />
      {props.historyStatus === 'error' && (
        <div className={styles.historyError} data-history-error="" role="alert">
          {props.hasHistoryPage
            ? t('chat:timeline.refreshError', 'Could not refresh messages.')
            : t('chat:timeline.loadError', 'Could not load messages.')}
          <Button variant="outline" size="sm" onClick={props.onRetryHistory}>
            {t('common:actions.retry', 'Retry')}
          </Button>
        </div>
      )}
    </>
  );
}

function Timeline({
  channelId,
  messages,
  participants,
  currentUserId,
  serverHttp,
  hasMore,
  loadingMore,
  onLoadOlder,
  activeThreadRootId,
  messageFocus,
  unreadSince,
  firstUnreadMessageId,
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
  onOpenThread,
  onOpenReply,
  onOpenTerminal,
  onOpenMedia,
  onOpenAgentProfile,
  onMentionParticipant,
  emptyState,
  readingState,
  historyStatus,
  hasHistoryPage,
  readTrackingEnabled = true,
  gapBeforeId,
  onVisibleMessages,
}: BuzzChannelTimelineProps) {
  const { t } = useTranslation(['chat', 'agents']);
  const scroller = useRef<HTMLElement | null>(null);
  const edge = useRef<HTMLDivElement | null>(null);
  const endSpacer = useRef<HTMLDivElement | null>(null);
  const handle = useRef<VirtualizerHandle | null>(null);
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const widthRef = useRef(0);

  const [size, setSize] = useState(() => ({
    width: lastMeasuredTimelineWidth || channelVirtualizerCache.get(channelId)?.width || 0,
    edgeHeight: 0,
  }));
  widthRef.current = size.width;
  const cachedGeometryRef = useRef<VirtualizerCache | undefined>(undefined);
  if (cachedGeometryRef.current === undefined && size.width > 0 && messages.length > 0) {
    const cached = channelVirtualizerCache.get(channelId);
    if (
      cached &&
      cached.width === size.width &&
      cached.firstId === messages[0]?.id &&
      messages.length >= cached.count
    ) {
      cachedGeometryRef.current = cached.cache;
    }
  }
  const entryPosition = useRef(readingState.position);
  const savedPosition = useRef<ReadingPosition>(entryPosition.current ?? { bottom: true });
  const [jumpVisible, setJumpVisible] = useState(entryPosition.current?.bottom === false);
  const newMessageCount = jumpVisible
    ? countMessagesAfter(messages.filter((message) => !message.delivery), savedPosition.current.latestSeen)
    : 0;
  const tail = useRef<ChatMessage | undefined>(undefined);
  tail.current = latestPublishedMessage(messages);
  const rememberPosition = useCallback((position: ReadingPosition) => {
    const latest = tail.current;
    const latestSeen = (position.bottom || !savedPosition.current.latestSeen) && latest
      ? { id: latest.id, createdAt: latest.createdAt }
      : savedPosition.current.latestSeen;
    const next = { ...position, latestSeen };
    savedPosition.current = next;
    readingState.position = next;
  }, [readingState]);
  const settled = useRef(false);
  const follow = useRef(entryPosition.current?.bottom !== false);
  const userScrolled = useRef(false);
  const jumpingToLatest = useRef(false);
  const jumpTimer = useRef<number | undefined>(undefined);
  const scrollAnchorFrame = useRef<number>(0);
  const touchStartY = useRef<number | undefined>(undefined);
  const touchActive = useRef(false);
  const layoutAnchor = useRef<ReadingAnchor | undefined>(undefined);
  const placedFocus = useRef<number | undefined>(undefined);
  const focusPending = !!messageFocus && messageFocus.sequence !== placedFocus.current;

  const previousMessages = useRef(messages);
  const anchorId = !savedPosition.current.bottom ? savedPosition.current.anchor?.id : undefined;
  const anchorIndex = useMemo(
    () => anchorId ? messages.findIndex(message => message.id === anchorId) : -1,
    [messages, anchorId],
  );

  const isPrepending = useMemo(() => {
    const previous = previousMessages.current;
    return previous.length > 0 && messages.length > previous.length &&
      messages[0]?.id !== previous[0].id && messages.some(message => message.id === previous[0].id);
  }, [messages]);

  const participantMap = useMemo(
    () => new Map(participants.map((p) => [p.id, p])),
    [participants],
  );

  const unreadDividerId = useMemo(() => {
    if (firstUnreadMessageId !== undefined || unreadSince == null) return firstUnreadMessageId;
    return messages.find(message =>
      message.createdAt > unreadSince && message.senderId !== currentUserId)?.id;
  }, [firstUnreadMessageId, unreadSince, messages, currentUserId]);

  const reportVisibility = useRef<() => void>(() => undefined);

  const pinToBottom = useCallback((el: HTMLElement) => {
    const count = messagesRef.current.length;
    const endOffset = endSpacer.current?.offsetHeight ?? 0;
    if (handle.current && count > 0) {
      // Let Virtua drive bottom alignment in imperative mode (`z = 1`) so iOS Safari
      // does not double-count deferred `S` height shifts against raw `el.scrollTop` writes.
      void handle.current.scrollToIndex(count - 1, {
        align: 'end',
        ...(endOffset ? { offset: endOffset } : {}),
      });
      return;
    }
    el.scrollTop = el.scrollHeight;
  }, []);

  // Persist measured Virtua row heights when switching away from this channel.
  useEffect(() => {
    return () => {
      const currentHandle = handle.current;
      const currentMessages = messagesRef.current;
      const currentWidth = widthRef.current;
      if (currentHandle && currentWidth > 0 && currentMessages.length > 0) {
        rememberChannelGeometry(channelId, {
          width: currentWidth,
          firstId: currentMessages[0]!.id,
          count: currentMessages.length,
          cache: currentHandle.cache,
        });
      }
    };
  }, [channelId]);

  // Measure scroller width and edge header height so Virtua can mount immediately
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const measure = () => {
      const nextWidth = el.clientWidth;
      // Never collapse to 0 while transiently hidden (e.g. background keep-alive or
      // minimized window) so Virtua stays mounted and keeps its scroll position.
      if (nextWidth <= 0) return;
      lastMeasuredTimelineWidth = nextWidth;
      const nextEdge = edge.current?.offsetHeight ?? 0;
      setSize((prev) =>
        prev.width === nextWidth && prev.edgeHeight === nextEdge
          ? prev
          : { width: nextWidth, edgeHeight: nextEdge },
      );
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    if (edge.current) observer.observe(edge.current);
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    const el = scroller.current;
    return () => {
      if (jumpTimer.current !== undefined) clearTimeout(jumpTimer.current);
      if (scrollAnchorFrame.current) {
        cancelAnimationFrame(scrollAnchorFrame.current);
        scrollAnchorFrame.current = 0;
        if (el && !follow.current && settled.current) {
          const pos = positionAt(el);
          if (pos.anchor) rememberPosition({ bottom: false, anchor: pos.anchor });
        }
      }
    };
  }, [rememberPosition]);

  // Explicit message navigation takes priority over the place saved by a normal visit.
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el || !size.width || !messages.length || settled.current || focusPending) return;
    const anchor = !entryPosition.current?.bottom && entryPosition.current?.anchor;
    if (anchor && anchorIndex >= 0 && handle.current) {
      follow.current = false;
      userScrolled.current = true;
      layoutAnchor.current = anchor;
      handle.current.scrollToIndex(anchorIndex, { align: 'start', offset: -anchor.y });
      let frame = 0;
      let stable = 0;
      let attempts = 0;
      // Virtua initially estimates unmounted rows. Correct against the actual DOM as it measures.
      const restore = () => {
        if (layoutAnchor.current !== anchor) {
          settled.current = true;
          return;
        }
        // Wait for Virtua's microtask attach so scrollToIndex runs before DOM alignment.
        if (handle.current && !handle.current.viewportSize && ++attempts < 24) {
          frame = requestAnimationFrame(restore);
          return;
        }
        stable = alignReadingAnchor(el, anchor) ? stable + 1 : 0;
        if (stable < 2 && ++attempts < 24) {
          frame = requestAnimationFrame(restore);
          return;
        }
        // Release layoutAnchor once restored so it cannot fight subsequent iOS touch scrolls or Virtua shifts.
        if (layoutAnchor.current === anchor) {
          layoutAnchor.current = undefined;
        }
        settled.current = true;
        setJumpVisible(true);
        reportVisibility.current();
      };
      frame = requestAnimationFrame(restore);
      return () => {
        cancelAnimationFrame(frame);
        if (layoutAnchor.current === anchor) layoutAnchor.current = undefined;
      };
    }

    follow.current = true;
    userScrolled.current = false;
    pinToBottom(el);
    settled.current = true;
    rememberPosition({ bottom: true });
    setJumpVisible(false);
    const frame = requestAnimationFrame(() => {
      const current = scroller.current;
      if (!current) return;
      if (follow.current && !userScrolled.current && !focusPending) {
        const distance = current.scrollHeight - current.clientHeight - current.scrollTop;
        if (distance > 1) {
          pinToBottom(current);
        }
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [messages, anchorIndex, size.width, focusPending, pinToBottom, rememberPosition]);

  // Stick-to-bottom observer: keep pinned when Virtua commits taller list heights,
  // images finish loading, or the latest message expands in place (e.g. Agent reply).
  // Watch Virtua's committed `ol.style.height` via MutationObserver (avoiding ResizeObserver
  // loops on `<ol>`), plus viewport resizes on `el`.
  useEffect(() => {
    const el = scroller.current;
    if (!el || size.width === 0 || messages.length === 0) return;

    const listEl = el.querySelector<HTMLElement>(':scope > ol');
    if (!listEl) return;

    let lastCommittedHeight = listEl.style.height;
    const syncBottomOrAnchor = () => {
      const current = scroller.current;
      if (!current || current.closest('[inert],[aria-hidden="true"]')) return;
      if (layoutAnchor.current) {
        if (!touchActive.current) {
          alignReadingAnchor(current, layoutAnchor.current);
        }
      } else if (follow.current && !userScrolled.current && !focusPending && !jumpingToLatest.current) {
        const distanceFromBottom =
          current.scrollHeight - current.clientHeight - current.scrollTop;
        if (distanceFromBottom > 1) {
          pinToBottom(current);
        }
        setJumpVisible(false);
      }
    };

    const mutationObserver =
      typeof MutationObserver !== 'undefined'
        ? new MutationObserver(() => {
            if (listEl.style.height === lastCommittedHeight) return;
            lastCommittedHeight = listEl.style.height;
            syncBottomOrAnchor();
          })
        : null;
    mutationObserver?.observe(listEl, { attributes: true, attributeFilter: ['style'] });

    const resizeObserver =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(syncBottomOrAnchor)
        : null;
    resizeObserver?.observe(el);

    return () => {
      mutationObserver?.disconnect();
      resizeObserver?.disconnect();
    };
  }, [size.width, messages.length, focusPending, pinToBottom]);

  // Handle list mutations after initial settle: prepends, appends, and in-place tail updates
  useLayoutEffect(() => {
    const previous = previousMessages.current;
    previousMessages.current = messages;
    if (previous === messages) return;
    let frame = 0;
    let activeAnchor: ReadingAnchor | undefined;
    if (!focusPending && settled.current && messages.length && scroller.current) {
      const el = scroller.current;
      const latest = messages[messages.length - 1];
      const ownAppend = previous.length > 0 && messages.length > previous.length &&
        latest.id !== previous.at(-1)?.id && latest.senderRole === 'human' && latest.senderId === currentUserId;
      if (ownAppend || (follow.current && !userScrolled.current)) {
        follow.current = true;
        userScrolled.current = false;
        layoutAnchor.current = undefined;
        pinToBottom(el);
        rememberPosition({ bottom: true });
        setJumpVisible(false);
        frame = requestAnimationFrame(() => {
          if (follow.current && !userScrolled.current) pinToBottom(el);
        });
      } else if (!touchActive.current && savedPosition.current.anchor && anchorIndex >= 0) {
        // An update below the reader cannot shift the visible row. Pinning its
        // offset here would also cancel the remaining momentum of a touch scroll.
        const firstChange = messages.findIndex((row, index) => row !== previous[index]);
        if (firstChange < 0 || firstChange > anchorIndex) return;
        // Align across bounded measurement frames, then release so Virtua owns steady-state scrolling.
        const anchor = savedPosition.current.anchor;
        activeAnchor = anchor;
        layoutAnchor.current = anchor;
        if (!el.querySelector(`[data-message-id="${CSS.escape(anchor.id)}"]`)) {
          handle.current?.scrollToIndex(anchorIndex, { align: 'start', offset: -anchor.y });
        }
        alignReadingAnchor(el, anchor);
        let lastHeight = el.scrollHeight;
        let lastScrollTop = el.scrollTop;
        let stable = 0;
        let attempts = 0;
        setJumpVisible(true);
        const settleMutationAnchor = () => {
          if (layoutAnchor.current !== anchor || touchActive.current) return;
          let aligned = false;
          if (!el.querySelector(`[data-message-id="${CSS.escape(anchor.id)}"]`)) {
            handle.current?.scrollToIndex(anchorIndex, { align: 'start', offset: -anchor.y });
          } else {
            aligned = alignReadingAnchor(el, anchor);
          }
          const height = el.scrollHeight;
          const scrollTop = el.scrollTop;
          const geometrySteady =
            aligned &&
            Math.abs(height - lastHeight) <= 1 &&
            Math.abs(scrollTop - lastScrollTop) <= 1;
          lastHeight = height;
          lastScrollTop = scrollTop;
          stable = geometrySteady ? stable + 1 : 0;
          if (stable < 2 && ++attempts < 30) {
            frame = requestAnimationFrame(settleMutationAnchor);
            return;
          }
          if (layoutAnchor.current === anchor) {
            layoutAnchor.current = undefined;
          }
        };
        frame = requestAnimationFrame(settleMutationAnchor);
      } else {
        layoutAnchor.current = undefined;
      }
    }

    return () => {
      cancelAnimationFrame(frame);
      if (activeAnchor && layoutAnchor.current === activeAnchor) {
        layoutAnchor.current = undefined;
      }
    };
  }, [messages, anchorIndex, currentUserId, focusPending, pinToBottom, rememberPosition]);

  useLayoutEffect(() => {
    if (!messageFocus || !focusPending || !size.width) return;
    const index = messages.findIndex((message) => message.id === messageFocus.id);
    if (index === -1 || !handle.current) return;

    follow.current = false;
    userScrolled.current = true;
    jumpingToLatest.current = false;
    if (jumpTimer.current !== undefined) {
      clearTimeout(jumpTimer.current);
      jumpTimer.current = undefined;
    }
    layoutAnchor.current = undefined;
    settled.current = true;
    handle.current.scrollToIndex(index, { align: 'center' });
    if (scroller.current && !positionAt(scroller.current).bottom) {
      setJumpVisible(true);
    }

    let frame = 0;
    let attempts = 0;
    const settle = () => {
      const element = scroller.current;
      if (!element) return;
      const row = element.querySelector<HTMLElement>(
        `[data-message-id="${CSS.escape(messageFocus.id)}"]`,
      );
      if (!row && attempts++ < 12) {
        frame = requestAnimationFrame(settle);
        return;
      }
      placedFocus.current = messageFocus.sequence;
      if (row) {
        const bounds = row.getBoundingClientRect();
        const viewport = element.getBoundingClientRect();
        element.scrollTop += bounds.top - viewport.top + (bounds.height - element.clientHeight) / 2;
        if (!activeThreadRootId && !behindActiveOverlay(row)) {
          row.focus({ preventScroll: true });
        }
      }
      const position = positionAt(element);
      follow.current = position.bottom;
      rememberPosition(position);
      setJumpVisible(!position.bottom);
      reportVisibility.current();
    };
    frame = requestAnimationFrame(settle);
    return () => cancelAnimationFrame(frame);
  }, [activeThreadRootId, focusPending, messageFocus, messages, size.width, rememberPosition]);

  const readCallback = useRef(onVisibleMessages);
  readCallback.current = onVisibleMessages;
  const lastReported = useRef(new Map<string, ChatMessage>());
  useEffect(() => {
    const el = scroller.current;
    if (!el || !size.width || !hasHistoryPage || !readTrackingEnabled) return;
    const byId = new Map(messages.map(message => [message.id, message]));
    let frame = 0;
    const measure = () => {
      frame = 0;
      if (document.visibilityState !== 'visible' || !settled.current || jumpingToLatest.current ||
          (messageFocus && messageFocus.sequence !== placedFocus.current)) return;
      const rect = el.getBoundingClientRect();
      if (!el.clientHeight || !el.clientWidth || rect.right <= 0 || rect.left >= window.innerWidth ||
          el.closest('[inert],[aria-hidden="true"]') || getComputedStyle(el).visibility !== 'visible') return;
      const { visibleIds } = measureVisibleRows(
        el.querySelectorAll<HTMLElement>('[data-message-id]'),
        { top: Math.max(0, rect.top), bottom: Math.min(window.innerHeight, rect.bottom) },
      );
      // Virtua keeps extra rows mounted for smooth scrolling. Report only the visible row
      // versions; a completed agent card, edit, or replacement should be observed again.
      const visible = new Map<string, ChatMessage>();
      const changed: string[] = [];
      for (const id of visibleIds) {
        const message = byId.get(id);
        if (!message) continue;
        visible.set(id, message);
        if (lastReported.current.get(id) !== message) changed.push(id);
      }
      lastReported.current = visible;
      if (changed.length) readCallback.current(changed);
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(measure);
    };
    reportVisibility.current = schedule;
    const observer = new ResizeObserver(schedule);
    observer.observe(el);
    const list = el.querySelector(':scope > ol');
    if (list) observer.observe(list);
    document.addEventListener('visibilitychange', schedule);
    window.addEventListener('focus', schedule);
    schedule();
    return () => {
      reportVisibility.current = () => undefined;
      cancelAnimationFrame(frame);
      observer.disconnect();
      document.removeEventListener('visibilitychange', schedule);
      window.removeEventListener('focus', schedule);
    };
  }, [messages, size.width, activeThreadRootId, hasHistoryPage, readTrackingEnabled, messageFocus]);

  // Closing overlays or toggling read tracking can reveal the same rows without a scroll or resize.
  useEffect(() => {
    reportVisibility.current();
  }, [readTrackingEnabled, activeThreadRootId, hasHistoryPage, messages.length]);

  const triggerLoadOlder = useCallback(() => {
    if (!hasMore || loadingMore) return;
    if (scroller.current) {
      const pos = positionAt(scroller.current);
      if (pos.anchor) rememberPosition({ bottom: false, anchor: pos.anchor });
      follow.current = false;
      userScrolled.current = true;
    }
    onLoadOlder();
  }, [hasMore, loadingMore, onLoadOlder, rememberPosition]);

  const jumpToLatest = useCallback(() => {
    const el = scroller.current;
    if (!el) return;
    follow.current = true;
    userScrolled.current = false;
    jumpingToLatest.current = true;
    layoutAnchor.current = undefined;
    setJumpVisible(false);
    const prefersReducedMotion =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    el.scrollTo({
      top: el.scrollHeight,
      behavior: prefersReducedMotion ? 'auto' : 'smooth',
    });
    rememberPosition({ bottom: true });
    if (jumpTimer.current !== undefined) clearTimeout(jumpTimer.current);
    jumpTimer.current = window.setTimeout(() => {
      jumpTimer.current = undefined;
      if (scroller.current && jumpingToLatest.current) {
        pinToBottom(scroller.current);
      }
      jumpingToLatest.current = false;
    }, 350);
  }, [pinToBottom, rememberPosition]);

  return (
    <section
      ref={scroller}
      className={styles.feed}
      data-message-scroller=""
      data-history-gap-before={gapBeforeId}
      data-jump-visible={jumpVisible || undefined}
      tabIndex={0}
      aria-label={t('chat:timeline.historyAria', 'Channel message history')}
      onWheel={(event) => {
        if (event.deltaY) layoutAnchor.current = undefined;
        if (event.deltaY < 0) {
          userScrolled.current = true;
          jumpingToLatest.current = false;
        }
      }}
      onPointerDown={(event) => {
        jumpingToLatest.current = false;
        layoutAnchor.current = undefined;
        if (event.target === event.currentTarget) {
          const rect = event.currentTarget.getBoundingClientRect();
          if (event.clientX >= rect.right - Math.max(12, event.currentTarget.offsetWidth - event.currentTarget.clientWidth)) {
            userScrolled.current = true;
          }
        }
      }}
      onTouchStart={(event) => {
        touchActive.current = true;
        layoutAnchor.current = undefined;
        jumpingToLatest.current = false;
        touchStartY.current = event.touches[0]?.clientY;
      }}
      onTouchMove={(event) => {
        layoutAnchor.current = undefined;
        const y = event.touches[0]?.clientY;
        if (touchStartY.current !== undefined && y !== undefined) {
          if (Math.abs(y - touchStartY.current) > 2) {
            userScrolled.current = true;
          }
          if (y > touchStartY.current + 2) {
            follow.current = false;
          }
        }
      }}
      onTouchEnd={() => {
        touchActive.current = false;
        touchStartY.current = undefined;
      }}
      onTouchCancel={() => {
        touchActive.current = false;
        touchStartY.current = undefined;
      }}
      onKeyDown={(event) => {
        if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)) {
          layoutAnchor.current = undefined;
        }
        if (event.key === 'ArrowUp' || event.key === 'PageUp' || event.key === 'Home') {
          userScrolled.current = true;
          jumpingToLatest.current = false;
        }
      }}
      onLoadCapture={() => {
        if (scroller.current && layoutAnchor.current) {
          alignReadingAnchor(scroller.current, layoutAnchor.current);
          return;
        }
        if (
          scroller.current &&
          follow.current &&
          !userScrolled.current &&
          !focusPending &&
          !jumpingToLatest.current
        ) {
          pinToBottom(scroller.current);
        }
      }}
      onScroll={(event) => {
        const element = event.currentTarget;
        if (!settled.current || jumpingToLatest.current || element.closest('[inert],[aria-hidden="true"]')) return;
        if (layoutAnchor.current) {
          alignReadingAnchor(element, layoutAnchor.current);
          reportVisibility.current();
          return;
        }
        // A long row can change Virtua's estimated height enough to move scrollTop
        // backwards on first paint. Only an actual scroll gesture can end following.
        const distance = element.scrollHeight - element.clientHeight - element.scrollTop;
        const atBottom = distance < BOTTOM_THRESHOLD_PX;
        if (atBottom && (!userScrolled.current || distance <= 1)) {
          follow.current = true;
          userScrolled.current = false;
          if (scrollAnchorFrame.current) {
            cancelAnimationFrame(scrollAnchorFrame.current);
            scrollAnchorFrame.current = 0;
          }
          rememberPosition({ bottom: true });
          setJumpVisible(false);
        } else if (follow.current && !userScrolled.current && !focusPending) {
          pinToBottom(element);
          setJumpVisible(false);
        } else {
          follow.current = false;
          setJumpVisible(true);
          if (savedPosition.current.bottom) {
            const pos = positionAt(element);
            if (pos.anchor) rememberPosition({ bottom: false, anchor: pos.anchor });
          }
          if (!scrollAnchorFrame.current) {
            scrollAnchorFrame.current = requestAnimationFrame(() => {
              scrollAnchorFrame.current = 0;
              const current = scroller.current;
              if (!current || follow.current) return;
              const pos = positionAt(current);
              if (pos.anchor) rememberPosition({ bottom: false, anchor: pos.anchor });
            });
          }
        }
        reportVisibility.current();
      }}
    >
      <div
        ref={edge}
        className={styles.edge}
        data-history-space={hasMore || undefined}
      >
        {hasMore && (
          <Button
            variant="outline"
            size="sm"
            loading={loadingMore}
            disabled={loadingMore}
            onClick={triggerLoadOlder}
          >
            {loadingMore
              ? t('chat:message.loadingOlder', 'Loading older…')
              : t('chat:message.loadOlder', 'Load older messages')}
          </Button>
        )}
      </div>

      <JumpToLatestButton
        visible={jumpVisible}
        newMessageCount={newMessageCount}
        onClick={jumpToLatest}
      />

      {Boolean(channelId) && historyStatus === 'loading' && !hasHistoryPage && messages.length === 0 && (
        <div className={styles.empty} data-history-loading="" role="status">
          {t('chat:timeline.loadingMessages', 'Loading messages…')}
        </div>
      )}
      {messages.length === 0 && hasHistoryPage && historyStatus !== 'loading' && (
        <div className={styles.emptyConversation} data-history-empty="">{emptyState}</div>
      )}
      {messages.length > 0 && size.width > 0 && (
          <Virtualizer
            ref={handle}
            scrollRef={scroller}
            shift={isPrepending && !!handle.current?.viewportSize}
            bufferSize={1600}
            keepMounted={anchorIndex >= 0 ? [anchorIndex] : undefined}
            {...(cachedGeometryRef.current ? { cache: cachedGeometryRef.current } : {})}
            as="ol"
            item="li"
            startMargin={size.edgeHeight}
            onScrollEnd={() => reportVisibility.current()}
          >
            {messages.map((msg, index) => {
              const previous = messages[index - 1];
              const next = messages[index + 1];
              const replies = msg.replyPreviews;
              const isFirstUnread = msg.id === unreadDividerId;
              const stackPrevious =
                !isFirstUnread && msg.id !== gapBeforeId &&
                !previous?.replyPreviews?.length &&
                continuesMessageGroup(previous, msg);
              const stackNext = !!next && next.id !== gapBeforeId && !replies?.length && continuesMessageGroup(msg, next);
              const day =
                index === 0 ||
                calendarDay(toUnixSeconds(previous!.createdAt)) !==
                  calendarDay(toUnixSeconds(msg.createdAt));

              return (
                <div key={msg.id}>
                  {msg.id === gapBeforeId && (
                    <div className={styles.historyError} role="separator" data-history-gap="">
                      {t('chat:timeline.historyGap', 'More messages between these saved pages')}
                    </div>
                  )}
                  {isFirstUnread && (
                    <div
                      data-unread-divider="true"
                      role="separator"
                      aria-label={t('chat:message.newMessages', 'New messages')}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 10,
                        margin: '12px 24px 6px',
                        color: 'var(--text-danger)',
                        fontSize: 11,
                        fontWeight: 600,
                        letterSpacing: '0.02em',
                      }}
                    >
                      <span
                        style={{
                          flex: 1,
                          height: 1,
                          background: 'var(--surface-status-danger)',
                          opacity: 0.45,
                        }}
                      />
                      <span>{t('chat:message.newMessages', 'New messages')}</span>
                      <span
                        style={{
                          flex: 1,
                          height: 1,
                          background: 'var(--surface-status-danger)',
                          opacity: 0.45,
                        }}
                      />
                    </div>
                  )}
                  <BuzzMessageRow
                    msg={msg}
                  sender={participantMap.get(msg.senderId)}
                  participantMap={participantMap}
                  currentUserId={currentUserId}
                  serverHttp={serverHttp}
                  layout={stackPrevious ? 'continuation' : 'timeline'}
                  stackPrevious={stackPrevious}
                  stackNext={stackNext}
                  day={day}
                  isLast={index === messages.length - 1}
                  threadOpen={msg.id === activeThreadRootId}
                  highlighted={msg.id === messageFocus?.id}
                  isEditing={editingMessageId === msg.id}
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
                  onOpenThread={onOpenThread}
                  hasRunningReply={Boolean(replies?.some((reply) => reply.card?.status === 'running'))}
                  replyPreview={replies?.length ? (
                    <ol
                      className={styles.threadPreviews}
                      aria-label={t('chat:message.recentReplies', 'Recent replies')}
                    >
                      {replies.map((reply) => {
                        const sender = participantMap.get(reply.senderId)?.name || reply.senderId;
                        const preview = formatReplyPreview(reply);
                        return (
                          <li key={reply.id}>
                            <Button
                              variant="ghost"
                              size="caption"
                              shape="control"
                              data-preview-status={preview.status}
                              onClick={() => onOpenReply(reply)}
                            >
                              <strong className={styles.threadPreviewSender}>{sender}</strong>
                              {preview.status === 'running' && (
                                <span className={styles.threadPreviewPulse} aria-hidden="true" />
                              )}
                              <span
                                className={styles.threadPreviewText}
                                data-preview-status={preview.status}
                              >
                                {reply.card?.status === 'completed' &&
                                  `${t('agents:progress.status.completed', 'Completed')} · `}
                                {preview.text}
                              </span>
                            </Button>
                          </li>
                        );
                      })}
                    </ol>
                  ) : null}
                    onOpenTerminal={onOpenTerminal}
                    onOpenMedia={onOpenMedia}
                    onOpenAgentProfile={onOpenAgentProfile}
                    onMentionParticipant={onMentionParticipant}
                  />
                </div>
              );
            })}
          </Virtualizer>
      )}

      <div ref={endSpacer} className={styles.timelineEnd} aria-hidden="true" />
    </section>
  );
}
