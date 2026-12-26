import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_POST_TOKEN_TTL_MS = 2 * 60 * 60 * 1000;

export const STDIN_ALIAS_PATHS = new Set(['-', '/dev/stdin', '/dev/fd/0', '/proc/self/fd/0']);

export function findStdinAliasPath(paths: readonly string[]): string | null {
  for (const item of paths) {
    if (STDIN_ALIAS_PATHS.has(item.trim())) return item;
  }
  return null;
}

export interface PostTokenPayload {
  v: 1;
  botId: string;
  uploadBotId?: string;
  channelId: string;
  threadId?: string;
  turnId: string;
  bindingKey?: string;
  activeWorkdir?: string;
  exp: number;
}

export function postSecretPath(stateDir?: string): string {
  const dir = stateDir || process.env.BUBAI_CONFIG_DIR || path.join(os.homedir(), '.bubai');
  return path.join(dir, 'ipc-secret');
}

export function loadOrCreatePostSecret(stateDir?: string): Buffer {
  const file = postSecretPath(stateDir);
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (fs.existsSync(file)) {
    const existing = fs.readFileSync(file, 'utf8').trim();
    if (/^[a-f0-9]{64}$/i.test(existing)) return Buffer.from(existing, 'hex');
  }
  const generated = randomBytes(32);
  try {
    fs.writeFileSync(file, generated.toString('hex') + '\n', { flag: 'wx', mode: 0o600 });
    return generated;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      const raced = fs.readFileSync(file, 'utf8').trim();
      if (/^[a-f0-9]{64}$/i.test(raced)) return Buffer.from(raced, 'hex');
    }
    throw err;
  }
}

function signBody(secret: Buffer, encodedBody: string): Buffer {
  return createHmac('sha256', secret).update(encodedBody).digest();
}

export function signPostToken(
  secret: Buffer,
  claims: Omit<PostTokenPayload, 'v' | 'exp'>,
  ttlMs = DEFAULT_POST_TOKEN_TTL_MS,
  now = Date.now(),
): string {
  const payload: PostTokenPayload = {
    v: 1,
    botId: claims.botId,
    ...(claims.uploadBotId ? { uploadBotId: claims.uploadBotId } : {}),
    channelId: claims.channelId,
    ...(claims.threadId ? { threadId: claims.threadId } : {}),
    turnId: claims.turnId,
    ...(claims.bindingKey ? { bindingKey: claims.bindingKey } : {}),
    ...(claims.activeWorkdir ? { activeWorkdir: claims.activeWorkdir } : {}),
    exp: now + ttlMs,
  };
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = signBody(secret, encoded).toString('base64url');
  return `${encoded}.${sig}`;
}

export function verifyPostToken(secret: Buffer, token: string, now = Date.now()): PostTokenPayload {
  const dot = token.indexOf('.');
  if (dot <= 0 || dot !== token.lastIndexOf('.')) {
    throw new Error('Invalid BUBAI_POST_TOKEN format');
  }
  const encoded = token.slice(0, dot);
  const sigText = token.slice(dot + 1);
  let providedSig: Buffer;
  try {
    providedSig = Buffer.from(sigText, 'base64url');
  } catch {
    throw new Error('Invalid BUBAI_POST_TOKEN signature');
  }
  const expectedSig = signBody(secret, encoded);
  if (providedSig.length !== expectedSig.length || !timingSafeEqual(providedSig, expectedSig)) {
    throw new Error('Invalid BUBAI_POST_TOKEN signature');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
  } catch {
    throw new Error('Invalid BUBAI_POST_TOKEN payload');
  }
  if (!parsed || typeof parsed !== 'object') throw new Error('Invalid BUBAI_POST_TOKEN payload');
  const claims = parsed as Partial<PostTokenPayload>;
  if (
    claims.v !== 1 ||
    typeof claims.botId !== 'string' || !claims.botId ||
    (claims.uploadBotId !== undefined && typeof claims.uploadBotId !== 'string') ||
    typeof claims.channelId !== 'string' || !claims.channelId ||
    typeof claims.turnId !== 'string' || !claims.turnId ||
    (claims.threadId !== undefined && typeof claims.threadId !== 'string') ||
    (claims.bindingKey !== undefined && typeof claims.bindingKey !== 'string') ||
    (claims.activeWorkdir !== undefined && typeof claims.activeWorkdir !== 'string') ||
    typeof claims.exp !== 'number' || !Number.isFinite(claims.exp)
  ) {
    throw new Error('Invalid BUBAI_POST_TOKEN claims');
  }
  if (claims.exp <= now) {
    throw new Error('BUBAI_POST_TOKEN has expired');
  }
  return claims as PostTokenPayload;
}
