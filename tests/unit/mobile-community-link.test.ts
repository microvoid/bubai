import { expect, test } from 'bun:test';
import { readCommunityLink } from '../../apps/mobile/src/services/communityLink';

test('community links preserve the server prefix and defer invite routing until sign-in', () => {
  expect(
    readCommunityLink('https://chat.example.org/bubai/invite/inv-42?from=qr'),
  ).toEqual({ server: 'https://chat.example.org/bubai', invitation: 'inv-42' });
  expect(readCommunityLink('localhost:4000/')).toEqual({
    server: 'http://localhost:4000',
    invitation: null,
  });
  expect(
    readCommunityLink('bubai://invite/inv-42', 'https://chat.example.org'),
  ).toEqual({ server: 'https://chat.example.org', invitation: 'inv-42' });
});

test('scanned links reject unsupported schemes, embedded credentials and unscoped invite IDs', () => {
  expect(() => readCommunityLink('ftp://files.example.org')).toThrow();
  expect(() => readCommunityLink('user:pass@chat.example.org')).toThrow();
  expect(() =>
    readCommunityLink('https://user:pass@chat.example.org'),
  ).toThrow();
  expect(() => readCommunityLink('bubai://invite/inv-42')).toThrow();
});
