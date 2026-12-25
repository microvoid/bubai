import { getMentionHopPauseVersionMs } from '@bubai/chat-client';
import type { HistoryPage } from './channel-history';
import type { ChatMessage } from './types';
import type { ReadingPosition } from './timeline-reading';

export interface HistoryScope {
  userId: string;
  workspaceId: string;
}

const CHANNELS = 'channels';
const EPOCHS = 'epochs';
const MAX_CHANNELS = 24;
const PAGE = 50;

export function historyTimestamp() {
  return performance.timeOrigin + performance.now();
}

export interface StoredPage extends HistoryPage {
  gapBeforeId?: string;
  position?: ReadingPosition;
}

type RecordData = StoredPage & {
  revision: string;
  deletedIds?: string[];
  dataAt: number;
  positionAt: number;
  touchedAt: number;
};
interface Ticket {
  accountEpoch?: string;
  channelEpoch?: string;
  revision?: string;
}

export interface StoredHistory {
  ticket: Ticket;
  page?: RecordData;
}

// Keep the last page and a page around the first visible row. Preserve both
// the pagination boundary and the seam so the UI never implies adjacency.
export function compactHistory(page: StoredPage): StoredPage {
  const { messages, position } = page;
  const seam = page.gapBeforeId ? messages.findIndex(row => row.id === page.gapBeforeId) : -1;
  const tail = Math.max(0, seam, messages.length - PAGE);
  const anchorId = position?.bottom === false ? position.anchor?.id : undefined;
  const anchor = anchorId ? messages.findIndex(row => row.id === anchorId) : -1;
  const separated = anchor >= 0 && anchor < seam;
  const rangeEnd = separated ? seam : messages.length;
  const rangeStart = separated ? 0 : Math.max(0, seam);
  const start = anchor < 0 ? tail : Math.max(rangeStart, Math.min(rangeEnd - PAGE, anchor - Math.floor(PAGE / 2)));
  const end = Math.min(rangeEnd, start + PAGE);
  const hasGap = separated || end < tail;
  const rows = hasGap ? [...messages.slice(start, end), ...messages.slice(tail)] : messages.slice(start);
  return {
    messages: rows,
    hasMore: start > 0 || page.hasMore,
    nextCursor: start > 0 ? rows[0].createdAt : page.nextCursor,
    nextCursorId: start > 0 ? rows[0].id : page.nextCursorId,
    gapBeforeId: hasGap ? messages[tail].id : undefined,
    position,
  };
}

let connection: Promise<IDBDatabase> | undefined;
function database() {
  return connection ??= new Promise<IDBDatabase>((resolve, reject) => {
    const opening = indexedDB.open('bubai-channel-history', 1);
    let blocked = false;
    opening.onupgradeneeded = () => {
      opening.result.createObjectStore(CHANNELS).createIndex('touchedAt', 'touchedAt');
      opening.result.createObjectStore(EPOCHS);
    };
    opening.onerror = () => reject(opening.error);
    opening.onblocked = () => { blocked = true; reject(new Error('History storage is busy')); };
    opening.onsuccess = () => {
      const db = opening.result;
      if (blocked) { db.close(); return; }
      db.onversionchange = () => { db.close(); connection = undefined; };
      db.onclose = () => { connection = undefined; };
      resolve(db);
    };
  }).catch(error => { connection = undefined; throw error; });
}

function result<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function transaction<T>(mode: IDBTransactionMode, run: (rows: IDBObjectStore, epochs: IDBObjectStore) => Promise<T>): Promise<T> {
  const db = await database();
  const tx = db.transaction([CHANNELS, EPOCHS], mode);
  const done = new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error('History storage transaction aborted'));
  });
  const [value] = await Promise.all([run(tx.objectStore(CHANNELS), tx.objectStore(EPOCHS)), done]);
  return value;
}

// getRandomValues also works on a plain-HTTP development origin.
function revisionId() { return crypto.getRandomValues(new Uint32Array(4)).join('-'); }

function channelKey(scope: HistoryScope, id: string) { return [scope.userId, scope.workspaceId, id]; }
function prefixRange(prefix: string[]) { return IDBKeyRange.bound(prefix, [...prefix, []], false, true); }

async function readRecord(rows: IDBObjectStore, key: string[]) {
  const record = await result<RecordData | undefined>(rows.get(key));
  if (!record || !Array.isArray(record.messages) || typeof record.revision !== 'string' ||
    !record.messages.every(row => row?.channelId === key[2] && typeof row.id === 'string' && Number.isFinite(row.createdAt))) return;
  return record;
}

