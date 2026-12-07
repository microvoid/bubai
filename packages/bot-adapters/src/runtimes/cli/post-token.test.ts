import { expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  findStdinAliasPath,
  loadOrCreatePostSecret,
  postSecretPath,
  signPostToken,
  verifyPostToken,
} from './post-token.js';

test('loadOrCreatePostSecret persists a 32-byte secret across reloads', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-post-secret-'));
  try {
    const first = loadOrCreatePostSecret(dir);
    expect(first.length).toBe(32);
    const stat = fs.statSync(postSecretPath(dir));
    expect(stat.mode & 0o077).toBe(0);
    const second = loadOrCreatePostSecret(dir);
    expect(second.equals(first)).toBe(true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('signPostToken and verifyPostToken roundtrip and reject tampering or expiry', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-post-token-'));
  try {
    const secret = loadOrCreatePostSecret(dir);
    const now = 1_700_000_000_000;
    const token = signPostToken(
      secret,
      { botId: 'bot-1', channelId: 'ch-1', threadId: 'thr-1', turnId: 'turn-1' },
      60_000,
      now,
    );
    expect(verifyPostToken(secret, token, now + 1000)).toEqual({
      v: 1,
      botId: 'bot-1',
      channelId: 'ch-1',
      threadId: 'thr-1',
      turnId: 'turn-1',
      exp: now + 60_000,
    });

    // Tampered payload
    const [body, sig] = token.split('.');
    const forgedBody = Buffer.from(
      JSON.stringify({ v: 1, botId: 'bot-1', channelId: 'ch-other', turnId: 'turn-1', exp: now + 60_000 }),
      'utf8',
    ).toString('base64url');
    expect(() => verifyPostToken(secret, `${forgedBody}.${sig}`, now + 1000)).toThrow('signature');
    expect(() => verifyPostToken(secret, `${body}.bad`, now + 1000)).toThrow('signature');

    // Expired token
    expect(() => verifyPostToken(secret, token, now + 60_001)).toThrow('expired');

    // Delegated token carrying uploadBotId roundtrips cleanly
    const delegated = signPostToken(
      secret,
      {
        botId: 'child-bot-2',
        uploadBotId: 'leader-bot-1',
        channelId: 'ch-1',
        threadId: 'turn-1',
        turnId: 'turn-1',
      },
      60_000,
      now,
    );
    expect(verifyPostToken(secret, delegated, now + 500)).toEqual({
      v: 1,
      botId: 'child-bot-2',
      uploadBotId: 'leader-bot-1',
      channelId: 'ch-1',
      threadId: 'turn-1',
      turnId: 'turn-1',
      exp: now + 60_000,
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('findStdinAliasPath rejects stdin aliases', () => {
  expect(findStdinAliasPath(['./a.png', '/tmp/b.pdf'])).toBeNull();
  expect(findStdinAliasPath(['-'])).toBe('-');
  expect(findStdinAliasPath(['/tmp/ok.txt', '/dev/stdin'])).toBe('/dev/stdin');
  expect(findStdinAliasPath(['/dev/fd/0'])).toBe('/dev/fd/0');
  expect(findStdinAliasPath(['/proc/self/fd/0'])).toBe('/proc/self/fd/0');
});
