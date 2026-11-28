import { and, channelCanvases, channelMembers, channels, eq, type ChatDb } from '@buzz-botmux/db';

export async function channelCanvas(db: ChatDb, channelId: string, viewer: string,
  change?: { content: string; revision: number }) {
  return db.transaction(async tx => {
    const query = tx.select({ id: channels.id, owner: channels.createdByUserId, archived: channels.archived })
      .from(channels).where(eq(channels.id, channelId));
    const [channel] = await (change ? query.for('update') : query);
    if (!channel) return { status: 404, body: { error: 'Channel not found' } } as const;
    const [membership] = await tx.select({ id: channelMembers.id }).from(channelMembers)
      .where(and(eq(channelMembers.channelId, channelId), eq(channelMembers.userId, viewer)));
    const editable = !channel.archived && (channel.owner === viewer || Boolean(membership));
    const [stored] = await tx.select().from(channelCanvases).where(eq(channelCanvases.channelId, channelId));
    const current = { content: stored?.content ?? '', revision: stored?.revision ?? 0, editable };
    if (!change) return { status: 200, body: current } as const;
    if (!editable) return { status: 403, body: { error: 'Only active channel members can edit the canvas' } } as const;
    if (change.content === current.content) return { status: 200, body: current } as const;
    if (change.revision !== current.revision) {
      return { status: 409, body: { error: '画布已更新。请重新打开，核对最新内容后再保存。' } } as const;
    }
    const next = { content: change.content, revision: current.revision + 1 };
    await tx.insert(channelCanvases).values({ channelId, ...next })
      .onConflictDoUpdate({ target: channelCanvases.channelId, set: next });
    return { status: 200, body: { ...next, editable } } as const;
  });
}
