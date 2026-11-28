import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { CdpSession, findChromeBinary } from './browser-cdp';
import type { ChatMessage } from '../../apps/web/src/features/messages/types';

export async function until<T>(label: string, predicate: () => T | Promise<T>, timeout = 10000) {
  const deadline = Date.now() + timeout;
  do {
    const result = await predicate();
    if (result) return result;
    await Bun.sleep(40);
  } while (Date.now() < deadline);
  throw new Error('Timed out waiting for ' + label);
}

const epoch = Date.now() - 86400000;
export function message(channel: string, seq: number, content = 'Message ' + seq): ChatMessage {
  return {
    id: channel + '-' + seq, channelId: channel, senderRole: 'agent', senderId: 'agent',
    content, createdAt: epoch + seq * 1000,
  };
}

const viewer = { id: 'u-owner', name: 'Reader', email: 'reader@example.test' };
const org = { id: 'history-fixture', name: 'History', slug: 'history' };
export function channelApi() {
  const data = new Map<string, ChatMessage[]>();
  const unread = new Map<string, number>();
  const requests: Array<{ channel: string; before: string | null }> = [];
  const reads: Array<{ channel: string; resource: string; ids: string[] }> = [];
  const acknowledged = new Set<string>();
  const sockets = new Set<Bun.ServerWebSocket<undefined>>();
  const responses = new Map<string, Promise<number>>();
  let connections = 0;
  const api = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(req, server) {
      const { pathname, searchParams } = new URL(req.url);
      if (pathname === '/ws' && server.upgrade(req)) return;
      const headers = {
        'Access-Control-Allow-Origin': req.headers.get('origin') ?? '*',
        'Access-Control-Allow-Credentials': 'true',
        'Access-Control-Allow-Headers': req.headers.get('access-control-request-headers') ?? '',
        'Access-Control-Allow-Methods': 'OPTIONS,GET,POST',
      };
      const json = (value: unknown, status = 200) => Response.json(value, { headers, status });
      if (req.method === 'OPTIONS') return new Response(null, { headers });
      if (pathname === '/api/instance') return json({ name: 'Fixture', authRequired: false });
      if (pathname === '/api/auth/get-session') return json({ user: viewer, session: { activeOrganizationId: org.id } });
      if (pathname === '/api/auth/organization/list') return json([org]);
      if (pathname === '/api/activity') return json({ items: [] });
      if (pathname === '/api/bootstrap') {
        return json({
          channels: Array.from(data.keys(), id => ({
            id, name: id, kind: 'channel', topic: '', unreadCount: unread.get(id) || 0, lastReadAt: epoch, createdAt: 1,
          })),
          participants: [{ ...viewer, role: 'human' }, { id: 'agent', name: 'Agent', role: 'agent', status: 'online' }],
          sessions: [], asks: [],
        });
      }
      const [, channel, resource] = pathname.match(/^\/api\/channels\/([^/]+)\/(messages|members|pins|read|read-visible)$/) || [];
      if (resource === 'messages') {
        const before = searchParams.get('before');
        const limit = Number(searchParams.get('limit') || 50);
        requests.push({ channel, before });
        const all = (data.get(channel) || []).filter(row => !before || row.createdAt < Number(before));
        const rows = all.slice(-limit);
        const hasMore = all.length > limit;
        // Snapshot at request time, exactly as a slow HTTP response can lag live events.
        const snapshot = structuredClone({
          messages: rows, hasMore, nextCursor: hasMore ? rows[0].createdAt : null,
          nextCursorId: hasMore ? rows[0].id : undefined,
        });
        const response = responses.get(channel);
        const status = response ? await response : 200;
        return json(status === 200 ? snapshot : { error: 'Temporary fixture failure' }, status);
      }
      if (resource === 'members') return json({ members: [] });
      if (resource === 'pins') return json({ pins: [] });
      if (resource === 'read' || resource === 'read-visible') {
        const body = await req.json();
        const ids = (body.messages ?? []).map((item: { id: string }) => item.id);
        reads.push({ channel, resource, ids });
        for (const id of ids) acknowledged.add(id);
        const rows = data.get(channel) || [];
        const remaining = rows.filter(row => !acknowledged.has(row.id)).length;
        return json({
          ok: true, channelId: channel, acknowledgedIds: ids, lastReadAt: Date.now(),
          unreadCount: unread.get(channel) ? remaining : 0, mentionCount: 0, markedUnread: false,
        });
      }
      return json(null);
    },
    websocket: {
      open(socket) { sockets.add(socket); connections++; },
      close(socket) { sockets.delete(socket); },
      message() {},
    },
  });
  return {
    data, requests, reads, unread, origin: api.url.origin,
    get connected() { return sockets.size > 0; },
    get connections() { return connections; },
    seed(channel: string, count: number) {
      data.set(channel, Array.from({ length: count }, (_, idx) => message(channel, idx + 1)));
    },
    reset() {
      for (const socket of sockets) socket.terminate();
      sockets.clear(); data.clear(); requests.length = reads.length = 0; unread.clear(); acknowledged.clear(); responses.clear();
    },
    delay(channel: string) {
      const pending = Promise.withResolvers<number>();
      responses.set(channel, pending.promise);
      return (status = 200) => pending.resolve(status);
    },
    resume(channel: string) { responses.delete(channel); },
    push(type: string, payload: unknown) {
      for (const socket of sockets) socket.send(JSON.stringify({ type, payload }));
    },
    disconnect() { for (const socket of sockets) socket.close(); },
    close() { api.stop(true); },
  };
}

