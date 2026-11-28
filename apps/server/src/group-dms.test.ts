import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { channels, eq, messages, openChatDatabase, sql } from '@buzz-botmux/db';
import { openDirectConversation } from './group-dms';

function createdChannel(result: Awaited<ReturnType<typeof openDirectConversation>>) {
  if (!('channel' in result) || !result.channel) throw new Error('Expected a direct conversation');
  return result.channel;
}

test('DMs use the chosen community, roster and explicit history decision', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bubai-group-dm-'));
  const { db, close } = await openChatDatabase({ dataDir: dir, databaseUrl: '' });
  try {
    const humans = ['amy', 'bo', 'cam', 'dan'];
    const directory = [
      ...humans.map(id => ({ id, name: id, role: 'human' as const })),
      { id: 'robot', name: 'Robot', role: 'agent' as const },
    ];
    for (const id of humans) {
      await db.execute(sql`INSERT INTO "user" (id, name, email) VALUES (${id}, ${id}, ${id + '@example.test'})`);
    }
    const open = (org: string) => openDirectConversation(db, org, 'amy', directory, ['u:bo']);
    const [first, repeat] = await Promise.all([open('garden'), open('garden')]);
    const pair = createdChannel(first).id;
    expect(pair).toBe(createdChannel(repeat).id);
    expect(createdChannel(await open('club')).id).not.toBe(pair);
    await db.insert(messages).values({ channelId: pair, senderUserId: 'amy', content: 'pair history' });
    const add = (person: string, sourceId: string, decision: 'ask' | 'start-new' | 'include') =>
      openDirectConversation(db, 'garden', 'amy', directory, [person], sourceId, decision);
    expect(await add('u:cam', pair, 'ask')).toMatchObject({ historyChoiceRequired: true });
    expect((await db.select().from(channels).where(eq(channels.id, pair)))[0]?.dmKey).toBe('u:amy|u:bo');
    const fresh = createdChannel(await add('u:cam', pair, 'start-new'));
    expect(fresh.id).not.toBe(pair);
    expect(await db.select().from(messages).where(eq(messages.channelId, fresh.id))).toHaveLength(0);
    expect(createdChannel(await add('u:cam', pair, 'include')).id).toBe(fresh.id);
    const shared = createdChannel(await add('u:dan', pair, 'include'));
    expect(shared.id).toBe(pair);
    expect(shared.dmKey).toBe('u:amy|u:bo|u:dan');
    expect((await db.select().from(messages).where(eq(messages.channelId, shared.id)))[0]?.content).toBe('pair history');
    expect(createdChannel(await add('a:robot', shared.id, 'ask')).id).toBe(shared.id);
    expect((await add('u:outsider', pair, 'include')).status).toBe(400);
    expect((await openDirectConversation(db, 'garden', 'cam', directory, ['a:robot'], shared.id)).status).toBe(404);
    const botPair = createdChannel(await openDirectConversation(db, 'garden', 'amy', directory, ['a:robot']));
    expect(createdChannel(await add('u:dan', botPair.id, 'ask')).id).not.toBe(botPair.id);
  } finally {
    await close();
    rmSync(dir, {recursive:true, force:true});
  }
});
