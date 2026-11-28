import { expect, test } from 'bun:test';
import { avatarSource } from '../../apps/mobile/src/services/avatarSource';

test('only the selected server’s upload receives credentials, including deployments under a path', () => {
  const server = 'https://chat.example.org/community';
  const local = { uri: server + '/api/uploads/a.png', headers: { Authorization: 'Bearer fixture' } };
  expect(avatarSource('/api/uploads/a.png', server, 'fixture')).toEqual(local);
  expect(avatarSource(local.uri, server, 'fixture')).toEqual(local);
  for (const raw of ['https://chat.example.org/other/api/uploads/a.png', 'https://example.org/api/uploads/a.png', '//example.org/api/uploads/a.png']) {
    expect(avatarSource(raw, server, 'fixture')?.headers).toBeUndefined();
  }
  expect(avatarSource('file:///private/a.png', server, 'fixture')).toBeUndefined();
  expect(avatarSource('https://user:pass@example.org/a.png', server, 'fixture')).toBeUndefined();
});
