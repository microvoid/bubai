import { useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { readView, writeView } from '../../shared/view-state';
import { ResizeHandle } from '../panels/ResizeHandle';
import styles from './Messages.module.css';

const MIN_COLUMN_WIDTH = 340;
const SCOPE = 'buzz-botmux-workspace';
const WIDTH_KEY = 'thread-panel-width';

export function ResizableThreadPanel({ children }: { children: ReactNode }) {
  const panel = useRef<HTMLElement>(null);
  const [width, setWidth] = useState(() => {
    const saved = readView<unknown>(SCOPE, WIDTH_KEY, null);
    return typeof saved === 'number' && Number.isFinite(saved) && saved >= MIN_COLUMN_WIDTH
      ? saved : null;
  });
  const [maxWidth, setMaxWidth] = useState(MIN_COLUMN_WIDTH);

  useLayoutEffect(() => {
    const split = panel.current?.parentElement;
    if (!split) return;
    const measure = () => setMaxWidth(Math.max(MIN_COLUMN_WIDTH, split.clientWidth - MIN_COLUMN_WIDTH));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(split);
    return () => observer.disconnect();
  }, []);

  function saveWidth(next: number | null) {
    const value = next === null ? null : Math.max(MIN_COLUMN_WIDTH, Math.min(maxWidth, Math.round(next)));
    setWidth(value);
    writeView(SCOPE, WIDTH_KEY, value);
  }

  return (
    <aside
      ref={panel}
      className={styles.topicPanel}
      style={{ '--topic-width': width === null ? undefined : `${Math.min(width, maxWidth)}px` } as CSSProperties}
      data-details-sheet-surface=""
      data-reading-surface=""
      aria-label="Thread"
    >
      <ResizeHandle
        className={styles.topicResizeHandle}
        label="Resize thread panel"
        direction={-1}
        property="--topic-width"
        width={width ?? MIN_COLUMN_WIDTH}
        min={MIN_COLUMN_WIDTH}
        max={maxWidth}
        setWidth={saveWidth}
        reset={() => saveWidth(null)}
      />
      {children}
    </aside>
  );
}
