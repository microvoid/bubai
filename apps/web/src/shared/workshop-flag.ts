import { useSyncExternalStore } from 'react';

export const WORKSHOP_STORAGE_KEY = 'bubai:workshop';
const WORKSHOP_FLAG_EVENT = 'bubai:workshop-flag-change';

const TRUTHY_VALUES = new Set(['1', 'true', 'on']);

export function parseWorkshopFlagValue(raw: string | null | undefined): boolean {
  if (typeof raw !== 'string') return false;
  return TRUTHY_VALUES.has(raw.trim().toLowerCase());
}

export function isWorkshopEnabled(
  storage?: Pick<Storage, 'getItem'> | null,
): boolean {
  try {
    const store =
      storage !== undefined
        ? storage
        : typeof window !== 'undefined'
          ? window.localStorage
          : null;
    if (!store) return false;
    return parseWorkshopFlagValue(store.getItem(WORKSHOP_STORAGE_KEY));
  } catch {
    return false;
  }
}

export function setWorkshopEnabled(
  enabled: boolean,
  storage?: Pick<Storage, 'setItem' | 'removeItem'> | null,
): void {
  try {
    const store =
      storage !== undefined
        ? storage
        : typeof window !== 'undefined'
          ? window.localStorage
          : null;
    if (!store) return;
    if (enabled) store.setItem(WORKSHOP_STORAGE_KEY, '1');
    else store.removeItem(WORKSHOP_STORAGE_KEY);
    if (typeof window !== 'undefined' && storage === undefined) {
      window.dispatchEvent(new CustomEvent(WORKSHOP_FLAG_EVENT));
    }
  } catch {
    // Ignore storage errors (e.g. private browsing or restricted iframe)
  }
}

function subscribeWorkshopFlag(onChange: () => void): () => void {
  if (typeof window === 'undefined') return () => {};
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === WORKSHOP_STORAGE_KEY) {
      onChange();
    }
  };
  const onLocalChange = () => onChange();
  window.addEventListener('storage', onStorage);
  window.addEventListener(WORKSHOP_FLAG_EVENT, onLocalChange);
  return () => {
    window.removeEventListener('storage', onStorage);
    window.removeEventListener(WORKSHOP_FLAG_EVENT, onLocalChange);
  };
}

export function useWorkshopEnabled(): boolean {
  return useSyncExternalStore(
    subscribeWorkshopFlag,
    () => isWorkshopEnabled(),
    () => false,
  );
}
