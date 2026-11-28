import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { channels, messages, openChatDatabase, sql } from '@buzz-botmux/db';
import { loadActivityMarks, markedActivityCount, setActivityRead } from './activity-read';

test('activity reads are scoped to each viewer and do not consume later thread replies', async () => {
  const dir=mkdtempSync(join(tmpdir(),'bubai-inbox-marks-'));
  const {db,close}=await openChatDatabase({dataDir:dir,databaseUrl:''});
  try {
    for(const viewer of ['owner','peer']) await db.execute(sql`INSERT INTO "user" (id,name,email) VALUES (${viewer},${viewer},${viewer+'@example.test'})`);
    const [room]=await db.insert(channels).values({name:'Notes',createdByUserId:'owner',visibility:'private'}).returning();
    const [root]=await db.insert(messages).values({channelId:room!.id,content:'Meeting'}).returning();
    const when=root!.createdAt.getTime();
    expect(await setActivityRead(db,room!.id,'peer',root!.id,false,false,when)).toBe(false);
    expect(await setActivityRead(db,room!.id,'owner',root!.id,false,false,when)).toBe(true);
    const get=async()=> (await loadActivityMarks(db,'owner')).get('message:'+root!.id);
    expect(markedActivityCount(await get(),when,1)).toBe(0);
    expect(await setActivityRead(db,room!.id,'owner',root!.id,false,true,when)).toBe(true);
    expect(markedActivityCount(await get(),when,0)).toBe(1);
    expect((await loadActivityMarks(db,'peer')).size).toBe(0);
    const [reply]=await db.insert(messages).values({channelId:room!.id,threadId:root!.id,content:'Reply'}).returning();
    const at=reply!.createdAt.getTime();
    expect(await setActivityRead(db,room!.id,'owner',reply!.id,true,false,at)).toBe(true);
    const group=(await loadActivityMarks(db,'owner')).get('thread:'+root!.id);
    expect(markedActivityCount(group,at,3)).toBe(0);
    expect(markedActivityCount(group,at+1,1)).toBe(1);
  } finally { await close();rmSync(dir,{recursive:true,force:true}); }
});
