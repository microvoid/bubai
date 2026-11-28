import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { and, channelReads, channels, eq, isNull, messages, openChatDatabase, sql } from '@buzz-botmux/db';
import { acknowledgeVisibleRoots, unreadRootCondition } from './visible-reads';

test('visible receipts are scoped, versioned, and independent of the explicit mark-all watermark', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bubai-visible-reads-'));
  const { db, close } = await openChatDatabase({ dataDir: dir, databaseUrl: '' });
  try {
    const [a, b] = await db.insert(channels).values([{ name: 'a' }, { name: 'b' }]).returning();
    const viewer = 'reader';
    await db.execute(sql`INSERT INTO "user" (id, name, email) VALUES (${viewer}, 'Reader', 'reader@example.test')`);
    const at = new Date('2026-01-01T00:00:00Z');
    const roots = await db.insert(messages).values(Array.from({ length: 100 }, (_, i) => ({
      channelId: a!.id, content: String(i), createdAt: at,
    }))).returning();
    const [elsewhere, reply] = await db.insert(messages).values([
      { channelId: b!.id, content: 'elsewhere', createdAt: at },
      { channelId: a!.id, threadId: roots[0]!.id, content: 'reply', createdAt: at },
    ]).returning();
    const unread = (userId: string) => db.select({ id: messages.id }).from(messages)
      .where(and(eq(messages.channelId, a!.id), isNull(messages.threadId), unreadRootCondition(userId)));
    await db.insert(channelReads).values({ channelId: a!.id, userId: viewer, muted: true, markedUnread: true });
    expect(await unread(viewer)).toHaveLength(100);
    const seen = roots.slice(-3).map(({ id }) => ({ id, activityAt: at.getTime() }));
    const batch = [...seen, seen[0]!, { id: elsewhere!.id, activityAt: +at }, { id: reply!.id, activityAt: +at }];
    const ack = () => acknowledgeVisibleRoots(db, a!.id, viewer, batch);
    const [one, two] = await Promise.all([ack(), ack()]);
    expect(new Set([...one, ...two])).toEqual(new Set(seen.map(r => r.id)));
    expect(await unread(viewer)).toHaveLength(97);
    expect(await unread('another viewer')).toHaveLength(100);
    const done = new Date(at.getTime() + 1000);
    await db.update(messages).set({ card: { title: 'Agent', status: 'completed' }, updatedAt: done })
      .where(eq(messages.id, seen[0]!.id));
    await ack();
    expect(await unread(viewer)).toHaveLength(98);
    await acknowledgeVisibleRoots(db, a!.id, viewer, [{ id: seen[0]!.id, activityAt: +done }]);
    expect(await unread(viewer)).toHaveLength(97);
    await db.update(channelReads).set({ lastReadAt: done }).where(eq(channelReads.userId, viewer));
    expect(await unread(viewer)).toHaveLength(0);
    await db.insert(messages).values({ channelId: a!.id, content: 'arrived later', createdAt: new Date(+done + 1) });
    await ack();
    expect(await unread(viewer)).toHaveLength(1);
  } finally {
    await close();
    rmSync(dir, { recursive: true, force: true });
  }
});
