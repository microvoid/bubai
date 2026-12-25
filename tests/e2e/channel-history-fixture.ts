import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  applyBrowserLocale,
  CHROME_HEADLESS_ISOLATION_ARGS,
  CHROME_NO_KEYCHAIN_ARGS,
  chromeLangArg,
  CdpSession,
  findChromeBinary,
} from './browser-cdp';
import type { ChatMessage } from '../../apps/web/src/features/messages/types';
import type { ActivityItem } from '../../apps/web/src/features/activity/ActivityPanel';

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

const defaultViewer = { id: 'u-owner', name: 'Reader', email: 'reader@example.test' };
const defaultOrg = { id: 'history-fixture', name: 'History', slug: 'history' };
type SendMode = 'normal' | 'drop-send' | 'drop-receipt' | 'disconnect-after-save' | 'reject';
export const rejectedMessage = 'Fixture refused this send';

export function channelApi(
  authRequired = false,
  route?: (request: Request, headers: Record<string, string>) => Response | undefined | Promise<Response | undefined>,
) {
  let viewer = { ...defaultViewer };
  let org = { ...defaultOrg };
  let generation = 0;
  const denied = new Set<string>();
  const startupRequests: string[] = [];
  const info = (id: string) => ({
    id, name: id, kind: 'channel', topic: '', unreadCount: unread.get(id) || 0, lastReadAt: epoch, createdAt: 1,
  });
  const data = new Map<string, ChatMessage[]>();
  const unread = new Map<string, number>();
  const requests: Array<{ channel: string; before: string | null }> = [];
  const reads: Array<{ channel: string; resource: string; ids: string[] }> = [];
  const sendModes = new Map<string, SendMode>();
  const sendAttempts: Array<{ channelId: string; messageId: string }> = [];
  const messageLookups: string[] = [];
  const acknowledged = new Set<string>();
  const activity: ActivityItem[] = [];
  const sockets = new Set<Bun.ServerWebSocket<undefined>>();
  const responses = new Map<string, Promise<number>>();
  let connections = 0;
  let acceptConnections = true;
  const api = Bun.serve({
    hostname: '127.0.0.1', port: 0, idleTimeout: 45,
    async fetch(req, server) {
      const { pathname, searchParams } = new URL(req.url);
      if (pathname === '/ws') {
        if (acceptConnections && server.upgrade(req)) return;
        return new Response(null, { status: 503 });
      }
      const headers = {
        'Access-Control-Allow-Origin': req.headers.get('origin') ?? '*',
        'Access-Control-Allow-Credentials': 'true',
        'Timing-Allow-Origin': req.headers.get('origin') ?? '*',
        'Access-Control-Allow-Headers': req.headers.get('access-control-request-headers') ?? '',
        'Access-Control-Allow-Methods': 'OPTIONS,GET,POST',
      };
      const json = (value: unknown, status = 200) => Response.json(value, { headers, status });
      if (req.method === 'OPTIONS') return new Response(null, { headers });
      const custom = await route?.(req, headers);
      if (custom) return custom;
      if (pathname === '/api/instance') return json({ name: 'Fixture', authRequired });
      if (pathname === '/api/auth/get-session') return json({ user: viewer, session: { activeOrganizationId: org.id } });
      if (pathname === '/api/auth/organization/list') return json([org]);
      if (pathname === '/api/activity') {
        const all = activity.map(item => acknowledged.has(item.messageId) ? { ...item, unreadCount: 0 } : item);
        const unread = all.filter(item => item.unreadCount > 0);
        return json({ totalUnread: unread.length, items: (searchParams.get('includeRead') === 'true' ? all : unread).slice(0, 50) });
      }
      if (pathname === '/api/startup') {
        const id = searchParams.get('channelId') || '';
        startupRequests.push(id);
        await responses.get('/api/startup');
        return json({ userId: viewer.id, organizationId: org.id, channel: data.has(id) && !denied.has(id) ? info(id) : null });
      }
      if (pathname === '/api/bootstrap') {
        await responses.get('/api/bootstrap');
        return json({
          channels: Array.from(data.keys()).filter(id => !denied.has(id)).map(info),
          participants: [{ ...viewer, role: 'human' }, { id: 'agent', name: 'Agent', role: 'agent', status: 'online' }],
          sessions: [], asks: [],
        });
      }
      const targetId = pathname.match(/^\/api\/messages\/([^/]+)$/)?.[1];
      if (targetId) {
        messageLookups.push(targetId);
        const status = (await responses.get(pathname)) ?? 200;
        if (status !== 200) return json({ error: 'Temporary fixture failure' }, status);
        for (const [id, rows] of data) {
          const target = rows.find(row => row.id === targetId);
          if (target && !denied.has(id)) return json({ message: target });
        }
        return json({ error: 'Not found' }, 404);
      }
      const thread = pathname.match(/^\/api\/channels\/([^/]+)\/threads\/([^/]+)$/);
      if (thread) {
        const rows = data.get(thread[1]) ?? [];
        const root = rows.find(row => row.id === thread[2]);
        if (!root || denied.has(thread[1])) return json({ error: 'Not found' }, 404);
        const replies = rows.filter(row => row.threadId === root.id);
        const loadedIds = new Set([root.id, ...replies.map(r => r.id)]);
        const externalReplyIds = [...new Set([root, ...replies].map(m => m.replyToId).filter((id): id is string => Boolean(id && !loadedIds.has(id))))];
        const quotedMessages = externalReplyIds
          .map(id => rows.find(r => r.id === id))
          .filter((m): m is ChatMessage => Boolean(m));
        return json({
          root,
          replies,
          ...(externalReplyIds.length > 0 ? { quotedMessages } : {}),
        });
      }
      const [, channel, resource] = pathname.match(/^\/api\/channels\/([^/]+)\/(messages|members|pins|read|read-visible)$/) || [];
      if (channel && denied.has(channel)) return json({ error: 'Not found' }, 404);
      if (resource === 'messages') {
        const before = searchParams.get('before');
        const limit = Number(searchParams.get('limit') || 50);
        requests.push({ channel, before });
        const all = (data.get(channel) || []).filter(row => !row.threadId && (!before || row.createdAt < Number(before)));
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
      message(socket, raw) {
        const event = JSON.parse(String(raw));
        if (event.type !== 'message.send') return;
        const { messageId, channelId, content, threadId, replyToId, attachments } = event.payload;
        sendAttempts.push({ channelId, messageId });
        const mode = sendModes.get(channelId);
        if (mode === 'drop-send') return;
        if (mode === 'reject') {
          socket.send(JSON.stringify({ type: 'message.send_failed', payload: { messageId, message: rejectedMessage } }));
          return;
        }
        const rows = data.get(channelId);
        const existing = rows?.find(row => row.id === messageId);
        const row: ChatMessage = existing ?? {
          id: messageId, channelId, content, threadId, replyToId, attachments,
          senderId: viewer.id, senderRole: 'human', createdAt: Date.now(),
        };
        if (!existing) rows?.push(row);
        if (mode === 'drop-receipt') return;
        if (mode === 'disconnect-after-save') {
          socket.close(1012, 'Fixture network change');
          return;
        }
        socket.send(JSON.stringify({ type: 'message.created', payload: row }));
      },
    },
  });
  return {
    data, requests, reads, unread, activity, startupRequests, denied, sendAttempts, messageLookups, origin: api.url.origin,
    setSendMode(channel: string, mode: SendMode) { sendModes.set(channel, mode); },
    identity(userId: string, orgId: string) {
      viewer = { ...viewer, id: userId };
      org = { ...org, id: orgId };
    },
    get viewerId() { return viewer.id; },
    get orgId() { return org.id; },
    get connected() { return sockets.size > 0; },
    get connections() { return connections; },
    seed(channel: string, count: number) {
      data.set(channel, Array.from({ length: count }, (_, idx) => message(channel, idx + 1)));
    },
    reset() {
      for (const socket of sockets) socket.terminate();
      viewer = { ...defaultViewer };
      org = { ...defaultOrg, id: defaultOrg.id + '-' + ++generation };
      denied.clear(); startupRequests.length = activity.length = 0;
      sendModes.clear(); sendAttempts.length = messageLookups.length = 0;
      acceptConnections = true;
      sockets.clear(); data.clear(); requests.length = reads.length = 0; unread.clear(); acknowledged.clear(); responses.clear();
    },
    delay(channel: string) {
      const pending = Promise.withResolvers<number>();
      responses.set(channel, pending.promise);
      return (status = 200) => pending.resolve(status);
    },
    resume(channel: string) { responses.delete(channel); },
    push(type: string, payload: unknown, target?: Bun.ServerWebSocket<undefined>) {
      for (const socket of target ? [target] : sockets) socket.send(JSON.stringify({ type, payload }));
    },
    sockets,
    disconnect() { for (const socket of sockets) socket.close(); },
    pauseConnections() {
      acceptConnections = false;
      for (const socket of sockets) socket.close();
    },
    resumeConnections() { acceptConnections = true; },
    close() { api.stop(true); },
  };
}

export async function openBrowser(apiOrigin: string, options?: { locale?: string }) {
  const locale = options?.locale ?? 'en';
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
  const portFile = join(profile, 'DevToolsActivePort');
  let chrome: ReturnType<typeof spawn> | undefined;
  let page: CdpSession;
  let port: number;
  async function launch() {
    rmSync(portFile, { force: true });
    chrome = spawn(executable!, [
      '--headless=new', '--disable-gpu', '--no-sandbox', '--no-first-run', '--remote-debugging-port=0',
      chromeLangArg(locale),
      ...CHROME_NO_KEYCHAIN_ARGS,
      ...CHROME_HEADLESS_ISOLATION_ARGS,
      '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows',
      '--disable-dev-shm-usage', '--user-data-dir=' + profile, '--window-size=1440,900', 'about:blank',
    ], { stdio: 'ignore' });
    port = Number(await until('Chrome debugging port', () => existsSync(portFile) && Number(readFileSync(portFile, 'utf8').split('\n')[0])));
    page = await CdpSession.connect(port);
    await page.send('Page.enable');
    await applyBrowserLocale(page, locale);
  }
  async function stop(proc?: ReturnType<typeof spawn>) {
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
    await new Promise<void>(done => { proc.once('close', () => done()); proc.kill(); });
  }
  const close = async () => {
    page?.close();
    await Promise.all([stop(chrome), stop(web)]);
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  };
  try {
    await launch();
    const url = await until('Vite URL', () => output.match(/http:\/\/[^\s]+/)?.[0]);
    return {
      get page() { return page; }, url, close,
      async reopen() {
        // Browser.close flushes the profile just like the user's Quit command.
        // SIGTERM can drop recent localStorage updates while IndexedDB survives.
        const exited = new Promise<void>(done => chrome!.once('close', () => done()));
        void page.send('Browser.close').catch(() => {});
        await exited;
        page.close();
        await launch();
      },
      async newTab() {
        const { targetId } = await page.send('Target.createTarget', { url: 'about:blank' });
        const tab = await CdpSession.connect(port, targetId);
        await tab.send('Page.enable');
        await tab.send('Page.bringToFront');
        await applyBrowserLocale(tab, locale);
        return { tab, close: async () => { await page.send('Target.closeTarget', { targetId }); tab.close(); } };
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
