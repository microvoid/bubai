import { useEffect, useRef, useState } from 'react';
import { Dialog } from '../../design-system/ui/Dialog';
import { Input } from '../../design-system/ui/Input';
import { NavigationItem } from '../../design-system/ui/NavigationItem';
import { Avatar } from '../../design-system/ui/Avatar';
import type { Participant } from '../messages/types';
import styles from './ConversationSections.module.css';

export function NewConversation({ participants, currentUserId, onClose, openDm }: {
  participants: Participant[];
  currentUserId: string;
  onClose: () => void;
  openDm: (person: Participant) => Promise<boolean>;
}) {
  const [text, setText] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const mounted = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  async function save(person: Participant) {
    if (pending) return;
    setPending(true);
    setError('');
    try {
      if (!await openDm(person)) throw new Error('Could not open the direct message.');
      if (mounted.current) onClose();
    } catch (cause) {
      if (mounted.current) setError(cause instanceof Error ? cause.message : 'Could not save. Try again.');
    } finally {
      if (mounted.current) setPending(false);
    }
  }
  const filtered = participants.filter(p => !p.archived && p.id !== currentUserId &&
    p.name.toLowerCase().includes(text.trim().toLowerCase()));
  return <Dialog open size="compact" title="New DM"
    onOpenChange={open => { if (!open) onClose(); }} preventClose={pending}>
    <Input autoFocus placeholder="Search people and agents" aria-label="Search people and agents" value={text}
      onChange={event => setText(event.target.value)} />
    <div className={styles.people}>
      {filtered.map(p => <NavigationItem key={p.role + p.id} label={p.name} disabled={pending} onClick={() => void save(p)}
        icon={<Avatar src={p.avatarUrl} alt="" fallback={p.name} size="tiny" shape={p.role === 'agent' ? 'squircle' : 'circle'} />} />)}
      {!filtered.length && <p>No people or agents found.</p>}
    </div>
    {error && <p role="alert">{error}</p>}
  </Dialog>;
}