export async function openBrowser(apiOrigin: string) {
  const executable = findChromeBinary();
  assert.ok(executable, 'Install Chrome or set CHROME_PATH');
  const dir = mkdtempSync(join(tmpdir(), 'bubai-channel-history-'));
  // Vite treats port 0 as its development default. Reserve a random loopback
  // port so this suite can coexist with the normal app and other E2Es.
  const probe = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
  const webPort = probe.port;
  probe.stop(true);
  const web = spawn('node', ['--input-type=module', '-e', `
    import { createServer } from './node_modules/vite/dist/node/index.js';
    const server = await createServer({
      cacheDir: process.argv[1], logLevel: 'error',
      server: { host: '127.0.0.1', port: Number(process.argv[2]), strictPort: true, hmr: false, watch: null },
    });
    await server.listen();
    console.log(server.resolvedUrls.local[0]);
  `, join(dir, 'vite'), String(webPort)], {
    cwd: resolve(import.meta.dir, '../../apps/web'),
    env: { ...process.env, VITE_SERVER_URL: apiOrigin }, stdio: ['ignore', 'pipe', 'inherit'],
  });
  let output = '';
  web.stdout.on('data', chunk => { output += chunk; });
  const profile = join(dir, 'chrome');
  const chrome = spawn(executable, [
    '--headless=new', '--disable-gpu', '--no-sandbox', '--no-first-run', '--remote-debugging-port=0',
    '--disable-dev-shm-usage', '--user-data-dir=' + profile, '--window-size=1440,900', 'about:blank',
  ], { stdio: 'ignore' });
  let page: CdpSession | undefined;
  const close = async () => {
    page?.close();
    const stopped = [chrome, web].map(proc => proc.exitCode !== null || proc.signalCode !== null
      ? Promise.resolve()
      : new Promise<void>(done => { proc.once('close', () => done()); proc.kill(); }));
    await Promise.all(stopped);
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  };
  try {
    const portFile = join(profile, 'DevToolsActivePort');
    const port = await until('Chrome debugging port', () => existsSync(portFile) && Number(readFileSync(portFile, 'utf8').split('\n')[0]));
    const url = await until('Vite URL', () => output.match(/http:\/\/[^\s]+/)?.[0]);
    page = await CdpSession.connect(port as number);
    await page.send('Page.enable');
    return { page, url, close };
  } catch (error) {
    await close();
    throw error;
  }
}
