import Storage from 'expo-sqlite/kv-store';
import * as SecureStore from 'expo-secure-store';
import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react';
import { AppState, type AppStateStatus } from 'react-native';
import {
  cached,
  flushPendingSnapshots,
  saveSnapshot,
  saveSnapshotImmediate,
} from './localTimeline';

export type DraftScope = readonly (string | null)[];
export type DraftTarget = { channel: string; thread?: string };
export type ComposerDraft = DraftTarget & { text: string };

const DRAFT_DEBOUNCE_MS = 300;

const draftMemory = new Map<string, string>();
const draftIndexMemory = new Map<string, DraftTarget[]>();
const listeners = new Map<string, Set<() => void>>();
const pendingDraftWrites = new Map<string, string>();
const pendingDraftTimers = new Map<string, ReturnType<typeof setTimeout>>();
const draftWriteChains = new Map<string, Promise<void>>();

function sqlDraftKey(scope: DraftScope): string {
  return JSON.stringify(['draft', ...scope]);
}

function legacyDraftKey(scope: DraftScope): string {
  return (
    'bubai.draft.' +
    Array.from(JSON.stringify(scope), (c) => c.codePointAt(0)!.toString(16)).join('.')
  );
}

function indexKey(account: DraftScope): string {
  return JSON.stringify(['activity-drafts', ...account.slice(0, 3)]);
}

function notifyListeners(sqlKey: string): void {
  const callbacks = listeners.get(sqlKey);
  if (!callbacks?.size) return;
  for (const notify of callbacks) {
    notify();
  }
}

function readIndex(account: DraftScope): DraftTarget[] {
  const key = indexKey(account);
  const inMemory = draftIndexMemory.get(key);
  if (inMemory) return inMemory;
  const loaded = cached<DraftTarget[]>(key);
  const list = Array.isArray(loaded) ? loaded.slice() : [];
  draftIndexMemory.set(key, list);
  return list;
}

function track(scope: DraftScope, hasText: boolean, immediate = false): void {
  const channel = scope[3];
  if (!channel) return;
  const thread = scope[4] || undefined;
  const key = indexKey(scope);
  const current = readIndex(scope);
  const existingIdx = current.findIndex((t) => t.channel === channel && t.thread === thread);
  if ((hasText && existingIdx === 0) || (!hasText && existingIdx < 0)) return;
  const next = current.slice();
  if (existingIdx >= 0) next.splice(existingIdx, 1);
  if (hasText) next.unshift(thread ? { channel, thread } : { channel });
  draftIndexMemory.set(key, next);
  if (immediate) {
    void saveSnapshotImmediate(key, next);
  } else {
    saveSnapshot(key, next);
  }
}

function enqueueDiskWrite(sqlKey: string, task: () => Promise<void>): Promise<void> {
  const prev = draftWriteChains.get(sqlKey) ?? Promise.resolve();
  const next = prev
    .catch(() => {})
    .then(task)
    .catch(() => {})
    .finally(() => {
      if (draftWriteChains.get(sqlKey) === next) {
        draftWriteChains.delete(sqlKey);
      }
    });
  draftWriteChains.set(sqlKey, next);
  return next;
}

function persistDraftKeyNow(sqlKey: string): Promise<void> {
  const timer = pendingDraftTimers.get(sqlKey);
  if (timer !== undefined) {
    clearTimeout(timer);
    pendingDraftTimers.delete(sqlKey);
  }
  if (!pendingDraftWrites.has(sqlKey)) {
    return draftWriteChains.get(sqlKey) ?? Promise.resolve();
  }
  const value = pendingDraftWrites.get(sqlKey)!;
  pendingDraftWrites.delete(sqlKey);

  return enqueueDiskWrite(sqlKey, async () => {
    if (value === '') {
      await Storage.removeItem(sqlKey);
    } else {
      await Storage.setItem(sqlKey, value);
    }
  });
}

function scheduleDraftPersist(sqlKey: string, value: string): void {
  pendingDraftWrites.set(sqlKey, value);
  const existing = pendingDraftTimers.get(sqlKey);
  if (existing !== undefined) {
    clearTimeout(existing);
  }
  const timer = setTimeout(() => {
    pendingDraftTimers.delete(sqlKey);
    void persistDraftKeyNow(sqlKey);
  }, DRAFT_DEBOUNCE_MS);
  pendingDraftTimers.set(sqlKey, timer);
}

