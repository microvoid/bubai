import { expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { loadCliConfig, saveCliConfig } from './config';
import { normalizeDesktopBotmuxEndpoint } from './desktop-botmux';

test('desktop Botmux limits local CLI credentials to loopback origins', () => {
  expect(normalizeDesktopBotmuxEndpoint('http://127.0.0.1:7891/')).toBe('http://127.0.0.1:7891');
  expect(normalizeDesktopBotmuxEndpoint('http://[::1]:7891')).toBe('http://[::1]:7891');
  for (const address of ['https://example.com', 'http://localhost@evil.test', 'http://localhost:7891/?t=secret', 'file:///tmp', 'http://127.0.0.1:7891/api']) {
    expect(() => normalizeDesktopBotmuxEndpoint(address)).toThrow();
  }
});

test('desktop Botmux discovers, provisions only the selected bot, replies through the gateway, and removes isolated config', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'bub-desktop-botmux-'));
  const tokenCli = join(directory, 'botmux-token.cjs');
  writeFileSync(tokenCli, "console.log('http://127.0.0.1:7891/?t=fixture-botmux-token');\n");
  const bots = [
    { larkAppId: 'botmux-fixture-one', botName: 'Botmux One', cliId: 'claude', online: true, workingDir: directory },
    { larkAppId: 'botmux-fixture-other', botName: 'Do not connect', cliId: 'codex', online: true, workingDir: directory },
  ];
  const triggered: Array<Record<string, any>> = [];
  const botmuxRequests: string[] = [];
  const botmux = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(request) {
      botmuxRequests.push(request.url + JSON.stringify(Object.fromEntries(request.headers)));
      const url = new URL(request.url);
      if (url.pathname === '/') return new Response('ok', { headers: { 'Set-Cookie': 'botmux=fixture; Path=/' } });
      if (url.pathname === '/api/bots') return Response.json({ bots });
      if (url.pathname === '/api/sessions') return Response.json({ sessions: [] });
      if (url.pathname === '/api/asks/pending') return Response.json({ asks: [] });
      if (url.pathname === '/events') return new Response('offline', { status: 503 });
      if (url.pathname === '/api/trigger') {
        const body = await request.json() as Record<string, any>;
        triggered.push(body);
        return Response.json({ ok: true, state: 'completed', output: { content: 'Botmux desktop fixture reply' } });
      }
      return Response.json({});
    },
  });
  const provisions: Array<Record<string, unknown>> = [];
  let socket: Bun.ServerWebSocket<undefined> | undefined;
  let completion: Record<string, unknown> | undefined;
  const gateway = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(request, server) {
      const url = new URL(request.url);
      if (url.pathname === '/ws/bot' && server.upgrade(request)) return;
      if (url.pathname === '/api/agents/provision') {
        const body = await request.json() as Record<string, unknown>;
        provisions.push(body);
        return Response.json({ agent: { id: body.externalId }, apiKey: 'bot_fixture' });
      }
      if (url.pathname.endsWith('/complete')) {
        completion = await request.json() as Record<string, unknown>;
        return Response.json({ ok: true, settled: true });
      }
      return Response.json({});
    },
    websocket: {
      message(ws, raw) {
        const event = JSON.parse(String(raw));
        if (event.type === 'bot.hello') {
          socket = ws;
          ws.send(JSON.stringify({ type: 'bot.welcome', payload: { connectionId: 'fixture', agentIds: event.payload.agents.map((agent: { id: string }) => agent.id) } }));
        }
      },
    },
  });
  saveCliConfig({ serverUrl: gateway.url.origin, token: 'gateway-private-test-token' }, directory);
  const env = { ...process.env, BUBAI_CONFIG_DIR: directory, BOTMUX_CLI_PATH: tokenCli };
  const cli = process.env.BUBAI_TEST_SIDECAR ? [process.env.BUBAI_TEST_SIDECAR] : [process.execPath, resolve(import.meta.dir, 'index.ts')];
  async function command(...args: string[]) {
    const proc = Bun.spawn([...cli, '_desktop', ...args], { env, stdout: 'pipe', stderr: 'pipe' });
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    expect(code, stderr).toBe(0);
    expect(stdout).not.toContain('gateway-private-test-token');
    return JSON.parse(stdout);
  }
  let daemon: ReturnType<typeof Bun.spawn> | undefined;
  try {
    const initial = await command('botmux-list', '--endpoint', botmux.url.origin);
    expect(initial.available.map((bot: { botId: string }) => bot.botId)).toEqual(bots.map(bot => bot.larkAppId));
    expect(initial.configured).toEqual([]);
    const connected = await command('botmux-add', '--endpoint', botmux.url.origin, '--bot-id', bots[0]!.larkAppId, '--channel', 'botmux-test', '--auto-reply');
    expect(connected).toMatchObject({ name: 'Botmux One', endpoint: botmux.url.origin, botId: bots[0]!.larkAppId, cwd: directory, channel: 'botmux-test', autoReply: true });
    daemon = Bun.spawn([...cli, '_desktop', 'run'], { env, stdout: 'ignore', stderr: 'pipe' });
    const deadline = Date.now() + 15_000;
    while ((await command('status'))?.state !== 'online') {
      if (daemon.exitCode !== null || Date.now() > deadline) throw new Error('Botmux daemon did not become online');
      await Bun.sleep(100);
    }
    expect(provisions).toHaveLength(1);
    expect(provisions[0]).toMatchObject({ externalId: bots[0]!.larkAppId, channelName: 'botmux-test', autoReply: true });
    expect((await command('status')).online).toBe(1);
    socket!.send(JSON.stringify({
      type: 'turn.requested', eventId: 'desktop-botmux-event', turnId: 'desktop-botmux-turn', botId: bots[0]!.larkAppId, externalId: bots[0]!.larkAppId,
      channel: { id: 'botmux-test', name: 'Botmux test', kind: 'channel', topic: '', replyMode: 'follow_source' },
      triggerMessage: { id: 'input', senderId: 'user', senderName: 'User', content: 'hello Botmux', attachments: [] },
      replyTarget: { channelId: 'botmux-test', messageId: 'desktop-botmux-turn' }, history: [],
      outboundApi: { endpoint: `${gateway.url.origin}/api/bot/messages`, botId: bots[0]!.larkAppId, channelId: 'botmux-test', placeholderMessageId: 'desktop-botmux-turn' },
    }));
    const replyDeadline = Date.now() + 10_000;
    while (!completion && Date.now() < replyDeadline) await Bun.sleep(50);
    expect(completion).toMatchObject({ content: 'Botmux desktop fixture reply', status: 'completed' });
    expect(triggered).toHaveLength(1);
    expect(triggered[0]?.target.botId).toBe(bots[0]!.larkAppId);
    expect(await command('botmux-remove', connected.id)).toBe(true);
    expect(loadCliConfig(directory).desktopBotmuxAgents).toEqual([]);
    expect((await command('botmux-list', '--configured-only')).configured).toEqual([]);
    expect(await command('stop')).toEqual({ stopped: true });
    await daemon.exited;
    expect(botmuxRequests.join('\n')).not.toContain('gateway-private-test-token');
  } finally {
    if (daemon && daemon.exitCode === null) { daemon.kill('SIGTERM'); await daemon.exited; }
    botmux.stop(true); gateway.stop(true);
    rmSync(directory, { recursive: true, force: true });
  }
}, 45000);
