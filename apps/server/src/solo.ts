import { createHash } from 'node:crypto';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { authSchema } from '@bubai/auth';
import { agentProfiles, and, asc, channelMembers, channels, eq, inArray, isNotNull, messages, soloWorkspaces, uploads, type ChatDb, type MessageAttachment } from '@buzz-botmux/db';

type Scope = { organizationId: string; userId: string };
type ChannelRow = typeof channels.$inferSelect;
type MessageRow = typeof messages.$inferSelect;
type SoloEnv = { Variables: { authUserId: string | null; authOrgId: string | null; soloScope: Scope } };

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
function isId(value: unknown): value is string {
  return typeof value === 'string' && uuid.test(value);
}

function ownedAgents(db: Pick<ChatDb, 'select'>, { userId, organizationId }: Scope, agentId?: string) {
  return db.select({
    id: agentProfiles.agentId,
    displayName: agentProfiles.displayName,
    defaultName: agentProfiles.defaultName,
  }).from(agentProfiles)
    .innerJoin(authSchema.user, and(eq(authSchema.user.id, agentProfiles.agentId), eq(authSchema.user.kind, 'BOT'),
      eq(authSchema.user.botCreatedByUserId, userId)))
    .innerJoin(authSchema.member, and(eq(authSchema.member.userId, agentProfiles.agentId), eq(authSchema.member.organizationId, organizationId)))
    .where(and(eq(agentProfiles.ownerUserId, userId), eq(agentProfiles.organizationId, organizationId),
      eq(agentProfiles.archived, false), agentId ? eq(agentProfiles.agentId, agentId) : undefined))
    .orderBy(asc(agentProfiles.createdAt), asc(agentProfiles.agentId));
}

