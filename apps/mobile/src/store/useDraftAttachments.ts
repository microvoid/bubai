import Storage from 'expo-sqlite/kv-store';
import { useCallback, useMemo, useSyncExternalStore } from 'react';
import type { StagedAttachment } from './reconcileTimeline';
import type { DraftScope } from './useDraft';

export const EMPTY_STAGED_ATTACHMENTS: readonly StagedAttachment[] = Object.freeze([]);

const attachmentMemory = new Map<string, readonly StagedAttachment[]>();
const listeners = new Map<string, Set<() => void>>();
const pendingWrites = new Map<string, readonly StagedAttachment[]>();
const writeChains = new Map<string, Promise<void>>();

function sqlAttachmentKey(scope: DraftScope): string {
  return JSON.stringify(['draft-attachments', ...scope]);
}

function notifyListeners(sqlKey: string): void {
  const callbacks = listeners.get(sqlKey);
  if (!callbacks?.size) return;
  for (const notify of callbacks) {
    notify();
  }
}

function normalizeStoredAttachments(raw: unknown): readonly StagedAttachment[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    return EMPTY_STAGED_ATTACHMENTS;
  }
  const seen = new Set<string>();
  const normalized: StagedAttachment[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const candidate = item as Record<string, unknown>;
    if (
      typeof candidate.id !== 'string' ||
      candidate.id.length === 0 ||
      typeof candidate.name !== 'string' ||
      typeof candidate.mimeType !== 'string' ||
      seen.has(candidate.id)
    ) {
      continue;
    }
    seen.add(candidate.id);
    normalized.push({
      id: candidate.id,
      name: candidate.name,
      mimeType: candidate.mimeType,
    });
  }
  return normalized.length > 0 ? Object.freeze(normalized) : EMPTY_STAGED_ATTACHMENTS;
}

function schedulePersist(sqlKey: string, value: readonly StagedAttachment[]): void {
  pendingWrites.set(sqlKey, value);
  if (writeChains.has(sqlKey)) return;

  const chain = Promise.resolve()
    .then(async () => {
      while (pendingWrites.has(sqlKey)) {
        const latest = pendingWrites.get(sqlKey)!;
        pendingWrites.delete(sqlKey);
        try {
          if (latest.length === 0) {
            await Storage.removeItem(sqlKey);
          } else {
            await Storage.setItem(sqlKey, JSON.stringify(latest));
          }
        } catch {
          // Ignore storage errors so composer interactions remain responsive.
        }
      }
    })
    .finally(() => {
      if (writeChains.get(sqlKey) === chain) {
        writeChains.delete(sqlKey);
      }
      if (pendingWrites.has(sqlKey)) {
        const pending = pendingWrites.get(sqlKey)!;
        schedulePersist(sqlKey, pending);
      }
    });

  writeChains.set(sqlKey, chain);
}

function readDraftAttachments(scope: DraftScope): readonly StagedAttachment[] {
  const sqlKey = sqlAttachmentKey(scope);
  if (attachmentMemory.has(sqlKey)) {
    return attachmentMemory.get(sqlKey)!;
  }

  let raw: string | null = null;
  try {
    raw = Storage.getItemSync(sqlKey);
  } catch {
    raw = null;
  }

  if (!raw) {
    attachmentMemory.set(sqlKey, EMPTY_STAGED_ATTACHMENTS);
    return EMPTY_STAGED_ATTACHMENTS;
  }

  try {
    const parsed: unknown = JSON.parse(raw);
    const normalized = normalizeStoredAttachments(parsed);
    attachmentMemory.set(sqlKey, normalized);
    return normalized;
  } catch {
    attachmentMemory.set(sqlKey, EMPTY_STAGED_ATTACHMENTS);
    return EMPTY_STAGED_ATTACHMENTS;
  }
}

export function getDraftAttachments(scope: DraftScope): readonly StagedAttachment[] {
  return readDraftAttachments(scope);
}

