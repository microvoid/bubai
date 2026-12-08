import { reconcileTimeline, type LocalMessage } from './reconcileTimeline';
export type { LocalMessage } from './reconcileTimeline';
import Storage from 'expo-sqlite/kv-store';
import { useMemo, useSyncExternalStore } from 'react';
import { AppState, InteractionManager, type AppStateStatus } from 'react-native';
import type { ChatMessage } from '@bubai/chat-client';

const MAX_CACHE_ENTRIES = 64;
const SNAPSHOT_DEBOUNCE_MS = 120;
const TIMELINE_PERSIST_DEBOUNCE_MS = 500;

const memoryCache = new Map<string, unknown>();
const pendingWrites = new Map<string, unknown>();
const pendingTimers = new Map<string, ReturnType<typeof setTimeout>>();
const pendingInteractions = new Map<string, { cancel: () => void }>();
const inFlightValues = new Map<string, unknown>();
const writeSeq = new Map<string, number>();
const writeChains = new Map<string, Promise<void>>();
const preFlushHooks = new Set<() => void>();

function setMemoryCache(key: string, value: unknown): void {
  if (memoryCache.has(key)) {
    memoryCache.delete(key);
  }
  memoryCache.set(key, value);
  if (memoryCache.size > MAX_CACHE_ENTRIES) {
    const oldestKey = memoryCache.keys().next().value;
    if (oldestKey !== undefined) {
      memoryCache.delete(oldestKey);
    }
  }
}

function getMemoryCache<T>(key: string): { hit: true; value: T } | { hit: false } {
  if (!memoryCache.has(key)) return { hit: false };
  const value = memoryCache.get(key) as T;
  // Refresh LRU recency
  memoryCache.delete(key);
  memoryCache.set(key, value);
  return { hit: true, value };
}

function cancelScheduledFlush(key: string): void {
  const timer = pendingTimers.get(key);
  if (timer !== undefined) {
    clearTimeout(timer);
    pendingTimers.delete(key);
  }
  const interaction = pendingInteractions.get(key);
  if (interaction) {
    interaction.cancel();
    pendingInteractions.delete(key);
  }
}

function writeKeyToDisk(key: string): Promise<void> {
  cancelScheduledFlush(key);
  if (!pendingWrites.has(key)) {
    return writeChains.get(key) ?? Promise.resolve();
  }
  const value = pendingWrites.get(key);
  pendingWrites.delete(key);

  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(value);
  } catch {
    return writeChains.get(key) ?? Promise.resolve();
  }
  if (serialized === undefined) {
    return writeChains.get(key) ?? Promise.resolve();
  }

  const seq = (writeSeq.get(key) ?? 0) + 1;
  writeSeq.set(key, seq);
  inFlightValues.set(key, value);

  const prev = writeChains.get(key) ?? Promise.resolve();
  const next = prev
    .catch(() => {})
    .then(() => Storage.setItem(key, serialized!))
    .catch(() => {})
    .finally(() => {
      if (writeSeq.get(key) === seq) {
        inFlightValues.delete(key);
      }
      if (writeChains.get(key) === next) {
        writeChains.delete(key);
      }
    });
  writeChains.set(key, next);
  return next;
}

export function cached<T>(key: string): T | undefined {
  if (pendingWrites.has(key)) {
    const value = pendingWrites.get(key) as T;
    setMemoryCache(key, value);
    return value;
  }
  if (inFlightValues.has(key)) {
    const value = inFlightValues.get(key) as T;
    setMemoryCache(key, value);
    return value;
  }
  const hit = getMemoryCache<T>(key);
  if (hit.hit) return hit.value;

  let raw: string | null = null;
  try {
    raw = Storage.getItemSync(key);
  } catch {
    return undefined;
  }
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as T;
    setMemoryCache(key, parsed);
    return parsed;
  } catch {
    return undefined;
  }
}

export function saveSnapshot(key: string, value: unknown): void {
  setMemoryCache(key, value);
  pendingWrites.set(key, value);
  cancelScheduledFlush(key);

  const timer = setTimeout(() => {
    pendingTimers.delete(key);
    if (!pendingWrites.has(key)) return;
    if (InteractionManager?.runAfterInteractions) {
      let completed = false;
      const handle = InteractionManager.runAfterInteractions(() => {
        completed = true;
        pendingInteractions.delete(key);
        void writeKeyToDisk(key);
      });
      if (!completed && pendingWrites.has(key)) {
        pendingInteractions.set(key, handle);
      }
    } else {
      void writeKeyToDisk(key);
    }
  }, SNAPSHOT_DEBOUNCE_MS);
  pendingTimers.set(key, timer);
}

export function saveSnapshotImmediate(key: string, value: unknown): Promise<void> {
  setMemoryCache(key, value);
  pendingWrites.set(key, value);
  return writeKeyToDisk(key);
}