function startingTitle(content: string) {
  const withoutBuzzLink = content.replace(/^(?:buzz:\/\/\S*\s*)+/i, '');
  // A linked activity draft starts with the app's own message permalink on its own line.
  const permalink = withoutBuzzLink.match(/^https?:\/\/[^\s#]+#channel=[^&\s]+&message=[^&\s]+\r?\n+([\s\S]+)$/i);
  const body = permalink?.[1]?.trim() || withoutBuzzLink;
  const prompt = body.replace(/^(?:>[^\n]*(?:\n|$))+/, '').trim();
  const text = (prompt || body.replace(/^>\s?/gm, '')).replace(/\s+/g, ' ');
  return Array.from(text).slice(0, 80).join('').replace(/^[#\s]+/, '').trim() || 'Chat';
}

export function soloRoutes(
  db: ChatDb,
  channelDto: (row: ChannelRow) => object,
  publish: (channel: ChannelRow, message: MessageRow) => Promise<void>,
) {
  const routes = new Hono<SoloEnv>();
  routes.use('*', async (c, next) => {
    c.header('Cache-Control', 'private, no-store');
    const userId = c.get('authUserId');
    const organizationId = c.get('authOrgId');
    if (!userId) return c.json({ error: 'Sign in to use Solo' }, 401);
    if (!organizationId) return c.json({ error: 'Select a community to use Solo' }, 409);
    const [member] = await db.select({ id: authSchema.member.id }).from(authSchema.member)
      .where(and(eq(authSchema.member.userId, userId), eq(authSchema.member.organizationId, organizationId))).limit(1);
    if (!member) return c.json({ error: 'Community membership required' }, 403);
    c.set('soloScope', { userId, organizationId });
    return next();
  });

  routes.get('/', async c => {
    const scope = c.get('soloScope');
    const [workspaces, rows] = await Promise.all([
      db.select({ id: soloWorkspaces.id, name: soloWorkspaces.name }).from(soloWorkspaces)
        .where(and(eq(soloWorkspaces.ownerUserId, scope.userId), eq(soloWorkspaces.organizationId, scope.organizationId)))
        .orderBy(asc(soloWorkspaces.createdAt), asc(soloWorkspaces.id)),
      ownedAgents(db, scope),
    ]);
    return c.json({ workspaces, agents: rows.map(a => ({ id: a.id, name: a.displayName || a.defaultName || a.id })) });
  });

  routes.post('/workspaces', async c => {
    const scope = c.get('soloScope');
    const body = await c.req.json().catch(() => null);
    const name = typeof body?.name === 'string' && body.name.trim();
    if (!isId(body?.id) || !name || Array.from(name).length > 120) {
      return c.json({ error: 'A workspace ID and a name of up to 120 characters are required' }, 400);
    }
    if (body.organizationId !== scope.organizationId) return c.json({ error: 'The active community changed' }, 409);
    const [created] = await db.insert(soloWorkspaces)
      .values({ id: body.id, ownerUserId: scope.userId, organizationId: scope.organizationId, name })
      .onConflictDoNothing({ target: soloWorkspaces.id }).returning();
    if (created) return c.json({ workspace: { id: created.id, name } }, 201);

    const [existing] = await db.select().from(soloWorkspaces).where(and(
      eq(soloWorkspaces.id, body.id), eq(soloWorkspaces.ownerUserId, scope.userId), eq(soloWorkspaces.organizationId, scope.organizationId),
    ));
    if (!existing) return c.json({ error: 'Workspace unavailable' }, 404);
    if (existing.name !== name) return c.json({ error: 'This workspace ID already has a different name' }, 409);
    return c.json({ workspace: { id: existing.id, name } });
  });

  routes.post('/chats', async c => {
    const scope = c.get('soloScope');
    const body = await c.req.json().catch(() => null);
    const files: unknown = body?.attachments ?? [];
    if (!Array.isArray(files) || files.length > 16 || files.some(file => !file || !isId(file.id))) {
      return c.json({ error: 'Invalid Solo attachments' }, 400);
    }
    const fileIds: string[] = files.map(file => file.id.toLowerCase());
    if (new Set(fileIds).size !== fileIds.length) return c.json({ error: 'Duplicate Solo attachment' }, 400);
    if (!isId(body?.id) || (body.workspaceId != null && !isId(body.workspaceId)) ||
        typeof body.agentId !== 'string' || !body.agentId.trim() ||
        typeof body.content !== 'string' || (!body.content.trim() && !fileIds.length)) {
      return c.json({ error: 'A chat ID, assistant, and first message are required' }, 400);
    }
    if (body.organizationId !== scope.organizationId) return c.json({ error: 'The active community changed' }, 409);
    const id = body.id.toLowerCase();
    const agentId = body.agentId.trim();
    const workspaceId = body.workspaceId?.toLowerCase() ?? null;
    const content = body.content.trim();
    // Matching the original intent remains possible after editing or deleting the first message.
    const seedDigest = createHash('sha256').update(JSON.stringify([agentId, workspaceId, content, ...fileIds])).digest('hex');

    try {
      const result = await db.transaction(async tx => {
        const [channel] = await tx.insert(channels).values({
          id, name: 'solo/' + id, visibility: 'private', kind: 'channel',
          organizationId: scope.organizationId, createdByUserId: scope.userId,
          soloAgentId: agentId, soloTitle: startingTitle(content), soloSeedDigest: seedDigest,
        }).onConflictDoNothing({ target: channels.id }).returning();

        if (!channel) {
          const [existing] = await tx.select().from(channels).where(and(eq(channels.id, id),
            eq(channels.createdByUserId, scope.userId), eq(channels.organizationId, scope.organizationId)));
          if (!existing?.soloAgentId) throw new HTTPException(404, { message: 'Chat unavailable' });
          if (existing.soloSeedDigest !== seedDigest) throw new HTTPException(409, { message: 'This chat ID is already in use' });
          return { channel: existing };
        }

        const [agent] = await ownedAgents(tx, scope, agentId).for('share');
        if (!agent) throw new HTTPException(404, { message: 'Assistant unavailable' });
        if (workspaceId) {
          const [workspace] = await tx.select({ id: soloWorkspaces.id }).from(soloWorkspaces).where(and(
            eq(soloWorkspaces.id, workspaceId), eq(soloWorkspaces.ownerUserId, scope.userId),
            eq(soloWorkspaces.organizationId, scope.organizationId))).for('share');
          if (!workspace) throw new HTTPException(404, { message: 'Workspace unavailable' });
          await tx.update(channels).set({ soloWorkspaceId: workspaceId }).where(eq(channels.id, id));
        }
        let attachments: MessageAttachment[] = [];
        if (fileIds.length) {
          const staged = await tx.select({ name: uploads.storedName, file: uploads.pendingAttachment }).from(uploads)
            .where(and(eq(uploads.privateChannelId, id), eq(uploads.uploadedByUserId, scope.userId),
              eq(uploads.organizationId, scope.organizationId), isNotNull(uploads.pendingAttachment))).for('update');
          const byId = new Map(staged.map(row => [row.file!.id, row]));
          const selected = fileIds.map(fileId => {
            const row = byId.get(fileId);
            if (!row) throw new HTTPException(404, { message: 'Draft attachment unavailable' });
            return row;
          });
          attachments = selected.map(row => row.file!);
          await tx.update(uploads).set({ pendingAttachment: null }).where(inArray(uploads.storedName, selected.map(row => row.name)));
          if (!content) {
            channel.soloTitle = startingTitle(attachments[0]!.name);
            await tx.update(channels).set({ soloTitle: channel.soloTitle }).where(eq(channels.id, id));
          }
        }
        await tx.insert(channelMembers).values([
          { channelId: id, userId: scope.userId }, { channelId: id, agentId, autoReply: true },
        ]);
        const [message] = await tx.insert(messages).values({ channelId: id, senderUserId: scope.userId, content, attachments: attachments.length ? attachments : null }).returning();
        return { channel: { ...channel, soloWorkspaceId: workspaceId }, message };
      });

      if (result.message) await publish(result.channel, result.message);
      return c.json({ channel: channelDto(result.channel) }, result.message ? 201 : 200);
    } catch (error) {
      if (error instanceof HTTPException) return c.json({ error: error.message }, error.status);
      throw error;
    }
  });
  return routes;
}
