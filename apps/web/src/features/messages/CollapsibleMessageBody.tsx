import {
  useCallback,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';
import { useTranslation } from 'react-i18next';
import { CaretDownIcon, CaretUpIcon } from '../../design-system/icons/index';
import styles from './CollapsibleMessageBody.module.css';

export const MESSAGE_FOLD_COLLAPSED_HEIGHT_PX = 320;
export const MESSAGE_FOLD_THRESHOLD_PX = 400;
export const MESSAGE_FOLD_UNFOLD_HYSTERESIS_PX = 352;

const MAX_EXPANDED_CACHE_ENTRIES = 500;
const EXPANDED_STORAGE_KEY = 'bubai.expandedMessageBodies.v1';
const expandedBodyKeys = new Set<string>();
let expandedStorageHydrated = false;

function hydrateExpandedFromStorage(): void {
  if (expandedStorageHydrated) return;
  expandedStorageHydrated = true;
  if (typeof window === 'undefined') return;
  try {
    const raw = window.localStorage.getItem(EXPANDED_STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return;
    for (const entry of parsed) {
      if (typeof entry === 'string' && entry.length > 0) {
        expandedBodyKeys.add(entry);
      }
    }
    while (expandedBodyKeys.size > MAX_EXPANDED_CACHE_ENTRIES) {
      const oldest = expandedBodyKeys.values().next().value;
      if (oldest === undefined) break;
      expandedBodyKeys.delete(oldest);
    }
  } catch {
    // Storage disabled, restricted, or corrupted — degrade gracefully to in-memory only.
  }
}

function persistExpandedToStorage(): void {
  if (typeof window === 'undefined') return;
  try {
    if (expandedBodyKeys.size === 0) {
      window.localStorage.removeItem(EXPANDED_STORAGE_KEY);
    } else {
      window.localStorage.setItem(
        EXPANDED_STORAGE_KEY,
        JSON.stringify(Array.from(expandedBodyKeys)),
      );
    }
  } catch {
    // Quota exceeded or storage disabled — keep in-memory state working.
  }
}

function readExpanded(key: string): boolean {
  hydrateExpandedFromStorage();
  return expandedBodyKeys.has(key);
}

function writeExpanded(key: string, expanded: boolean): void {
  hydrateExpandedFromStorage();
  if (expanded) {
    expandedBodyKeys.delete(key);
    expandedBodyKeys.add(key);
    while (expandedBodyKeys.size > MAX_EXPANDED_CACHE_ENTRIES) {
      const oldest = expandedBodyKeys.values().next().value;
      if (oldest === undefined) break;
      expandedBodyKeys.delete(oldest);
    }
  } else {
    expandedBodyKeys.delete(key);
  }
  persistExpandedToStorage();
}

export function clearExpandedMessageBodiesForTest(): void {
  expandedBodyKeys.clear();
  expandedStorageHydrated = false;
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.removeItem(EXPANDED_STORAGE_KEY);
    } catch {
      // Ignore storage failures in restricted test environments.
    }
  }
}

function measureExceedsThreshold(el: HTMLElement, prev: boolean): boolean {
  const height = Math.ceil(Math.max(el.scrollHeight, el.getBoundingClientRect().height));
  return prev
    ? height > MESSAGE_FOLD_UNFOLD_HYSTERESIS_PX
    : height > MESSAGE_FOLD_THRESHOLD_PX;
}

export interface MessageBodyCollapseConfig {
  messageId: string;
  scope: 'timeline' | 'thread';
  enabled: boolean;
  own?: boolean;
  rowRef?: RefObject<HTMLDivElement | null>;
}

interface CollapsibleMessageBodyProps {
  className: string;
  collapse?: MessageBodyCollapseConfig;
  children: ReactNode;
}

/**
 * Wraps a message's `.text` container so tall non-last messages collapse cleanly
 * by height with an alpha mask fade and an inline expand/collapse control, while
 * keeping `<div class="text">` as a direct child of `.messageBubble` so all
 * editorial Markdown typography selectors match identically.
 */
export function CollapsibleMessageBody({
  className,
  collapse,
  children,
}: CollapsibleMessageBodyProps) {
  const { t } = useTranslation('chat');
  const bodyId = useId();
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const enabled = Boolean(collapse?.enabled);
  const cacheKey = collapse ? `${collapse.scope}:${collapse.messageId}` : '';

  const [expanded, setExpanded] = useState<boolean>(() =>
    cacheKey ? readExpanded(cacheKey) : false,
  );
  const [exceedsThreshold, setExceedsThreshold] = useState(false);

  // Keep local state in sync when Virtua recycles or messageId/scope changes.
  useLayoutEffect(() => {
    setExpanded(cacheKey ? readExpanded(cacheKey) : false);
  }, [cacheKey]);

  // Re-evaluate full content height whenever fold eligibility or body children change.
  useLayoutEffect(() => {
    if (!enabled) {
      setExceedsThreshold(false);
      return;
    }
    const el = bodyRef.current;
    if (!el) return;
    setExceedsThreshold((prev) => measureExceedsThreshold(el, prev));
  }, [enabled, cacheKey, children]);

  // Observe layout/width changes without tearing down ResizeObserver on every re-render.
  useLayoutEffect(() => {
    if (!enabled) return;
    const el = bodyRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      setExceedsThreshold((prev) => measureExceedsThreshold(el, prev));
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [enabled, cacheKey]);

  const isCollapsible = enabled && exceedsThreshold;
  const isCollapsed = isCollapsible && !expanded;

  const handleToggle = useCallback(() => {
    const nextExpanded = !expanded;
    if (cacheKey) {
      writeExpanded(cacheKey, nextExpanded);
    }
    setExpanded(nextExpanded);

    if (!nextExpanded && collapse?.rowRef?.current) {
      const rowEl = collapse.rowRef.current;
      requestAnimationFrame(() => {
        const scroller = rowEl.closest<HTMLElement>('[data-message-scroller]');
        if (!scroller) return;
        const rowRect = rowEl.getBoundingClientRect();
        const scrollerRect = scroller.getBoundingClientRect();
        if (rowRect.top < scrollerRect.top) {
          rowEl.scrollIntoView({ block: 'nearest' });
        }
      });
    }
  }, [expanded, cacheKey, collapse]);

  return (
    <>
      <div
        ref={bodyRef}
        id={isCollapsible ? bodyId : undefined}
        className={isCollapsed ? `${className} ${styles.viewportCollapsed}` : className}
        data-message-body-collapsible={isCollapsible ? 'true' : undefined}
        data-message-body-collapsed={isCollapsed ? 'true' : undefined}
      >
        {children}
      </div>
      {isCollapsible && (
        <div
          className={styles.footer}
          data-collapsed={isCollapsed ? 'true' : 'false'}
          data-own={collapse?.own ? 'true' : undefined}
        >
          <button
            type="button"
            className={styles.toggle}
            data-testid="message-body-collapse-toggle"
            aria-expanded={!isCollapsed}
            aria-controls={bodyId}
            onClick={handleToggle}
          >
            <span>
              {isCollapsed
                ? t('chat:message.showMore', 'Show more')
                : t('chat:message.showLess', 'Show less')}
            </span>
            {isCollapsed ? (
              <CaretDownIcon size={14} className={styles.toggleIcon} aria-hidden="true" />
            ) : (
              <CaretUpIcon size={14} className={styles.toggleIcon} aria-hidden="true" />
            )}
          </button>
        </div>
      )}
    </>
  );
}