export function flushPendingSnapshots(): Promise<void> {
  for (const hook of preFlushHooks) {
    try {
      hook();
    } catch {
      // ignore pre-flush hook errors
    }
  }
  const keys = Array.from(pendingWrites.keys());
  for (const key of keys) {
    void writeKeyToDisk(key);
  }
  const chains = Array.from(writeChains.values());
  return chains.length ? Promise.all(chains).then(() => {}) : Promise.resolve();
}

AppState?.addEventListener?.('change', (nextState: AppStateStatus) => {
  if (nextState === 'background' || nextState === 'inactive') {
    void flushPendingSnapshots();
  }
});

type Settlement = (id: string, changes: Partial<LocalMessage>) => void;
const mounted = new Map<string, Set<Settlement>>();

function patchDelivery(rows: LocalMessage[], id: string, changes: Partial<LocalMessage>) {
  return rows.map((row) => (row.id === id && row.delivery ? { ...row, ...changes } : row));
}

export function settleQueued(key: string, id: string, changes: Partial<LocalMessage>) {
  const listeners = mounted.get(key);
  if (listeners?.size) {
    for (const settle of listeners) settle(id, changes);
    return;
  }
  const rows = cached<LocalMessage[]>(key);
  if (rows) saveSnapshot(key, patchDelivery(rows, id, changes));
}

export function useTimeline(
  server: string | null,
  user: string,
  org: string | null,
  channel: string,
  root: string | null,
) {
  const key = JSON.stringify(['timeline', server, user, org, channel, root]);
  const store = useMemo(() => {
    const outboxKey = JSON.stringify(['outbox', server, user, org]);
    const outbox =
      cached<Array<{ messageId: string; delivery?: LocalMessage['delivery'] }>>(outboxKey) ?? [];
    let rows = (cached<LocalMessage[]>(key) ?? []).map((row) => {
      if (row.delivery !== 'sending') return row;
      const entry = outbox.find((item) => item.messageId === row.id);
      return {
        ...row,
        delivery: entry ? (entry.delivery ?? 'queued') : 'failed',
      } as LocalMessage;
    });
    const listeners = new Set<() => void>();
    let flushTimer: ReturnType<typeof setTimeout> | undefined;
    let dirty = false;

    function buildSnapshot(): LocalMessage[] {
      const pending = rows.filter((row) => row.delivery);
      const latest = rows.filter((row) => !row.delivery).slice(-150);
      if (root && rows[0]?.id === root && !latest.some((x) => x.id === root)) {
        latest.unshift(rows[0]);
      }
      return [...latest, ...pending];
    }

    function persist(immediate = false) {
      clearTimeout(flushTimer);
      flushTimer = undefined;
      dirty = false;
      const snapshot = buildSnapshot();
      if (immediate) {
        void saveSnapshotImmediate(key, snapshot);
      } else {
        saveSnapshot(key, snapshot);
      }
    }

    function flushIfDirty() {
      if (flushTimer !== undefined || dirty) {
        persist(true);
      } else if (pendingWrites.has(key)) {
        void writeKeyToDisk(key);
      }
    }

    function update(next: LocalMessage[] | ((prev: LocalMessage[]) => LocalMessage[])) {
      const prior = rows;
      rows = typeof next === 'function' ? next(rows) : next;
      if (rows === prior) return;
      dirty = true;
      // Persist outbox/delivery transitions via async saveSnapshot right away.
      // Batch streaming edits to ordinary messages with a 500ms debounce.
      if (
        !prior.length ||
        rows.some((row) => row.delivery) ||
        prior.some((row) => row.delivery)
      ) {
        persist(false);
      } else if (!flushTimer) {
        flushTimer = setTimeout(() => persist(false), TIMELINE_PERSIST_DEBOUNCE_MS);
      }
      listeners.forEach((fn) => fn());
    }

    return {
      snapshot: () => rows,
      subscribe: (fn: () => void) => {
        const wasEmpty = listeners.size === 0;
        listeners.add(fn);
        if (wasEmpty) {
          preFlushHooks.add(flushIfDirty);
        }
        const settle: Settlement = (id, changes) =>
          update((previous) => patchDelivery(previous, id, changes));
        const callbacks = mounted.get(key) ?? new Set<Settlement>();
        callbacks.add(settle);
        mounted.set(key, callbacks);
        return () => {
          listeners.delete(fn);
          callbacks.delete(settle);
          if (!callbacks.size) mounted.delete(key);
          if (!listeners.size) {
            preFlushHooks.delete(flushIfDirty);
            flushIfDirty();
          }
        };
      },
      update,
      reconcile: (canonical: ChatMessage[], atRequest: LocalMessage[]) =>
        update((current) => reconcileTimeline(canonical, atRequest, current)),
    };
  }, [key, root, server, user, org]);
  const rows = useSyncExternalStore(store.subscribe, store.snapshot);
  return { rows, ...store };
}
