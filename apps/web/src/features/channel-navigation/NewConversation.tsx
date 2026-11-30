import { useEffect, useRef, useState } from 'react';
import { BubaiClient, type SoloDirectory, type SoloWorkspace } from '@buzz-botmux/chat-client';
import { AUTH_SERVER_HTTP, apiFetch } from '../auth/auth-client';
import { Button } from '../../design-system/ui/Button';
import { Dialog } from '../../design-system/ui/Dialog';
import { Input } from '../../design-system/ui/Input';
import { NavigationItem } from '../../design-system/ui/NavigationItem';
import { Avatar } from '../../design-system/ui/Avatar';
import type { Participant } from '../messages/types';
import styles from './ConversationSections.module.css';

export const soloClient = new BubaiClient({ baseUrl: AUTH_SERVER_HTTP, fetchImpl: apiFetch });
type DirectoryState = { scope: string; data?: SoloDirectory; error?: string };
export function useSoloDirectory(scope: string, organizationId: string | undefined | null) {
  const [revision, setRevision] = useState(0);
  const [state, setState] = useState<DirectoryState>();
  useEffect(() => {
    if (!organizationId) return;
    let current = true;
    soloClient.getSolo().then(data => {
      if (!Array.isArray(data?.agents) || !Array.isArray(data?.workspaces)) throw new Error('Invalid Solo directory');
      if (current) setState({ scope, data });
    }).catch(() => {
      if (current) setState({ scope, error: 'Could not load Solo workspaces and assistants.' });
    });
    return () => { current = false; };
  }, [scope, organizationId, revision]);
  return {
    data: state?.scope === scope ? state.data : undefined,
    error: !organizationId ? 'Select a workspace to use Solo.' : state?.scope === scope ? state.error : undefined,
    retry: () => setRevision(n => n + 1),
    addWorkspace(workspace: SoloWorkspace) {
      setState(previous => {
        if (previous?.scope !== scope || !previous.data) return previous;
        const workspaces = previous.data.workspaces.filter(item => item.id !== workspace.id);
        return { scope, data: { ...previous.data, workspaces: [...workspaces, workspace] } };
      });
      setRevision(n => n + 1);
    },
  };
}

export function NewConversation({ mode, organizationId, participants, currentUserId, onClose, onWorkspace, openDm }: {
  mode: 'workspace' | 'dm';
  organizationId: string | null | undefined;
  participants: Participant[];
  currentUserId: string;
  onClose: () => void;
  onWorkspace: (workspace: SoloWorkspace) => void;
  openDm: (person: Participant) => Promise<boolean>;
}) {
  const [id] = useState(() => crypto.randomUUID());
  const [text, setText] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const mounted = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  async function save(person?: Participant) {
    if (pending || (!person && (!organizationId || !text.trim()))) return;
    setPending(true);
    setError('');
    try {
      if (person) {
        if (!await openDm(person)) throw new Error('Could not open the direct message.');
      } else if (organizationId) {
        const { workspace } = await soloClient.createSoloWorkspace({ id, organizationId, name: text.trim() });
        if (mounted.current) onWorkspace(workspace);
      }
      if (mounted.current) onClose();
    } catch (cause) {
      if (mounted.current) setError(cause instanceof Error ? cause.message : 'Could not save. Try again.');
    } finally {
      if (mounted.current) setPending(false);
    }
  }
  const filtered = participants.filter(p => !p.archived && p.id !== currentUserId &&
    p.name.toLowerCase().includes(text.trim().toLowerCase()));
  return <Dialog open size="compact" title={mode === 'dm' ? 'New DM' : 'New workspace'}
    onOpenChange={open => { if (!open) onClose(); }} preventClose={pending}
    actions={mode === 'workspace' && <>
      <Button variant="quiet" disabled={pending} onClick={onClose}>Cancel</Button>
      <Button type="submit" form="new-workspace" variant="primary" disabled={!text.trim() || !organizationId} loading={pending}>
        Create workspace
      </Button>
    </>}>
    {mode === 'dm' ? <>
      <Input autoFocus placeholder="Search people and agents" aria-label="Search people and agents" value={text}
        onChange={event => setText(event.target.value)} />
      <div className={styles.people}>
        {filtered.map(p => <NavigationItem key={p.role + p.id} label={p.name} disabled={pending} onClick={() => void save(p)}
          icon={<Avatar src={p.avatarUrl} alt="" fallback={p.name} size="tiny" />} />)}
        {!filtered.length && <p>No people or agents found.</p>}
      </div>
    </> : <form id="new-workspace" className={styles.fields} onSubmit={event => { event.preventDefault(); void save(); }}>
      <label>Workspace name<Input autoFocus maxLength={120} value={text} disabled={pending} onChange={e => setText(e.target.value)} /></label>
      {!organizationId && <p role="alert">Select a workspace to use Solo.</p>}
    </form>}
    {error && <p role="alert">{error}</p>}
  </Dialog>;
}