export async function loadHistory(scope: HistoryScope, id: string): Promise<StoredHistory | undefined> {
  try {
    const key = channelKey(scope, id);
    return await transaction('readonly', async (rows, epochs) => {
      const [page, accountEpoch, channelEpoch] = await Promise.all([
        readRecord(rows, key), result<string | undefined>(epochs.get([scope.userId])),
        result<string | undefined>(epochs.get(key)),
      ]);
      return { page, ticket: { accountEpoch, channelEpoch, revision: page?.revision } };
    });
  } catch { return undefined; }
}

function isSameKey(key: IDBValidKey, wanted: string[]) {
  return Array.isArray(key) && key.length === wanted.length && key.every((part, i) => part === wanted[i]);
}

async function evict(rows: IDBObjectStore, keep: string[], extra = 0) {
  const count = await result(rows.count());
  const excess = Math.max(count - MAX_CHANNELS, extra);
  if (excess <= 0) return;
  const oldest = await result(rows.index('touchedAt').getAllKeys(undefined, excess + 1));
  for (const key of oldest.filter(key => !isSameKey(key, keep)).slice(0, excess)) rows.delete(key);
}

const isActiveCard = (row: ChatMessage) =>
  Boolean(row.card && (row.card.status === 'running' || row.card.status === 'waiting_approval'));

const isTerminalCard = (row: ChatMessage) => Boolean(row.card && !isActiveCard(row));

const messageVersion = (row: ChatMessage) =>
  Math.max(
    row.createdAt,
    row.updatedAt ?? 0,
    row.card?.finishedAt ?? 0,
    row.card?.progress?.updatedAt ?? 0,
    getMentionHopPauseVersionMs(row.adapterMeta),
  );

const terminalAnchorMs = (row: ChatMessage) =>
  Math.max(
    row.createdAt,
    row.updatedAt ?? 0,
    row.card?.finishedAt ?? 0,
    getMentionHopPauseVersionMs(row.adapterMeta),
  );

export function newerMessage(candidate: ChatMessage, other: ChatMessage) {
  const candStarted = candidate.card?.startedAt;
  const otherStarted = other.card?.startedAt;
  // A retried agent turn resets `card.startedAt` to a strictly newer attempt timestamp.
  if (
    typeof candStarted === 'number' &&
    typeof otherStarted === 'number' &&
    candStarted !== otherStarted
  ) {
    return candStarted > otherStarted;
  }

  const candTerminal = isTerminalCard(candidate);
  const otherTerminal = isTerminalCard(other);
  const candActive = isActiveCard(candidate);
  const otherActive = isActiveCard(other);
  // Within the same attempt, a settled card (`completed`/`failed`/`interrupted`/
  // `timeout`/`dispatch_failed`) strictly supersedes an active `running` card even
  // when the active row carries a future-skewed client `progress.updatedAt`.
  // Preserve retry when a legacy terminal row lacked `card.startedAt` and the new
  // active attempt started strictly after the prior terminal timestamp.
  if (candTerminal && otherActive) {
    return !(typeof otherStarted === 'number' && otherStarted > terminalAnchorMs(candidate));
  }
  if (candActive && otherTerminal) {
    return typeof candStarted === 'number' && candStarted > terminalAnchorMs(other);
  }

  // Late recovery of a server-timed-out turn (`timeout` -> `completed`) also wins
  // on the same attempt even under clock skew.
  if (candidate.card?.status === 'completed' && other.card?.status === 'timeout') return true;
  if (candidate.card?.status === 'timeout' && other.card?.status === 'completed') return false;

  return messageVersion(candidate) - messageVersion(other) > 0;
}

function preserveNewerRows(candidate: StoredPage, previous: StoredPage) {
  const known = new Map(previous.messages.map(row => [row.id, row]));
  return candidate.messages.map(row => {
    const existing = known.get(row.id);
    return existing && newerMessage(existing, row) ? existing : row;
  });
}

export interface RowChange {
  before?: ChatMessage;
  after?: ChatMessage;
}

function mergeConcurrentChanges(page: StoredPage, changes: ReadonlyMap<string, RowChange>): StoredPage {
  const rows = new Map(page.messages.map(row => [row.id, row]));
  for (const [id, { before, after }] of changes) {
    const known = rows.get(id);
    if (!after) rows.delete(id);
    else if (known && newerMessage(after, known)) rows.set(id, after);
    else if (!known && !before && (!page.messages[0] || after.createdAt >= page.messages[0].createdAt)) rows.set(id, after);
  }
  return { ...page, messages: [...rows.values()].sort((a, b) => a.createdAt - b.createdAt) };
}

interface HistoryWrite {
  page: StoredPage;
  dataAt: number;
  positionAt: number;
  changedAt: number;
  accessedAt: number;
  changes: ReadonlyMap<string, RowChange>;
}

