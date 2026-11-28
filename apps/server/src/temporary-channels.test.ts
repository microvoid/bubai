import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { channels, eq, messages, openChatDatabase } from '@buzz-botmux/db';
import { archiveExpiredChannels } from './temporary-channels';

test('new messages extend a temporary channel once and expired channels retain their history', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bubai-temporary-'));
  const { db, close } = await openChatDatabase({ dataDir: dir, databaseUrl: '' });
  try {
    const initial = new Date(Date.now() + 60_000);
    const [room, permanent] = await db.insert(channels).values([
      { name: 'temporary', ttlSeconds: 1800, expiresAt: initial }, { name: 'permanent' },
    ]).returning();
    const readChannel = async () => (await db.select().from(channels).where(eq(channels.id, room!.id)))[0]!;
    const message = { channelId: room!.id, content: 'First message', id: crypto.randomUUID() };
    await db.insert(messages).values(message);
    const extended = (await readChannel()).expiresAt!;
    expect(extended.getTime()).toBeGreaterThan(initial.getTime());
    await db.insert(messages).values(message).onConflictDoNothing();
    expect((await readChannel()).expiresAt).toEqual(extended);
    await db.update(channels).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(channels.id, room!.id));
    await expect(db.insert(messages).values({ channelId: room!.id, content: 'Too late' }).execute()).rejects.toThrow();
    expect((await archiveExpiredChannels(db)).map(ch => ch.id)).toEqual([room!.id]);
    expect(await archiveExpiredChannels(db)).toHaveLength(0);
    expect((await readChannel()).archived).toBe(true);
    expect((await db.select().from(messages).where(eq(messages.channelId, room!.id))).map(m => m.id)).toEqual([message.id]);
    expect((await db.select().from(channels).where(eq(channels.id, permanent!.id)))[0]!.archived).toBe(false);
  } finally {
    await close();
    rmSync(dir, { recursive: true, force: true });
  }
});
