import { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch } from '../auth/auth-client';
import type { ActivityItem } from './ActivityPanel';

type ActivityFeed = { items: ActivityItem[]; totalUnread: number };
const emptyFeed: ActivityFeed = { items: [], totalUnread: 0 };

export interface UseActivityFeedOptions {
  /** Gate fetching until the workspace bootstrap is ready or the panel is opened. Defaults to true. */
  enabled?: boolean;
  /** Defer the initial mount request until browser idle so it does not compete with critical bootstrap queries. */
  defer?: boolean;
}

export function useActivityFeed(
  serverHttp: string,
  userId: string,
  includeRead = false,
  options?: UseActivityFeedOptions,
) {
  const enabled = options?.enabled ?? true;
  const defer = options?.defer ?? false;
  const deferRef = useRef(defer);
  deferRef.current = defer;
  const [feed, setFeed] = useState(emptyFeed);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const schedule = useRef<((immediate: boolean) => void) | null>(null);
  const refresh = useCallback(() => schedule.current?.(true), []);
  const invalidate = useCallback(() => schedule.current?.(false), []);

  useEffect(() => {
    if (!userId || !enabled) return;
    const controller = new AbortController();
    const { signal } = controller;
    const params = new URLSearchParams({ userId, includeRead: String(includeRead) });
    let timer: ReturnType<typeof setTimeout> | undefined;
    let idleHandle: number | undefined;
    let fetching = false;
    let dirty = false;

    const cancelPendingTimers = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (idleHandle !== undefined && typeof window !== 'undefined') {
        const cancelIdle = (
          window as Window & { cancelIdleCallback?: (handle: number) => void }
        ).cancelIdleCallback;
        cancelIdle?.(idleHandle);
        idleHandle = undefined;
      }
    };

    async function load() {
      cancelPendingTimers();
      fetching = true;
      dirty = false;
      setLoading(true);
      try {
        const response = await apiFetch(`${serverHttp}/api/activity?${params}`, { signal });
        if (!response.ok) throw new Error('Could not load activity');
        const snapshot: ActivityFeed = await response.json();
        if (!Array.isArray(snapshot.items) || !Number.isSafeInteger(snapshot.totalUnread) || snapshot.totalUnread < 0) {
          throw new Error('Invalid activity summary');
        }
        if (!signal.aborted) {
          setFeed(snapshot);
          setFailed(false);
        }
      } catch {
        if (!signal.aborted) setFailed(true);
      } finally {
        fetching = false;
        if (!signal.aborted) {
          setLoading(false);
          if (dirty) request(false);
        }
      }
    }

    // Keep one request in flight. A burst of edits or receipts needs one follow-up
    // even when it arrives while the previous snapshot is still being fetched.
    function request(immediate: boolean) {
      if (fetching) {
        dirty = true;
      } else if (immediate) {
        cancelPendingTimers();
        void load();
      } else if (timer === undefined && idleHandle === undefined) {
        timer = setTimeout(load, 350);
      }
    }

    schedule.current = request;
    if (deferRef.current) {
      const requestIdle =
        typeof window !== 'undefined'
          ? (
              window as Window & {
                requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
              }
            ).requestIdleCallback
          : undefined;
      if (typeof requestIdle === 'function') {
        idleHandle = requestIdle(() => {
          idleHandle = undefined;
          if (!signal.aborted) void load();
        }, { timeout: 1200 });
      } else {
        timer = setTimeout(load, 250);
      }
    } else {
      request(true);
    }

    const resume = () => { if (document.visibilityState === 'visible') request(false); };
    window.addEventListener('focus', resume);
    document.addEventListener('visibilitychange', resume);
    return () => {
      schedule.current = null;
      cancelPendingTimers();
      controller.abort();
      window.removeEventListener('focus', resume);
      document.removeEventListener('visibilitychange', resume);
    };
  }, [serverHttp, userId, includeRead, enabled]);

  return { ...feed, loading, failed, refresh, invalidate };
}
