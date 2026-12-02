import { useCallback, useEffect, useRef, useState } from 'react';

export type WorkspacePage = 'messages' | 'agents' | 'activity' | 'solo-draft';

function currentPage(): WorkspacePage {
  const page = new URLSearchParams(location.hash.slice(1)).get('page');
  return page === 'agents' || page === 'activity' || page === 'solo-draft' ? page : 'messages';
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
    setPage(currentPage());
  }, []);

  useEffect(() => {
    sync();
    window.addEventListener('popstate', sync);
    window.addEventListener('hashchange', sync);
    return () => {
      window.removeEventListener('popstate', sync);
      window.removeEventListener('hashchange', sync);
    };
  }, [sync]);

  const visit = useCallback((nextPage: WorkspacePage, channel?: string, message?: string, replace = false, agent?: string | null) => {
    const query = new URLSearchParams();
    if (channel) query.set('channel', channel);
    if (message) query.set('message', message);
    if (nextPage !== 'messages') query.set('page', nextPage);
    if (agent) query.set('agent', agent);
    const hash = query.size ? '#' + query.toString() : '';
    if (location.hash !== hash) {
      if (replace) {
        history.replaceState(history.state, '', location.pathname + location.search + hash);
      } else {
        const index = (history.state?.bubaiNavigation?.index ?? 0) + 1;
        stack.current.end = index;
        history.pushState({ bubaiNavigation: { id: stack.current.id, index } }, '', location.pathname + location.search + hash);
      }
    }
    sync();
  }, [sync]);

  return { page, visit, canGoBack: position > 0, canGoForward: position < stack.current.end };
}