export function appendDraftAttachments(
  scope: DraftScope,
  files: readonly StagedAttachment[],
): void {
  if (!files.length) return;
  const sqlKey = sqlAttachmentKey(scope);
  const current = readDraftAttachments(scope);
  const seen = new Set(current.map((item) => item.id));
  const added: StagedAttachment[] = [];
  for (const file of files) {
    if (!file?.id || seen.has(file.id)) continue;
    seen.add(file.id);
    added.push({
      id: file.id,
      name: file.name,
      mimeType: file.mimeType,
    });
  }
  if (!added.length) return;
  const next: readonly StagedAttachment[] = Object.freeze([...current, ...added]);
  attachmentMemory.set(sqlKey, next);
  schedulePersist(sqlKey, next);
  notifyListeners(sqlKey);
}

export function prependDraftAttachments(
  scope: DraftScope,
  files: readonly StagedAttachment[],
): void {
  if (!files.length) return;
  const sqlKey = sqlAttachmentKey(scope);
  const current = readDraftAttachments(scope);
  const seen = new Set(current.map((item) => item.id));
  const toPrepend: StagedAttachment[] = [];
  for (const file of files) {
    if (!file?.id || seen.has(file.id)) continue;
    seen.add(file.id);
    toPrepend.push({
      id: file.id,
      name: file.name,
      mimeType: file.mimeType,
    });
  }
  if (!toPrepend.length) return;
  const next: readonly StagedAttachment[] = Object.freeze([...toPrepend, ...current]);
  attachmentMemory.set(sqlKey, next);
  schedulePersist(sqlKey, next);
  notifyListeners(sqlKey);
}

export function removeDraftAttachment(
  scope: DraftScope,
  id: string,
): StagedAttachment | undefined {
  const sqlKey = sqlAttachmentKey(scope);
  const current = readDraftAttachments(scope);
  const idx = current.findIndex((item) => item.id === id);
  if (idx < 0) return undefined;
  const removed = current[idx];
  const next: readonly StagedAttachment[] =
    current.length === 1
      ? EMPTY_STAGED_ATTACHMENTS
      : Object.freeze(current.filter((item) => item.id !== id));
  attachmentMemory.set(sqlKey, next);
  schedulePersist(sqlKey, next);
  notifyListeners(sqlKey);
  return removed;
}

export function consumeDraftAttachments(
  scope: DraftScope,
  ids: ReadonlySet<string>,
): void {
  if (!ids.size) return;
  const sqlKey = sqlAttachmentKey(scope);
  const current = readDraftAttachments(scope);
  if (!current.length) return;
  const remaining = current.filter((item) => !ids.has(item.id));
  if (remaining.length === current.length) return;
  const next: readonly StagedAttachment[] =
    remaining.length > 0 ? Object.freeze(remaining) : EMPTY_STAGED_ATTACHMENTS;
  attachmentMemory.set(sqlKey, next);
  schedulePersist(sqlKey, next);
  notifyListeners(sqlKey);
}

export function clearDraftAttachments(scope: DraftScope): StagedAttachment[] {
  const sqlKey = sqlAttachmentKey(scope);
  const current = readDraftAttachments(scope);
  if (!current.length) return [];
  const removed = current.slice();
  attachmentMemory.set(sqlKey, EMPTY_STAGED_ATTACHMENTS);
  schedulePersist(sqlKey, EMPTY_STAGED_ATTACHMENTS);
  notifyListeners(sqlKey);
  return removed;
}

export async function flushDraftAttachments(): Promise<void> {
  while (writeChains.size > 0) {
    await Promise.all(Array.from(writeChains.values()));
  }
}

export function useDraftAttachments(scope: DraftScope): readonly StagedAttachment[] {
  const sqlKey = sqlAttachmentKey(scope);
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
      };
    },
    [sqlKey],
  );

  const getSnapshot = useCallback(
    () => readDraftAttachments(stableScope),
    [stableScope],
  );

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function __resetDraftAttachmentsForTest(): void {
  attachmentMemory.clear();
  listeners.clear();
  pendingWrites.clear();
  writeChains.clear();
}