export async function storeHistory(scope: HistoryScope, id: string, previous: Ticket, batch: HistoryWrite): Promise<void> {
  const { page, dataAt, positionAt, changes, changedAt, accessedAt } = batch;
  const key = channelKey(scope, id);
  const write = () => transaction('readwrite', async (rows, epochs) => {
    const [old, accountEpoch, channelEpoch] = await Promise.all([
      readRecord(rows, key), result(epochs.get([scope.userId])), result(epochs.get(key)),
    ]);
    if (previous.accountEpoch !== accountEpoch || previous.channelEpoch !== channelEpoch) return;
    // Position updates from a stale tab carry its old message array. A writer
    // may replace the range only on CAS success or with a later full server read.
    const accepted = !old || previous.revision === old.revision || dataAt > old.dataAt;
    let next: StoredPage = accepted ? page : mergeConcurrentChanges(old!, changes);
    if (old && previous.revision !== old.revision) {
      next = { ...next, messages: accepted ? preserveNewerRows(next, old) : preserveNewerRows(next, page) };
    }
    // A delayed insertion may have been queued before a different tab
    // received the deletion. Message IDs are never reused.
    const deleted = new Set(old?.deletedIds);
    for (const [id, change] of changes) if (!change.after) deleted.add(id);
    if (deleted.size) next = { ...next, messages: next.messages.filter(row => !deleted.has(row.id)) };
    const usePosition = !old || (positionAt >= old.positionAt &&
      (!page.position?.anchor || next.messages.some(row => row.id === page.position?.anchor?.id)));
    const revision = revisionId();
    const record: RecordData = {
      ...compactHistory({ ...next, position: usePosition ? page.position : old.position }),
      revision, deletedIds: [...deleted].slice(-500), dataAt: Math.max(dataAt, changedAt, old?.dataAt ?? 0),
      positionAt: usePosition ? positionAt : old.positionAt, touchedAt: Math.max(accessedAt, old?.touchedAt ?? 0),
    };
    await result(rows.put(record, key));
    await evict(rows, key);
    // A stale writer must not gain ownership of the accepted range simply by
    // having submitted a position-only update.
    return accepted ? revision : undefined;
  });
  try {
    let revision;
    try { revision = await write(); }
    catch (error) {
      if (!(error instanceof DOMException) || error.name !== 'QuotaExceededError') return;
      await transaction('readwrite', rows => evict(rows, key, 3));
      revision = await write();
    }
    if (revision) previous.revision = revision;
  } catch { /* Restricted storage and exhausted quota leave the live chat usable. */ }
}

interface Revocation {
  userId: string;
  workspaceId?: string;
  channelIds: string[] | null;
}
let revocations: BroadcastChannel | undefined;
function revocationChannel() {
  if (typeof window === 'undefined' || typeof BroadcastChannel === 'undefined') return;
  try { return revocations ??= new BroadcastChannel('bubai-channel-history-revoked'); }
  catch { return undefined; }
}

export function subscribeHistoryRevocations(scope: HistoryScope, callback: (ids: string[] | null) => void) {
  const channel = revocationChannel();
  const receive = ({ data }: MessageEvent<Revocation>) => {
    if (data?.userId !== scope.userId) return;
    if (data.channelIds === null) callback(null);
    else if (data.workspaceId === scope.workspaceId && Array.isArray(data.channelIds)) callback(data.channelIds);
  };
  channel?.addEventListener('message', receive);
  return () => channel?.removeEventListener('message', receive);
}

export async function deleteHistory(scope: HistoryScope, id: string) {
  revocationChannel()?.postMessage({ ...scope, channelIds: [id] });
  try {
    const key = channelKey(scope, id);
    await transaction('readwrite', async (rows, epochs) => {
      rows.delete(key);
      epochs.put(revisionId(), key);
    });
  } catch { /* Storage can be unavailable. */ }
}

export async function pruneHistory(scope: HistoryScope, allowed: Set<string>) {
  try {
    const removed = await transaction('readwrite', async (rows, epochs) => {
      const ids: string[] = [];
      for (const key of await result(rows.getAllKeys(prefixRange([scope.userId, scope.workspaceId])))) {
        if (Array.isArray(key) && !allowed.has(String(key[2]))) {
          rows.delete(key);
          epochs.put(revisionId(), key);
          ids.push(String(key[2]));
        }
      }
      return ids;
    });
    if (removed.length) revocationChannel()?.postMessage({ ...scope, channelIds: removed });
  } catch { /* Storage can be unavailable. */ }
}

export async function clearAccountHistory(userId: string) {
  if (!userId) return;
  revocationChannel()?.postMessage({ userId, channelIds: null });
  try {
    await transaction('readwrite', async (rows, epochs) => {
      rows.delete(prefixRange([userId]));
      epochs.delete(prefixRange([userId]));
      epochs.put(revisionId(), [userId]);
    });
  } catch { /* Storage can be unavailable. */ }
}
