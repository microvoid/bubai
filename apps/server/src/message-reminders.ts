import { and, asc, channelReads, channels, eq, isNull, messageReminders, messages, sql, type ChatDb } from '@buzz-botmux/db';
import { Hono } from 'hono';
import { channelAccessCondition } from './channel-access';

type ReminderEnv = { Variables: { authUserId: string | null; authOrgId: string | null } };
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export function reminderRoutes(db: ChatDb, hasWorkspaceAccess: (user: string, org: string | null) => Promise<boolean>) {
  const routes = new Hono<ReminderEnv>();
  routes.use('*', async (c, next) => {
    c.header('Cache-Control', 'private, no-store');
    const userId = c.get('authUserId') ?? c.req.query('userId') ?? 'u-owner';
    if (!await hasWorkspaceAccess(userId, c.get('authOrgId'))) return c.json({ error: 'Forbidden' }, 403);
    return next();
  });

  function visibleTarget(userId: string, organizationId: string | null) {
    return and(channelAccessCondition(userId), organizationId ? eq(channels.organizationId, organizationId) : undefined,
      isNull(messages.deletedAt), sql`NOT COALESCE(${channelReads.hidden}, false)`);
  }

  routes.get('/', async c => {
    const userId = c.get('authUserId') ?? c.req.query('userId') ?? 'u-owner';
    const rows = await db.select({
      messageId: messages.id, channelId: messages.channelId, threadId: messages.threadId,
      content: messages.content, dueAt: messageReminders.dueAt,
    }).from(messageReminders)
      .innerJoin(messages, eq(messages.id, messageReminders.messageId))
      .innerJoin(channels, eq(channels.id, messages.channelId))
      .leftJoin(channelReads, and(eq(channelReads.channelId, channels.id), eq(channelReads.userId, userId)))
      .where(and(eq(messageReminders.userId, userId), visibleTarget(userId, c.get('authOrgId'))))
      .orderBy(asc(messageReminders.dueAt), asc(messages.id));
    return c.json({ reminders: rows.map(({ content, dueAt, ...target }) => ({
      ...target, preview: Array.from(content.trim()).slice(0, 100).join(''), dueAt: dueAt.getTime(),
    })) });
  });

  routes.put('/:messageId', async c => {
    const messageId = c.req.param('messageId');
    const body = await c.req.json().catch(() => null);
    const userId = c.get('authUserId') ?? c.req.query('userId') ?? 'u-owner';
    if (!uuid.test(messageId) || typeof body?.channelId !== 'string' || !uuid.test(body.channelId) ||
        !Number.isSafeInteger(body.dueAt) || body.dueAt <= Date.now() || !Number.isFinite(new Date(body.dueAt).getTime())) {
      return c.json({ error: 'Choose a message and a future time' }, 400);
    }
    const [target] = await db.select({ id: messages.id }).from(messages)
      .innerJoin(channels, eq(channels.id, messages.channelId))
      .leftJoin(channelReads, and(eq(channelReads.channelId, channels.id), eq(channelReads.userId, userId)))
      .where(and(eq(messages.id, messageId), eq(channels.id, body.channelId), visibleTarget(userId, c.get('authOrgId'))));
    if (!target) return c.json({ error: 'Message unavailable' }, 404);
    const dueAt = new Date(body.dueAt);
    await db.insert(messageReminders).values({ userId, messageId, dueAt })
      .onConflictDoUpdate({ target: [messageReminders.userId, messageReminders.messageId], set: { dueAt } });
    return c.json({ ok: true });
  });

  routes.delete('/:messageId', async c => {
    const messageId = c.req.param('messageId');
    if (!uuid.test(messageId)) return c.json({ error: 'Invalid message ID' }, 400);
    const userId = c.get('authUserId') ?? c.req.query('userId') ?? 'u-owner';
    const organizationId = c.get('authOrgId');
    await db.delete(messageReminders).where(and(eq(messageReminders.userId, userId), eq(messageReminders.messageId, messageId),
      organizationId ? sql`EXISTS (SELECT 1 FROM ${messages} JOIN ${channels} ON ${channels.id} = ${messages.channelId}
        WHERE ${messages.id} = ${messageReminders.messageId} AND ${channels.organizationId} = ${organizationId})` : undefined));
    return c.json({ ok: true });
  });
  return routes;
}
