import { startTransition, useCallback, useEffect, useRef, useState } from 'react';
import {
  buildWorkspaceUrl,
  parseWorkspaceRoute,
  type WorkspacePage,
} from './workspace-route';

export type { WorkspacePage };

function currentPage(): WorkspacePage {
  return parseWorkspaceRoute(window.location).page;
}

export function useWorkspaceHistory() {
  const [page, setPage] = useState(currentPage);
  const [position, setPosition] = useState(0);
  const stack = useRef({ id: '', end: 0 });
  const sync = useCallback(() => {
    const entry = history.state?.bubaiNavigation;
    if (entry?.id === stack.current.id) {
      setPosition(entry.index);
    } else {
      // A fresh tab, workspace or externally opened link starts a new local history.
      stack.current = { id: Math.random().toString(36).slice(2), end: 0 };
      history.replaceState({ ...history.state, bubaiNavigation: { id: stack.current.id, index: 0 } }, '');
      setPosition(0);
    }
    startTransition(() => {
      setPage(currentPage());
    });
  }, []);

  useEffect(() => {
    sync();
    window.addEventListener('popstate', sync);
    return () => {
      window.removeEventListener('popstate', sync);
    };
  }, [sync]);

  const visit = useCallback((
    nextPage: WorkspacePage,
    channel?: string,
    message?: string,
    replace = false,
    agent?: string | null,
    workshop?: { installationId?: string | null; pluginId?: string | null } | null,
  ) => {
    const target = buildWorkspaceUrl(nextPage, channel, message, agent, workshop);
    const current = location.pathname + location.search;
    if (current !== target) {
      if (replace) {
        history.replaceState(history.state, '', target);
      } else {
        const index = (history.state?.bubaiNavigation?.index ?? 0) + 1;
        stack.current.end = index;
        history.pushState({ bubaiNavigation: { id: stack.current.id, index } }, '', target);
      }
    }
    sync();
  }, [sync]);

  return { page, visit, canGoBack: position > 0, canGoForward: position < stack.current.end };
}
