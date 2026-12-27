import type { ChatMessage } from './types';
import { compactHistory, deleteHistory, historyTimestamp, loadHistory, newerMessage, pruneHistory,
  storeHistory, type HistoryScope, type RowChange, type StoredHistory } from './channel-history-storage';
import type { ReadingPosition, TimelineReadingState } from './timeline-reading';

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
  restored: boolean;
  gapBeforeId?: string;
  loadingMore: boolean;
};

const FRESH_MS = 60_000;
const MAX_CHANNELS = 12;
const MAX_INACTIVE_ROWS = 3_000;

// The server sends thread summaries, pin state and reactions separately from
// message edits. A newer edit replaces only fields owned by the message.
export function applyMessageEdit(row: ChatMessage, edit: ChatMessage): ChatMessage {
  if (row.id !== edit.id || newerMessage(row, edit)) return row;
  return { ...row, ...edit, pinned: row.pinned, reactions: row.reactions,
    replyCount: row.replyCount, unreadReplyCount: row.unreadReplyCount, replyPreviews: row.replyPreviews };
}

/**
 * Apply a `message.updated` edit and preserve chronological order when a settled
 * placeholder advances its `createdAt` (e.g. after absorbing mid-turn live-steered replies).
 */
export function applyMessageEditInOrder(rows: ChatMessage[], edit: ChatMessage): ChatMessage[] {
  let changed = false;
  let movedCreatedAt = false;
  const next = rows.map((row) => {
    if (row.id !== edit.id) return row;
    const updated = applyMessageEdit(row, edit);
    if (updated === row) return row;
    changed = true;
    if (updated.createdAt !== row.createdAt) movedCreatedAt = true;
    return updated;
  });
  if (!changed) return rows;
  if (!movedCreatedAt) return next;
  return next.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
}

function uniqueRows(rows: ChatMessage[]) {
  const byId = new Map<string, ChatMessage>();
  for (const row of rows) byId.set(row.id, row);
  // Server timestamps can have finer precision than JavaScript milliseconds.
  // Keep the order supplied by the server when two displayed times tie.
  return [...byId.values()].sort((a, b) => a.createdAt - b.createdAt);
}

export class ChannelHistory {
  readonly readingState: TimelineReadingState;
  private position?: ReadingPosition;
  private positionAt = 0;
  private accessedAt = Date.now();
  private dataAt = 0;
  private changedAt = 0;
  private disk?: StoredHistory;
  private preparing?: Promise<void>;
  private beforeRestore?: Mutation[];
  private writes = Promise.resolve();
  private saveTimer?: ReturnType<typeof setTimeout>;
  private dirty = false;
  private revoked = false;
  private changes = new Map<string, RowChange>();
  private state: Snapshot = {
    messages: [], nextCursor: null, hasMore: false, hasPage: false, restored: false, status: 'loading', loadingMore: false,
  };
  private checkedAt = 0;
  private generation = 0;
  private listeners = new Set<() => void>();
  private pending?: { controller: AbortController; changes: Mutation[]; done: Promise<void> };

  constructor(private onSizeChange: () => void,
    private storage?: { scope: HistoryScope; id: string; load: () => ReturnType<typeof loadHistory> }) {
    if (storage) this.beforeRestore = [];
    const history = this;
    this.readingState = {
      get position() { return history.position; },
      set position(value) {
        const old = history.position;
        history.position = value;
        if (!value || (old?.bottom === value.bottom && old.anchor?.id === value.anchor?.id &&
          old.anchor?.y === value.anchor?.y && old.latestSeen?.id === value.latestSeen?.id)) return;
        history.positionAt = historyTimestamp();
        history.scheduleSave();
      },
    };
  }

  private restore() {
    const storage = this.storage;
    if (!storage) return;
    return this.preparing ??= storage.load().then(disk => {
      const changes = this.beforeRestore ?? [];
      this.beforeRestore = undefined;
      if (this.revoked || this.storage !== storage) return;
      if (!disk) {
        this.storage = undefined;
        this.changes.clear();
        return;
      }
      this.disk = disk;
      const page = disk.page;
      if (page && !this.state.hasPage) {
        this.position = page.position;
        this.positionAt = page.positionAt;
        let rows = page.messages;
        for (const change of changes) rows = change(rows);
        this.publish({ messages: rows, hasPage: true, restored: true, hasMore: page.hasMore,
          nextCursor: page.nextCursor, nextCursorId: page.nextCursorId, gapBeforeId: page.gapBeforeId,
          status: this.state.status === 'error' ? 'error' : 'ready' });
      }
      if (this.state.hasPage) this.scheduleSave();
    });
  }

  visit() {
    this.accessedAt = Date.now();
    this.scheduleSave();
  }

  private scheduleSave() {
    if (!this.storage || this.revoked || !this.state.hasPage) return;
    this.dirty = true;
    // A bounded debounce batches live progress and scroll events even when
    // the reader scrolls continuously. pagehide can flush immediately.
    this.saveTimer ??= setTimeout(() => { void this.flush(); }, 80);
  }

  flush(): Promise<void> {
    clearTimeout(this.saveTimer);
    this.saveTimer = undefined;
    if (!this.dirty || this.revoked || !this.storage) return this.writes;
    if (!this.disk) {
      return this.preparing ? this.preparing.then(() => this.disk ? this.flush() : undefined) : this.writes;
    }
    this.dirty = false;
    const { scope, id } = this.storage;
    const ticket = this.disk.ticket;
    const { dataAt, positionAt, changedAt, changes, accessedAt } = this;
    this.changes = new Map();
    this.changedAt = 0;
    const page = compactHistory({ ...this.state, position: this.position });
    this.writes = this.writes.then(() => {
      if (!this.revoked) return storeHistory(scope, id, ticket, { page, dataAt, positionAt, changes, changedAt, accessedAt });
    });
    return this.writes;
  }

