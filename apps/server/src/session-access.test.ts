import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { botmuxBindings, channelMembers, channels, messages, openChatDatabase, sql, uploads, eq } from '@buzz-botmux/db';
import { sessionChannelAccess } from './session-access';

test('readers must have access to every channel contributing to a terminal session', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bubai-session-access-'));
  const { db, close } = await openChatDatabase({ dataDir: dir, databaseUrl: '' });
  try {
    await db.execute(sql`INSERT INTO "user" (id, name, email) VALUES ('reader', 'Reader', 'reader@example.test')`);
    const [open, closed] = await db.insert(channels).values([
      { name: 'General', organizationId: 'community' },
      { name: 'Team', visibility: 'private', organizationId: 'community' },
    ]).returning();
    await db.insert(botmuxBindings).values({ channelId: open!.id, botId: 'agent', sessionId: 'combined' });
    await db.insert(messages).values({ channelId: closed!.id, content: 'team meeting', botmuxSessionId: 'combined' });
    const fileId = crypto.randomUUID();
    const file = { id: fileId, name: 'meeting.txt', mimeType: 'text/plain', size: 12, url: '/api/uploads/' + fileId + '-meeting.txt' };
    const storedName = fileId + '-meeting.txt';
    await db.insert(uploads).values({ storedName, uploadedByUserId: 'reader' });
    const [sent] = await db.insert(messages).values({
      channelId: closed!.id, senderUserId: 'reader', content: '', attachments: [file],
    }).returning();
    await db.delete(messages).where(eq(messages.id, sent!.id));
    const [stored] = await db.select().from(uploads).where(eq(uploads.storedName, storedName));
    expect(stored!.privateChannelId).toBe(closed!.id);
    const access = () => sessionChannelAccess(db, ['combined', 'unbound'], 'community', 'reader');
    expect((await access()).get('combined')).toBe(false);
    await db.insert(channelMembers).values({ channelId: closed!.id, userId: 'reader' });
    expect((await access()).get('combined')).toBe(true);
    expect((await access()).has('unbound')).toBe(false);
    expect((await sessionChannelAccess(db, ['combined'], 'other', 'reader')).get('combined')).toBe(false);
  } finally {
    await close();
    rmSync(dir, { recursive: true, force: true });
  }
});
