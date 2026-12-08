import { translateServer } from '@bubai/i18n';
import type { Participant } from './types.js';

/** Buzz previews up to three other people, falling back to agents in agent-only conversations. */
export function groupDmLabel(
  dmKey: string | undefined,
  currentUserId: string,
  directory: Pick<Participant, 'id' | 'role' | 'name'>[],
  locale?: string,
) {
  const keys = dmKey?.split('|') ?? [];
  if (keys.length < 3) return undefined;
  const others = keys.filter(key => key !== 'u:' + currentUserId);
  const humans = others.filter(key => key.startsWith('u:'));
  const display = humans.length ? humans : others;
  const names = display.slice(0, 3).map(key => {
    const role = key.startsWith('a:') ? 'agent' : 'human';
    const id = key.slice(2);
    return directory.find(person => person.role === role && person.id === id)?.name || id;
  });
  if (display.length > 3) names.push('+' + (display.length - 3));
  const separator = translateServer(locale, 'agents:schedule.weekdays.separator');
  return names.join(separator);
}
