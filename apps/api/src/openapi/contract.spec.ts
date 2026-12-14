import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('Failed to pick free port')));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

async function waitForHealthz(baseUrl: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/healthz`);
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for ${baseUrl}/healthz`);
}

describe('BubAI API HTTP Contract (Blind Spots + OpenAPI)', () => {
  let proc: ChildProcess | null = null;
  let baseUrl = '';
  let tmpDir = '';

  beforeAll(async () => {
    const port = await getFreePort();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bubai-api-contract-'));
    baseUrl = `http://127.0.0.1:${port}`;
    const entry = path.resolve(import.meta.dirname, '../../dist/main.js');
    proc = spawn(process.execPath, [entry], {
      env: {
        ...process.env,
        PORT: String(port),
        BUBAI_BIND_HOST: '127.0.0.1',
        BUBAI_AUTH_REQUIRED: 'false',
        BOTMUX_DISABLED: 'true',
        BUBAI_OPENAPI_ENABLED: 'true',
        DATA_DIR: path.join(tmpDir, 'db'),
        UPLOAD_DIR: path.join(tmpDir, 'uploads'),
        DATABASE_URL: '',
      },
      stdio: 'pipe',
    });
    await waitForHealthz(baseUrl);
  }, 30_000);

  afterAll(async () => {
    if (proc && !proc.killed) {
      proc.kill('SIGTERM');
      await new Promise((resolve) => {
        proc!.once('exit', () => resolve(undefined));
        setTimeout(() => resolve(undefined), 3_000);
      });
    }
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('serves healthz, instance metadata, and enriched OpenAPI schema', async () => {
    const health = await request(baseUrl).get('/healthz').expect(200);
    expect(health.body).toEqual({ ok: true, db: 'pglite', storage: 'local' });

    const inst = await request(baseUrl).get('/api/instance?authOnly=1').expect(200);
    expect(inst.body.authRequired).toBe(false);

    const openapi = await request(baseUrl).get('/api/openapi.json').expect(200);
    const pathCount = Object.keys(openapi.body.paths ?? {}).length;
    expect(pathCount).toBeGreaterThanOrEqual(60);
    expect(openapi.body.components?.schemas?.CreateChannelDto?.properties?.name?.type).toBe('string');
  });

  it('supports sidebar-groups CRUD', async () => {
    const created = await request(baseUrl)
      .post('/api/sidebar-groups')
      .send({ name: 'Favorites', userId: 'u-owner' })
      .expect(201);
    const groupId = created.body.group?.id;
    expect(groupId).toBeTruthy();

    await request(baseUrl)
      .patch(`/api/sidebar-groups/${groupId}`)
      .send({ name: 'Core Channels', userId: 'u-owner' })
      .expect(200);

    await request(baseUrl)
      .delete(`/api/sidebar-groups/${groupId}?userId=u-owner`)
      .expect(200);
  });

  it('supports reminders CRUD', async () => {
    const chRes = await request(baseUrl)
      .post('/api/channels')
      .send({ name: 'reminder-room', userId: 'u-owner' })
      .expect(201);
    const channelId = chRes.body.channel.id as string;

    const msgRes = await request(baseUrl)
      .post('/api/bot/messages')
      .send({ botId: 'bot-contract', channelId, content: 'Remind me about this' })
      .expect(201);
    const messageId = msgRes.body.message.id as string;

    const dueAt = Date.now() + 60_000;
    await request(baseUrl)
      .put(`/api/reminders/${messageId}?userId=u-owner`)
      .send({ channelId, dueAt })
      .expect(200);

    const listed = await request(baseUrl).get('/api/reminders?userId=u-owner').expect(200);
    expect(listed.body.reminders.some((r: { messageId: string }) => r.messageId === messageId)).toBe(true);

    await request(baseUrl).delete(`/api/reminders/${messageId}?userId=u-owner`).expect(200);
  });

  it('supports channel canvas, pins, push token registration, uploads (200/206/416), and terminal proxy guards', async () => {
    const chRes = await request(baseUrl)
      .post('/api/channels')
      .send({ name: 'contract-room', userId: 'u-owner' })
      .expect(201);
    const channelId = chRes.body.channel.id as string;

    const putCanvas = await request(baseUrl)
      .put(`/api/channels/${channelId}/canvas`)
      .send({ revision: 0, content: '# Notes\nHello', userId: 'u-owner' })
      .expect(200);
    expect(putCanvas.body.content).toBe('# Notes\nHello');
    expect(putCanvas.body.revision).toBe(1);

    const getCanvas = await request(baseUrl)
      .get(`/api/channels/${channelId}/canvas?userId=u-owner`)
      .expect(200);
    expect(getCanvas.body.content).toBe('# Notes\nHello');

    await request(baseUrl)
      .post('/api/push/register')
      .send({ token: 'ExponentPushToken[test-123]', platform: 'ios' })
      .expect(401);

    const upload = await request(baseUrl)
      .post('/api/uploads?userId=u-owner')
      .attach('file', Buffer.from('0123456789abcdef'), { filename: 'hello.txt', contentType: 'text/plain' })
      .expect(201);
    const url = upload.body.attachment.url as string;

    const full = await request(baseUrl).get(url).expect(200);
    expect(full.text).toBe('0123456789abcdef');

    const partial = await request(baseUrl).get(url).set('Range', 'bytes=2-5').expect(206);
    expect(partial.text).toBe('2345');

    await request(baseUrl).get(url).set('Range', 'bytes=500-600').expect(416);

    await request(baseUrl).get('/api/terminal-proxy/nonexistent/index.html').expect(400);
  });
});
