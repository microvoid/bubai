import { and, channelMembers, channelReads, channels, eq, isNull, sql, type ChatDb } from '@buzz-botmux/db';

type Person = { id: string; role: 'human' | 'agent'; name: string };
export type DmChoice = 'ask' | 'include' | 'start-new';

export async function openDirectConversation(
  db: ChatDb, organizationId: string | null, actor: string, directory: Person[], additions: string[],
  sourceId?: string, history: DmChoice = 'ask',
) {
  const keyOf = (person: Person) => (person.role === 'human' ? 'u:' : 'a:') + person.id;
  const people = new Map(directory.map(person => [keyOf(person), person]));
  if (!additions.length || additions.some(key => key.includes('|') || !people.has(key))) {
    return { error: 'Select a member of this community', status: 400 } as const;
  }
  return db.transaction(async tx => {
    // The same roster can be reached by opening a DM or expanding any of several existing DMs.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('bubai-direct-conversations'), hashtext(${organizationId ?? ''}))`);
    const inCommunity = organizationId ? eq(channels.organizationId, organizationId) : isNull(channels.organizationId);
    const [source] = sourceId ? await tx.select().from(channels)
      .where(and(inCommunity, eq(channels.id, sourceId), eq(channels.kind, 'dm'), isNull(channels.soloAgentId))).for('update') : [];
    const actorKey = 'u:' + actor;
    const previous = source?.dmKey?.split('|') ?? [actorKey];
    if (sourceId && (!source || !previous.includes(actorKey))) return { error: 'DM not found', status: 404 } as const;
    const added = additions.filter(key => !previous.includes(key));
    if (source && !added.length) return { channel: source, event: null } as const;
    const morePeople = added.some(key => key.startsWith('u:'));
    const humans = new Set(previous.filter(key => key.startsWith('u:'))).size;
    if (source && morePeople && humans >= 2 && history === 'ask') return { historyChoiceRequired: true } as const;
    const keys = [...new Set([...previous, ...additions])].sort();
    const dmKey = keys.length === 1 ? [keys[0], keys[0]].join('|') : keys.join('|');
    const [existing] = await tx.select().from(channels).where(and(inCommunity, eq(channels.dmKey, dmKey)));
    const grow = source && (!morePeople || (humans >= 2 && history === 'include'));
    const label = keys.filter(key => key !== actorKey).map(key => people.get(key)?.name ?? key.slice(2)).join('、') || '自己';
    const topic = keys.length > 2 ? keys.map(key => people.get(key)?.name ?? key.slice(2)).join('、') : '与 ' + label + ' 的私聊';
    const channel = existing ?? (grow
      ? (await tx.update(channels).set({ dmKey, topic }).where(eq(channels.id, source.id)).returning())[0]!
      : (await tx.insert(channels).values({
        name: 'dm-' + crypto.randomUUID(), kind: 'dm', visibility: 'private', dmKey, topic, organizationId, createdByUserId: actor,
      }).returning())[0]!);
    await tx.insert(channelMembers).values(keys.map(key => key.startsWith('u:')
      ? { channelId: channel.id, userId: key.slice(2), autoReply: false }
      : { channelId: channel.id, agentId: key.slice(2), autoReply: true })).onConflictDoNothing();
    await tx.insert(channelReads).values({ channelId: channel.id, userId: actor, hidden: false })
      .onConflictDoUpdate({ target: [channelReads.channelId, channelReads.userId], set: { hidden: false } });
    return { channel, event: existing ? null : grow ? 'channel.updated' : 'channel.created' } as const;
  });
}
