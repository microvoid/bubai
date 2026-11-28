import type { ChatMessage } from './types';
import type { TimelineReadingState } from './timeline-reading';

export interface HistoryPage {
  messages: ChatMessage[];
  hasMore: boolean;
  nextCursor: number | null;
  nextCursorId?: string;
}

type Cursor = Pick<HistoryPage, 'nextCursor' | 'nextCursorId'>;
export type ReadPage = (cursor: Cursor | undefined, signal: AbortSignal) => Promise<HistoryPage>;
type Mutation = (messages: ChatMessage[]) => ChatMessage[];
type Snapshot = HistoryPage & {
  status: 'loading' | 'ready' | 'error';
  hasPage: boolean;
  loadingMore: boolean;
};

const FRESH_MS = 60_000;
const MAX_CHANNELS = 12;
const MAX_INACTIVE_ROWS = 3_000;

function version(message: ChatMessage) {
  return Math.max(message.updatedAt ?? 0, message.card?.finishedAt ?? 0,
    message.card?.progress?.updatedAt ?? 0, message.createdAt);
}

// The server sends thread summaries, pin state and reactions separately from
// message edits. A newer edit replaces only fields owned by the message.
export function applyMessageEdit(row: ChatMessage, edit: ChatMessage): ChatMessage {
  if (row.id !== edit.id || version(edit) < version(row)) return row;
  return { ...row, ...edit, pinned: row.pinned, reactions: row.reactions,
    replyCount: row.replyCount, unreadReplyCount: row.unreadReplyCount, replyPreviews: row.replyPreviews };
}

function uniqueRows(rows: ChatMessage[]) {
  const byId = new Map<string, ChatMessage>();
  for (const row of rows) byId.set(row.id, row);
  // Server timestamps can have finer precision than JavaScript milliseconds.
  // Keep the order supplied by the server when two displayed times tie.
  return [...byId.values()].sort((a, b) => a.createdAt - b.createdAt);
}

export class ChannelHistory {
  readonly readingState: TimelineReadingState = {};
  private state: Snapshot = {
    messages: [], nextCursor: null, hasMore: false, hasPage: false, status: 'loading', loadingMore: false,
  };
  private checkedAt = 0;
  private generation = 0;
  private listeners = new Set<() => void>();
  private pending?: { controller: AbortController; changes: Mutation[]; done: Promise<void> };

  constructor(private onSizeChange: () => void) {}

  snapshot = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private publish(update: Partial<Snapshot>) {
    const previousSize = this.state.messages.length;
    this.state = { ...this.state, ...update };
    for (const listener of this.listeners) listener();
    if (this.state.messages.length !== previousSize) this.onSizeChange();
  }

  invalidate() {
    this.checkedAt = 0;
  }

  cancel() {
    this.generation++;
    this.pending?.controller.abort();
    this.pending = undefined;
    if (this.state.loadingMore) this.publish({ loadingMore: false });
  }

  mutate(change: Mutation) {
    // A row may exist in the pending HTTP page but not yet in the local list.
    this.pending?.changes.push(change);
    const messages = change(this.state.messages);
    if (messages !== this.state.messages) this.publish({ messages });
  }

  async refresh(read: ReadPage) {
    if (this.pending) {
      const paging = this.state.loadingMore;
      if (!paging) return this.pending.done;
      const generation = this.generation;
      await this.pending.done.catch(() => {});
      if (generation === this.generation) await this.refresh(read);
      return;
    }
    if (this.state.hasPage && Date.now() - this.checkedAt < FRESH_MS) return;
    await this.request(read, false);
  }

  async older(read: ReadPage) {
    if (this.pending) {
      if (this.state.loadingMore) return this.pending.done;
      const generation = this.generation;
      await this.pending.done;
      if (generation === this.generation) await this.older(read);
      return;
    }
    if (this.state.hasMore) await this.request(read, true);
  }

  private request(read: ReadPage, older: boolean) {
    const controller = new AbortController();
    const changes: Mutation[] = [];
    const before = this.state;
    const operation = { controller, changes, done: Promise.resolve() };
    this.pending = operation;
    operation.done = (async () => {
      this.publish({ loadingMore: older, status: before.hasPage ? 'ready' : 'loading' });
      try {
        let page = await read(older ? before : undefined, controller.signal);
        if (controller.signal.aborted) return;
        const pages = [page.messages];
        // Re-read back to the oldest retained row, including pages below the
        // overlap. This repairs edits and deletions missed while disconnected.
        const boundary = !older && before.hasPage ? before.messages[0] : undefined;
        while (boundary && page.hasMore && page.messages.length &&
          page.messages[0].createdAt >= boundary.createdAt && !page.messages.some(row => row.id === boundary.id)) {
          const previous = page;
          page = await read(previous, controller.signal);
          if (controller.signal.aborted) return;
          if (page.hasMore && page.nextCursor === previous.nextCursor && page.nextCursorId === previous.nextCursorId) {
            throw new Error('History cursor did not advance');
          }
          pages.push(page.messages);
        }
        let rows = uniqueRows(pages.reverse().flat());
        if (boundary && before.hasMore) {
          // The last fetched page can extend beyond the retained range. Keep
          // the old reading range and a cursor that will still reach that page.
          const exact = rows.findIndex(row => row.id === boundary.id);
          const first = exact >= 0 ? exact : rows.findIndex(row => row.createdAt >= boundary.createdAt);
          if (first > 0) {
            rows = rows.slice(first);
            page = { ...page, hasMore: true, nextCursor: rows[0].createdAt, nextCursorId: rows[0].id };
          }
        }
        if (older) {
          rows = uniqueRows([...rows, ...before.messages]);
        } else {
          const known = new Map(before.messages.map(row => [row.id, row]));
          rows = rows.map(row => {
            const local = known.get(row.id);
            return local && version(local) > version(row) ? applyMessageEdit(row, local) : row;
          });
        }
        for (const change of changes) rows = change(rows);
        if (!older) this.checkedAt = Date.now();
        this.publish({ messages: rows, hasPage: true, status: 'ready', hasMore: page.hasMore,
          nextCursor: page.nextCursor, nextCursorId: page.nextCursorId, loadingMore: false });
      } catch (error) {
        if (controller.signal.aborted) return;
        if (older) {
          this.publish({ loadingMore: false });
          throw error;
        }
        this.checkedAt = 0;
        this.publish({ status: 'error' });
      } finally {
        if (this.pending?.controller === controller) this.pending = undefined;
      }
    })();
    return operation.done;
  }
}

// One cache belongs to one mounted account/workspace. Background WebSocket
// events look up existing entries without promoting them in the eviction order.
export class ChannelHistoryCache {
  private entries = new Map<string, ChannelHistory>();

  open(id: string) {
    const entry = this.entries.get(id) ?? new ChannelHistory(() => this.trim());
    this.entries.delete(id);
    this.entries.set(id, entry);
    this.trim();
    return entry;
  }

  peek(id: string) { return this.entries.get(id); }
  values() { return this.entries.values(); }

  remove(id: string) {
    const entry = this.entries.get(id);
    this.entries.delete(id);
    entry?.cancel();
  }

  private trim() {
    const entries = [...this.entries.entries()];
    entries.pop(); // The active channel may have more pages explicitly loaded by the user.
    let retained = entries.reduce((total, [, entry]) => total + entry.snapshot().messages.length, 0);
    for (const [id, entry] of entries) {
      if (this.entries.size <= MAX_CHANNELS && retained <= MAX_INACTIVE_ROWS) break;
      retained -= entry.snapshot().messages.length;
      this.remove(id);
    }
  }
}