  discard() {
    this.revoked = true;
    clearTimeout(this.saveTimer);
    this.cancel();
    this.disk = undefined;
    this.position = undefined;
    this.beforeRestore = undefined;
    this.changes.clear();
    this.publish({ messages: [], hasPage: false, restored: false, status: 'loading', loadingMore: false,
      hasMore: false, nextCursor: null, nextCursorId: undefined, gapBeforeId: undefined });
  }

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
    if (this.revoked) return;
    // A row may exist in the pending HTTP page but not yet in the local list.
    this.pending?.changes.push(change);
    this.beforeRestore?.push(change);
    const previous = this.state.messages;
    const messages = change(previous);
    if (messages === previous) return;
    if (this.storage) {
      const before = new Map(previous.map(row => [row.id, row]));
      const after = new Map(messages.map(row => [row.id, row]));
      for (const id of new Set([...before.keys(), ...after.keys()])) {
        if (before.get(id) === after.get(id)) continue;
        const original = this.changes.get(id);
        this.changes.set(id, { before: original ? original.before : before.get(id), after: after.get(id) });
      }
      this.changedAt = historyTimestamp();
    }
    this.publish({ messages });
    this.scheduleSave();
  }

  async refresh(read: ReadPage) {
    if (this.revoked) return;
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
    if (this.revoked) return;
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
    const initial = this.state;
    const startedAt = historyTimestamp();
    const opening = older ? undefined : this.restore();
    const operation = { controller, changes, done: Promise.resolve() };
    this.pending = operation;
    operation.done = (async () => {
      this.publish({ loadingMore: older, status: this.state.hasPage ? 'ready' : 'loading' });
      try {
        let page = await read(older ? this.state : undefined, controller.signal);
        if (opening && this.beforeRestore) {
          // Delay an available network result only briefly. If storage is
          // wedged, leave the last on-disk position untouched for a later visit.
          let timer: ReturnType<typeof setTimeout> | undefined;
          await Promise.race([opening, new Promise<void>(resolve => { timer = setTimeout(resolve, 750); })]);
          clearTimeout(timer);
          if (this.beforeRestore && !controller.signal.aborted) {
            this.storage = undefined;
            this.beforeRestore = undefined;
            this.changes.clear();
          }
        }
        if (controller.signal.aborted) return;
        const before = !initial.hasPage && this.state.restored ? this.state : initial;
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
            return local && newerMessage(local, row) ? applyMessageEdit(row, local) : row;
          });
        }
        for (const change of changes) rows = change(rows);
        if (!older) {
          this.checkedAt = Date.now();
          this.dataAt = startedAt;
          // A full reconcile also establishes tombstones for edits/deletes
          // missed offline when the authoritative range no longer has a row.
          if (before.hasPage && this.storage) {
            const kept = new Set(rows.map(row => row.id));
            for (const prior of before.messages) {
              if (!kept.has(prior.id)) this.changes.set(prior.id, { before: prior });
            }
          }
        }
        this.publish({ messages: rows, hasPage: true, status: 'ready', hasMore: page.hasMore,
          nextCursor: page.nextCursor, nextCursorId: page.nextCursorId, loadingMore: false,
          restored: older && before.restored, gapBeforeId: older ? before.gapBeforeId : undefined });
        this.scheduleSave();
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
  private preloads = new Map<string, ReturnType<typeof loadHistory>>();

  constructor(private scope?: HistoryScope) {}

  preload(id: string) {
    if (!id || !this.scope?.userId || !this.scope.workspaceId || this.entries.has(id)) return;
    this.preloads.set(id, this.preloads.get(id) ?? loadHistory(this.scope, id));
  }

  open(id: string) {
    const scope = this.scope;
    const storage = id && scope?.userId && scope.workspaceId ? { scope, id, load: () => {
      const preloaded = this.preloads.get(id);
      this.preloads.delete(id);
      return preloaded ?? loadHistory(scope, id);
    } } : undefined;
    const entry = this.entries.get(id) ?? new ChannelHistory(() => this.trim(), storage);
    this.entries.delete(id);
    this.entries.set(id, entry);
    entry.visit();
    this.trim();
    return entry;
  }

  peek(id: string) { return this.entries.get(id); }
  values() { return this.entries.values(); }

  forget(id: string) {
    const entry = this.entries.get(id);
    this.entries.delete(id);
    this.preloads.delete(id);
    entry?.discard();
  }

  remove(id: string) {
    this.forget(id);
    if (id && this.scope?.userId && this.scope.workspaceId) void deleteHistory(this.scope, id);
  }

  prune(allowedChannelIds: Iterable<string>) {
    const allowed = new Set(allowedChannelIds);
    for (const id of [...this.entries.keys(), ...this.preloads.keys()]) {
      if (id && !allowed.has(id)) this.remove(id);
    }
    if (this.scope?.userId && this.scope.workspaceId) void pruneHistory(this.scope, allowed);
  }

  flush() { return Promise.all([...this.entries.values()].map(entry => entry.flush())); }

  dispose() {
    for (const entry of this.entries.values()) entry.cancel();
    void this.flush();
  }

  private trim() {
    const entries = [...this.entries.entries()];
    entries.pop(); // The active channel may have more pages explicitly loaded by the user.
    let retained = entries.reduce((total, [, entry]) => total + entry.snapshot().messages.length, 0);
    for (const [id, entry] of entries) {
      if (this.entries.size <= MAX_CHANNELS && retained <= MAX_INACTIVE_ROWS) break;
      retained -= entry.snapshot().messages.length;
      this.entries.delete(id);
      entry.cancel();
      void entry.flush();
    }
  }
}
