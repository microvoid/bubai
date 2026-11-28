type MessageBoundary = { id: string; createdAt: number };
export type ReadingAnchor = { id: string; y: number };

export interface ReadingPosition {
  bottom: boolean;
  anchor?: ReadingAnchor;
  /** Tail when the reader last followed the conversation. */
  latestSeen?: MessageBoundary;
}

/** Owned by the channel cache. Scroll events can update it without a React render. */
export interface TimelineReadingState {
  position?: ReadingPosition;
}

type MeasuredRow = {
  dataset: { messageId?: string };
  getBoundingClientRect(): Pick<DOMRect, 'top' | 'bottom'>;
};

export function measureVisibleRows(
  rows: Iterable<MeasuredRow>,
  viewport: Pick<DOMRect, 'top' | 'bottom'>,
): { anchor?: ReadingAnchor; visibleIds: string[] } {
  let anchor: ReadingAnchor | undefined;
  const visibleIds: string[] = [];
  for (const row of rows) {
    const id = row.dataset.messageId;
    const rect = row.getBoundingClientRect();
    if (id && Math.min(rect.bottom, viewport.bottom) > Math.max(rect.top, viewport.top)) {
      anchor ??= { id, y: rect.top - viewport.top };
      visibleIds.push(id);
    }
  }
  return anchor ? { anchor, visibleIds } : { visibleIds };
}

export function countMessagesAfter(
  messages: readonly MessageBoundary[],
  boundary: MessageBoundary | undefined,
): number {
  if (!boundary) return 0;
  const index = messages.findIndex(message => message.id === boundary.id);
  if (index >= 0) return messages.length - index - 1;
  // The previous tail may have been deleted. Match the history cursor's time/ID ordering.
  return messages.filter(message => message.createdAt > boundary.createdAt ||
    (message.createdAt === boundary.createdAt && message.id > boundary.id)).length;
}
