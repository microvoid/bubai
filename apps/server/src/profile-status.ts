import { and, eq, gt, profileStatuses, type ChatDb } from '@buzz-botmux/db';
import { Hono } from 'hono';

type StatusEnv = { Variables: { authUserId: string | null; authOrgId: string | null; statusOwner: string } };

export function profileStatusRoutes(db: ChatDb, changed: (userId: string) => Promise<void>) {
  const routes = new Hono<StatusEnv>();
  routes.use('*', async (c, next) => {
    c.header('Cache-Control', 'private, no-store');
    const userId = c.get('authUserId');
    if (!userId) return c.json({ error: 'Sign in to edit your profile status' }, 401);
    c.set('statusOwner', userId);
    return next();
  });
  routes.get('/', async c => {
    const [row] = await db.select().from(profileStatuses)
      .where(and(eq(profileStatuses.userId, c.get('statusOwner')), gt(profileStatuses.expiresAt, new Date())));
    return c.json({ status: row ? { text: row.text, emoji: row.emoji, expiresAt: row.expiresAt.getTime() } : null });
  });
  routes.put('/', async c => {
    const body = await c.req.json().catch(() => null);
    if (typeof body?.text !== 'string' || typeof body.emoji !== 'string') return c.json({ error: 'Enter a status or emoji' }, 400);
    const text = body.text.trim(), emoji = body.emoji.trim();
    if ((!text && !emoji) || Array.from(text).length > 280 || Array.from(emoji).length > 64) return c.json({ error: 'Invalid profile status' }, 400);
    if (!Number.isSafeInteger(body.expiresAt) || body.expiresAt <= Date.now() || !Number.isFinite(new Date(body.expiresAt).getTime())) {
      return c.json({ error: 'Choose a future expiration time' }, 400);
    }
    const userId = c.get('statusOwner');
    const expiresAt = new Date(body.expiresAt);
    await db.insert(profileStatuses).values({ userId, text, emoji, expiresAt })
      .onConflictDoUpdate({ target: profileStatuses.userId, set: { text, emoji, expiresAt } });
    await changed(userId);
    return c.json({ status: { text, emoji, expiresAt: expiresAt.getTime() } });
  });
  routes.delete('/', async c => {
    const userId = c.get('statusOwner');
    await db.delete(profileStatuses).where(eq(profileStatuses.userId, userId));
    await changed(userId);
    return c.json({ status: null });
  });
  return routes;
}