function readDraft(scope: DraftScope): string {
  const sqlKey = sqlDraftKey(scope);
  if (draftMemory.has(sqlKey)) {
    return draftMemory.get(sqlKey)!;
  }

  let sqlValue: string | null = null;
  try {
    sqlValue = Storage.getItemSync(sqlKey);
  } catch {
    sqlValue = null;
  }
  if (sqlValue != null && sqlValue !== '') {
    draftMemory.set(sqlKey, sqlValue);
    return sqlValue;
  }

  // One-time fallback to legacy SecureStore entry, followed by async migration & cleanup
  const legacyKey = legacyDraftKey(scope);
  let legacyValue: string | null = null;
  try {
    legacyValue = SecureStore.getItem(legacyKey);
  } catch {
    legacyValue = null;
  }
  if (legacyValue != null && legacyValue !== '') {
    draftMemory.set(sqlKey, legacyValue);
    void enqueueDiskWrite(sqlKey, async () => {
      await Storage.setItem(sqlKey, legacyValue!);
      await SecureStore.deleteItemAsync(legacyKey).catch(() => {});
    });
    if (legacyValue.trim()) {
      track(scope, true);
    }
    return legacyValue;
  }

  draftMemory.set(sqlKey, '');
  return '';
}

export function getDraftValue(...scope: DraftScope): string {
  return readDraft(scope);
}

export function setDraftValue(scope: DraftScope, value: string): void {
  const sqlKey = sqlDraftKey(scope);
  const prev = draftMemory.has(sqlKey) ? draftMemory.get(sqlKey)! : readDraft(scope);
  if (prev === value) return;
  draftMemory.set(sqlKey, value);
  const prevHasText = Boolean(prev.trim());
  const nextHasText = Boolean(value.trim());
  if (prevHasText !== nextHasText || nextHasText) {
    track(scope, nextHasText);
  }
  scheduleDraftPersist(sqlKey, value);
  notifyListeners(sqlKey);
}

export function flushDrafts(): Promise<void> {
  const keys = Array.from(pendingDraftWrites.keys());
  for (const sqlKey of keys) {
    void persistDraftKeyNow(sqlKey);
  }
  const chains = Array.from(draftWriteChains.values());
  return Promise.all([...chains, flushPendingSnapshots()]).then(() => {});
}

AppState?.addEventListener?.('change', (nextState: AppStateStatus) => {
  if (nextState === 'background' || nextState === 'inactive') {
    void flushDrafts();
  }
});

export function listDrafts(account: DraftScope, channels: string[]): ComposerDraft[] {
  const targets = readIndex(account);
  if (!targets.length) return [];
  const allowed = new Set(channels);
  const drafts: ComposerDraft[] = [];
  const stale: DraftTarget[] = [];

  for (const target of targets) {
    if (!allowed.has(target.channel)) continue;
    const scope: DraftScope = [
      ...account,
      target.channel,
      ...(target.thread ? [target.thread] : []),
    ];
    const text = readDraft(scope);
    if (text.trim()) {
      drafts.push({ ...target, text });
    } else {
      stale.push(target);
    }
  }

  if (stale.length) {
    const staleKeys = new Set(stale.map((t) => `${t.channel}\0${t.thread ?? ''}`));
    const pruned = targets.filter((t) => !staleKeys.has(`${t.channel}\0${t.thread ?? ''}`));
    const key = indexKey(account);
    draftIndexMemory.set(key, pruned);
    saveSnapshot(key, pruned);
  }

  return drafts;
}

export function discardDraft(account: DraftScope, target: DraftTarget): void {
  const scope: DraftScope = [
    ...account,
    target.channel,
    ...(target.thread ? [target.thread] : []),
  ];
  const sqlKey = sqlDraftKey(scope);
  const legacyKey = legacyDraftKey(scope);
  draftMemory.set(sqlKey, '');
  pendingDraftWrites.set(sqlKey, '');
  void persistDraftKeyNow(sqlKey);
  void SecureStore.deleteItemAsync(legacyKey).catch(() => {});
  track(scope, false, true);
  notifyListeners(sqlKey);
}

export function useDraft(...scope: DraftScope) {
  const sqlKey = sqlDraftKey(scope);
  const stableScope = useMemo(() => [...scope] as DraftScope, [sqlKey]);

  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      let callbacks = listeners.get(sqlKey);
      if (!callbacks) {
        callbacks = new Set();
        listeners.set(sqlKey, callbacks);
      }
      callbacks.add(onStoreChange);
      return () => {
        callbacks!.delete(onStoreChange);
        if (!callbacks!.size) {
          listeners.delete(sqlKey);
        }
        if (pendingDraftWrites.has(sqlKey)) {
          void persistDraftKeyNow(sqlKey);
          void flushPendingSnapshots();
        }
      };
    },
    [sqlKey],
  );

  const getSnapshot = useCallback(() => readDraft(stableScope), [stableScope]);
  const value = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  useEffect(() => {
    if (readDraft(stableScope).trim()) {
      track(stableScope, true);
    }
  }, [stableScope]);

  const update = useCallback(
    (next: string | ((previous: string) => string)) => {
      const current = readDraft(stableScope);
      const nextValue = typeof next === 'function' ? next(current) : next;
      setDraftValue(stableScope, nextValue);
    },
    [stableScope],
  );

  return [value, update, sqlKey] as const;
}
