import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WorkspaceQuotaError } from '@bubai/chat-client';
import {
  displayWidth,
  formatAddedAgents,
  formatAgentCreate,
  formatAgentJoin,
  formatAgentList,
  formatAgentWrap,
  formatChatSend,
  formatCliError,
  formatCommunities,
  formatConfigSet,
} from './format';

const CLI_ENTRY = path.resolve(import.meta.dir, 'index.ts');

async function runCli(args: string[], env: Record<string, string>, stdinText?: string) {
  const proc = Bun.spawn(['bun', CLI_ENTRY, ...args], {
    env: { ...process.env, ...env },
    stdin: stdinText === undefined ? 'ignore' : new Response(stdinText),
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

describe('CLI terminal formatters', () => {
  test('displayWidth counts CJK characters as width 2', () => {
    expect(displayWidth('Codex')).toBe(5);
    expect(displayWidth('BubAI 助手')).toBe(10);
  });

  test('formatConfigSet redacts secrets', () => {
    const out = formatConfigSet({
      serverUrl: 'https://bubai.app',
      token: 'secret-token-value',
      piModel: { provider: 'openai', model: 'gpt-5', apiKey: 'sk-secret', baseUrl: 'https://api.example.com' },
    });
    expect(out).toContain('Configuration saved.');
    expect(out).toContain('https://bubai.app');
    expect(out).toContain('set');
    expect(out).toContain('openai / gpt-5');
    expect(out).not.toContain('secret-token-value');
    expect(out).not.toContain('sk-secret');
  });

  test('formatAgentList handles empty and populated lists', () => {
    expect(formatAgentList([])).toBe('No agents found.');
    const table = formatAgentList([
      { id: 'bot_1', name: 'BubAI 助手', role: 'agent', status: 'online', adapterType: 'gateway', cliId: 'codex' },
      { id: 'bot_2', name: 'Old Bot', role: 'agent', status: 'offline', archived: true, adapterType: 'botmux' },
    ]);
    const lines = table.split('\n');
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain('NAME');
    expect(lines[0]).toContain('STATUS');
    expect(lines[0]).toContain('ADAPTER');
    expect(lines[0]).toContain('ID');
    expect(lines[1]).toContain('gateway/codex');
    expect(lines[2]).toContain('archived');
  });

  test('formatCommunities handles empty and populated lists', () => {
    expect(formatCommunities([])).toBe('No communities found.');
    const table = formatCommunities([{ id: 'org_1', name: 'Main Space', slug: 'main' }]);
    expect(table).toContain('NAME');
    expect(table).toContain('Main Space');
    expect(table).toContain('main');
    expect(table).toContain('org_1');
  });

  test('formatAgentCreate, formatAgentJoin, formatAgentWrap, formatAddedAgents, formatChatSend', () => {
    const created = formatAgentCreate({
      ok: true,
      created: true,
      agent: { id: 'bot_1', name: 'Dev', role: 'agent', status: 'offline', adapterType: 'gateway' },
      channelId: 'ch_1',
      apiKey: 'bot_key_123',
    });
    expect(created).toContain('Agent created: Dev');
    expect(created).toContain('bot_key_123');

    const joined = formatAgentJoin('bot_1', 'general', 'ch_1', {
      id: 'm_1',
      channelId: 'ch_1',
      userId: null,
      agentId: 'bot_1',
      autoReply: true,
    });
    expect(joined).toContain('Agent bot_1 joined channel general (ch_1).');
    expect(joined).toContain('Auto-reply:  on');

    const wrapped = formatAgentWrap({
      externalId: 'pi-1',
      profile: 'custom',
      name: 'Media',
      workingDir: '/tmp/work',
      bin: '/usr/local/bin/tool',
      skill: '/tmp/SKILL.md',
      timeoutMs: 5000,
    });
    expect(wrapped).toContain('Wrapped agent saved: Media');
    expect(wrapped).toContain('5000ms');

    const hydratedWrap = formatAgentWrap({
      externalId: 'direct-codex-dreamina',
      cliId: 'codex',
      executable: '/usr/local/bin/codex',
      name: '即梦',
      workingDir: '/tmp/dreamina',
      permissionMode: 'full-access',
      timeoutMs: 1500000,
      hydration: {
        bin: '/usr/local/bin/dreamina-canvas',
        skills: ['/tmp/SKILL.md'],
      },
    });
    expect(hydratedWrap).toContain('Wrapped agent saved: 即梦');
    expect(hydratedWrap).toContain('codex');
    expect(hydratedWrap).toContain('/usr/local/bin/dreamina-canvas');
    expect(hydratedWrap).toContain('1500000ms');

    const added = formatAddedAgents([
      {
        externalId: 'direct-codex-1',
        cliId: 'codex',
        executable: '/usr/local/bin/codex',
        workingDir: '/tmp/work',
        name: 'Codex',
        permissionMode: 'workspace-write',
      },
    ]);
    expect(added).toContain('Agent online: Codex');
    expect(added).toContain('workspace-write');

    const sent = formatChatSend('bot_1', 'ch_1', { id: 'msg_1' }, 'th_1');
    expect(sent).toContain('Message sent.');
    expect(sent).toContain('msg_1');
    expect(sent).toContain('th_1');
  });
});

describe('CLI commands default to human-readable output and return JSON only with --json', () => {
  test('commands switch between terminal text and JSON via --json', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bub-cli-format-'));
    const channelId = '11111111-2222-3333-4444-555555555555';
    const binPath = path.join(dir, 'tool-bin');
    const skillPath = path.join(dir, 'SKILL.md');
    fs.writeFileSync(binPath, '#!/bin/sh\necho ok\n', { mode: 0o755 });
    fs.writeFileSync(skillPath, '# Skill\n');

    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === '/api/agents' && req.method === 'GET') {
          return Response.json({
            agents: [
              { id: 'bot_1', name: 'Local Codex', role: 'agent', status: 'online', adapterType: 'gateway', cliId: 'codex' },
            ],
          });
        }
        if (url.pathname === '/api/agents/provision' && req.method === 'POST') {
          const body = (await req.json()) as { name: string };
          return Response.json({
            ok: true,
            created: true,
            agent: { id: 'bot_new', name: body.name, role: 'agent', status: 'offline', adapterType: 'gateway' },
            channelId,
          });
        }
        if (url.pathname === `/api/channels/${channelId}/members` && req.method === 'POST') {
          const body = (await req.json()) as { agentId: string; autoReply?: boolean };
          return Response.json({
            member: { id: 'mem_1', channelId, userId: null, agentId: body.agentId, autoReply: Boolean(body.autoReply) },
          });
        }
        if (url.pathname === '/api/bot/messages' && req.method === 'POST') {
          const body = (await req.json()) as { content?: string };
          return Response.json({
            message: { id: 'msg_99', channelId, senderId: 'bot_1', content: body.content ?? 'hi' },
          });
        }
        if (url.pathname === '/api/auth/organization/list' && req.method === 'GET') {
          return Response.json([{ id: 'org_1', name: 'Demo Org', slug: 'demo-org' }]);
        }
        return new Response('not found', { status: 404 });
      },
    });

    const env = {
      BUBAI_CONFIG_DIR: dir,
      BUBAI_URL: server.url.origin,
      BUBAI_TOKEN: 'test-token',
    };

    try {
      // 1. config set
      const cfgText = await runCli(['config', 'set', '--server', server.url.origin, '--token', 'secret-123'], env);
      expect(cfgText.code).toBe(0);
      expect(cfgText.stdout).toContain('Configuration saved.');
      expect(cfgText.stdout).not.toContain('secret-123');
      expect(() => JSON.parse(cfgText.stdout)).toThrow();

      const cfgJson = await runCli(['config', 'set', '--server', server.url.origin, '--json'], env);
      expect(cfgJson.code).toBe(0);
      expect(JSON.parse(cfgJson.stdout)).toMatchObject({ ok: true, config: { serverUrl: server.url.origin } });

      // 2. agent list
      const listText = await runCli(['agent', 'list'], env);
      expect(listText.code).toBe(0);
      expect(listText.stdout).toContain('NAME');
      expect(listText.stdout).toContain('Local Codex');
      expect(() => JSON.parse(listText.stdout)).toThrow();

      const listJson = await runCli(['agent', 'list', '--json'], env);
      expect(listJson.code).toBe(0);
      expect(JSON.parse(listJson.stdout).agents[0].id).toBe('bot_1');

      // 3. agent create
      const createText = await runCli(['agent', 'create', '--name', 'My Bot', '--channel', channelId], env);
      expect(createText.code).toBe(0);
      expect(createText.stdout).toContain('Agent created: My Bot');
      expect(() => JSON.parse(createText.stdout)).toThrow();

      const createJson = await runCli(['agent', 'create', '--name', 'My Bot', '--channel', channelId, '--json'], env);
      expect(createJson.code).toBe(0);
      expect(JSON.parse(createJson.stdout)).toMatchObject({ ok: true, created: true, agent: { id: 'bot_new' } });

      // 4. agent join
      const joinText = await runCli(['agent', 'join', '--agent', 'bot_1', '--channel', channelId, '--auto-reply'], env);
      expect(joinText.code).toBe(0);
      expect(joinText.stdout).toContain(`Agent bot_1 joined channel ${channelId}.`);
      expect(joinText.stdout).toContain('Auto-reply:  on');
      expect(() => JSON.parse(joinText.stdout)).toThrow();

      const joinJson = await runCli(['agent', 'join', '--agent', 'bot_1', '--channel', channelId, '--json'], env);
      expect(joinJson.code).toBe(0);
      expect(JSON.parse(joinJson.stdout)).toMatchObject({ ok: true, channelId });

      // 5. chat send
      const sendText = await runCli(['chat', 'send', '--channel', channelId, '--bot', 'bot_1', '--text', 'hello'], env);
      expect(sendText.code).toBe(0);
      expect(sendText.stdout).toContain('Message sent.');
      expect(sendText.stdout).toContain('msg_99');
      expect(() => JSON.parse(sendText.stdout)).toThrow();

      const sendJson = await runCli(['chat', 'send', '--channel', channelId, '--bot', 'bot_1', '--text', 'hello', '--json'], env);
      expect(sendJson.code).toBe(0);
      expect(JSON.parse(sendJson.stdout)).toMatchObject({ ok: true, message: { id: 'msg_99', content: 'hello' } });

      const sendDash = await runCli(
        ['chat', 'send', '--channel', channelId, '--bot', 'bot_1', '--text', '-', '--json'],
        env,
        'line 1\n- line 2\n',
      );
      expect(sendDash.code).toBe(0);
      expect(JSON.parse(sendDash.stdout)).toMatchObject({ ok: true, message: { id: 'msg_99', content: 'line 1\n- line 2' } });

      const sendEmptyDash = await runCli(['chat', 'send', '--channel', channelId, '--bot', 'bot_1', '--text', '-'], env);
      expect(sendEmptyDash.code).not.toBe(0);
      expect(sendEmptyDash.stderr).toContain('Expected non-empty text on stdin when using --text -.');

      // 6. agent wrap & agent remove (including --json before positional arg)
      const wrapText = await runCli(['agent', 'wrap', '--bin', binPath, '--skill', skillPath, '--name', 'WrapA', '--cwd', dir], env);
      expect(wrapText.code).toBe(0);
      expect(wrapText.stdout).toContain('Wrapped agent saved: WrapA');
      expect(() => JSON.parse(wrapText.stdout)).toThrow();

      const wrapJson = await runCli(['agent', 'wrap', '--bin', binPath, '--skill', skillPath, '--name', 'WrapB', '--cwd', dir, '--json'], env);
      expect(wrapJson.code).toBe(0);
      expect(JSON.parse(wrapJson.stdout)).toMatchObject({ name: 'WrapB', profile: 'custom' });

      const removeText = await runCli(['agent', 'remove', 'WrapA'], env);
      expect(removeText.code).toBe(0);
      expect(removeText.stdout).toContain('Removed local agent "WrapA"');

      const removeJson = await runCli(['agent', 'remove', '--json', 'WrapB'], env);
      expect(removeJson.code).toBe(0);
      expect(JSON.parse(removeJson.stdout)).toMatchObject({ ok: true, removed: { name: 'WrapB' } });

      // 7. community list
      const commText = await runCli(['community', 'list'], env);
      expect(commText.code).toBe(0);
      expect(commText.stdout).toContain('NAME');
      expect(commText.stdout).toContain('Demo Org');

      const commJson = await runCli(['community', 'list', '--json'], env);
      expect(commJson.code).toBe(0);
      expect(JSON.parse(commJson.stdout)).toMatchObject({ ok: true, communities: [{ slug: 'demo-org' }] });

      // 8. stop
      const stopText = await runCli(['stop'], env);
      expect(stopText.code).toBe(0);
      expect(stopText.stdout.trim()).toBe('Bridge is already stopped.');

      const stopJson = await runCli(['stop', '--json'], env);
      expect(stopJson.code).toBe(0);
      expect(JSON.parse(stopJson.stdout)).toEqual({ ok: true, stopped: false });
    } finally {
      server.stop(true);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);

  test('formats 402 WORKSPACE_QUOTA_EXCEEDED as a clean single-line message in English and Chinese instead of raw JSON', () => {
    const err = new WorkspaceQuotaError({
      statusCode: 402,
      code: 'WORKSPACE_QUOTA_EXCEEDED',
      resource: 'members',
      plan: 'free',
      used: 3,
      limit: 3,
      required: 4,
      message: 'Member limit reached for the Free plan (3/3).',
    });

    const enLine = formatCliError(err, 'en_US.UTF-8');
    expect(enLine).not.toContain('\n');
    expect(enLine).not.toContain('{"');
    expect(enLine).toContain('Free');
    expect(enLine).toContain('members 3/3');
    expect(enLine).toContain('Member limit reached');

    const zhErr = new WorkspaceQuotaError({
      statusCode: 402,
      code: 'WORKSPACE_QUOTA_EXCEEDED',
      resource: 'members',
      plan: 'free',
      used: 3,
      limit: 3,
      required: 4,
      message: '当前 Free 套餐成员席位已满（3/3）。',
    });
    const zhLine = formatCliError(zhErr, 'zh_CN.UTF-8');
    expect(zhLine).not.toContain('\n');
    expect(zhLine).not.toContain('{"');
    expect(zhLine).toContain('套餐配额受限');
    expect(zhLine).toContain('members 3/3');

    const rawJsonErr = new Error(
      'HTTP 402: ' +
        JSON.stringify({
          statusCode: 402,
          code: 'WORKSPACE_QUOTA_EXCEEDED',
          resource: 'schedules',
          plan: 'free',
          used: 2,
          limit: 2,
          message: 'Active schedule limit reached for the Free plan (2/2).',
        }),
    );
    const unwrapped = formatCliError(rawJsonErr, 'en_US.UTF-8');
    expect(unwrapped).not.toContain('{"');
    expect(unwrapped).toContain('schedules 2/2');
    expect(unwrapped).toContain('Active schedule limit reached');
  });
});
