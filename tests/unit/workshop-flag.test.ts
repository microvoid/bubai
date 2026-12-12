import { describe, expect, it } from 'bun:test';
import {
  WORKSHOP_STORAGE_KEY,
  isWorkshopEnabled,
  parseWorkshopFlagValue,
  setWorkshopEnabled,
} from '../../apps/web/src/shared/workshop-flag';

function createMemoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem(key: string): string | null {
      return data.has(key) ? data.get(key)! : null;
    },
    setItem(key: string, value: string): void {
      data.set(key, String(value));
    },
    removeItem(key: string): void {
      data.delete(key);
    },
  };
}

describe('Workshop localStorage feature flag', () => {
  it('defaults to disabled when unset, empty, or falsy', () => {
    expect(WORKSHOP_STORAGE_KEY).toBe('bubai:workshop');
    expect(isWorkshopEnabled(createMemoryStorage())).toBe(false);
    expect(isWorkshopEnabled(null)).toBe(false);

    for (const raw of [null, undefined, '', '   ', '0', 'false', 'FALSE', 'off', 'no', 'random']) {
      expect(parseWorkshopFlagValue(raw)).toBe(false);
    }
  });

  it('enables only for explicit truthy values ("1", "true", "on")', () => {
    for (const raw of ['1', 'true', 'TRUE', ' true ', 'on', 'ON']) {
      expect(parseWorkshopFlagValue(raw)).toBe(true);
      expect(isWorkshopEnabled(createMemoryStorage({ [WORKSHOP_STORAGE_KEY]: raw }))).toBe(true);
    }
  });

  it('fails closed when localStorage throws a SecurityError', () => {
    const brokenStorage = {
      getItem() {
        throw new Error('SecurityError: storage denied');
      },
      setItem() {
        throw new Error('SecurityError: storage denied');
      },
      removeItem() {
        throw new Error('SecurityError: storage denied');
      },
    };
    expect(isWorkshopEnabled(brokenStorage)).toBe(false);
    expect(() => setWorkshopEnabled(true, brokenStorage)).not.toThrow();
    expect(() => setWorkshopEnabled(false, brokenStorage)).not.toThrow();
  });

  it('toggles cleanly via setWorkshopEnabled', () => {
    const storage = createMemoryStorage();
    expect(isWorkshopEnabled(storage)).toBe(false);

    setWorkshopEnabled(true, storage);
    expect(storage.getItem(WORKSHOP_STORAGE_KEY)).toBe('1');
    expect(isWorkshopEnabled(storage)).toBe(true);

    setWorkshopEnabled(false, storage);
    expect(storage.getItem(WORKSHOP_STORAGE_KEY)).toBeNull();
    expect(isWorkshopEnabled(storage)).toBe(false);
  });
});
