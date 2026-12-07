import { useState } from 'react';
import { AlertDialog } from '../../design-system/ui/AlertDialog';
import { Button } from '../../design-system/ui/Button';
import { Checkbox } from '../../design-system/ui/Checkbox';
import { Input } from '../../design-system/ui/Input';
import type { Participant } from '../messages/types';

type Choice = 'ask' | 'include' | 'start-new';

export function DmMembersDialog({ participants, dmKey, submit, close }: {
  participants: Participant[];
  dmKey: string;
  submit: (selected: string[], choice: Choice) => Promise<boolean>;
  close: () => void;
}) {
  const [selected, setSelected] = useState<string[]>([]);
  const [query, setQuery] = useState('');
  const [choosing, setChoosing] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const existing = new Set(dmKey.split('|'));
  async function add(choice: Choice) {
    setError('');
    setPending(true);
    try {
      if (await submit(selected, choice)) setChoosing(true);
      else close();
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
    } finally {
      setPending(false);
    }
  }
  const matches = participants.flatMap(person => {
    const key = (person.role === 'agent' ? 'a:' : 'u:') + person.id;
    if (person.archived || existing.has(key) || !person.name.toLowerCase().includes(query.trim().toLowerCase())) return [];
    return [<div key={key} style={{ padding: '4px 6px' }}>
      <Checkbox
        checked={selected.includes(key)}
        disabled={pending}
        onCheckedChange={(checked) =>
          setSelected(prev => checked ? [...prev, key] : prev.filter(id => id !== key))
        }
        label={person.name}
      />
    </div>];
  });
  return <AlertDialog title={choosing ? 'Share earlier messages?' : 'Add people and agents'}
    description={choosing ? 'Include the existing conversation history or open a new group DM.' : 'Choose who to add to this direct conversation.'}
    onClose={close} pending={pending} actions={<>
      <Button variant="quiet" onClick={close} disabled={pending}>Cancel</Button>
      {choosing && <Button disabled={pending} onClick={() => void add('start-new')}>Start new DM</Button>}
      <Button variant="primary" disabled={!selected.length || pending} onClick={() => void add(choosing ? 'include' : 'ask')}>
        {choosing ? 'Include history' : 'Add members'}
      </Button>
    </>}>
    {!choosing && <><Input aria-label="Search members" placeholder="Search members" value={query} onChange={event => setQuery(event.target.value)} />
      <div style={{ maxHeight: 280, overflowY: 'auto' }}>{matches.length ? matches : 'No members found'}</div></>}
    {error && <p role="alert">{error}</p>}
  </AlertDialog>;
}
