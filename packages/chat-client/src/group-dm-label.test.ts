import { expect, test } from 'bun:test';
import { groupDmLabel } from './group-dm-label';

test('group names preview the other humans first and count additional people', () => {
  const people = [
    ...['Owner', 'Mira', 'Robin', 'Alice', 'Tom'].map(name => ({ id: name, name, role: 'human' as const })),
    { id: 'agent', name: 'Assistant', role: 'agent' as const },
  ];
  const mixed = 'a:agent|u:Owner|u:Mira|u:Robin|u:Alice|u:Tom';
  expect(groupDmLabel(mixed, 'Owner', people)).toBe('Mira, Robin, Alice, +1');
  expect(groupDmLabel(mixed, 'Owner', people, 'zh-CN')).toBe('Mira、Robin、Alice、+1');
  expect(groupDmLabel('a:agent|a:helper|u:Owner', 'Owner', people)).toBe('Assistant, helper');
  expect(groupDmLabel('a:agent|a:helper|u:Owner', 'Owner', people, 'ja')).toBe('Assistant・helper');
  expect(groupDmLabel('u:Owner|u:Mira', 'Owner', people)).toBeUndefined();
});
