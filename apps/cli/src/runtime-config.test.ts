import { describe, expect, it } from 'bun:test';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getConfigPath,
  loadCliConfig,
  persistLocalAgentRuntime,
  saveCliConfig,
  shouldSkipSelfConfigReload,
} from './config';
import { startRuntime } from './runtime';

describe('persistLocalAgentRuntime & config reload / serverProfiles', () => {
  it('atomically updates target localAgent runtime in config.json and marks self-writes until external edit', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bubai-cli-cfg-'));
    try {
      saveCliConfig(
        {
          serverUrl: 'http://localhost:4000',
          localAgents: [
            {
              externalId: 'direct-codex-1',
              name: 'Codex Bot',
              cliId: 'codex-app',
              workingDir: dir,
              permissionMode: 'workspace-write',
              runtime: {
                model: 'gpt-5',
                env: { CODEX_API_KEY: 'sk-keep' },
              },
            },
            {
              externalId: 'direct-claude-2',
              name: 'Claude Bot',
              cliId: 'claude',
              workingDir: dir,
              permissionMode: 'read-only',
            },
          ],
        },
        dir,
      );

      expect(shouldSkipSelfConfigReload(getConfigPath(dir))).toBe(false);

      await Promise.all([
        persistLocalAgentRuntime(
          'direct-codex-1',
          {
            model: 'gpt-5.4',
            reasoningEffort: 'high',
            env: { CODEX_API_KEY: 'sk-keep' },
          },
          dir,
        ),
        persistLocalAgentRuntime(
          'direct-claude-2',
          {
            model: 'opus',
            reasoningEffort: 'max',
          },
          dir,
        ),
      ]);

      expect(shouldSkipSelfConfigReload(getConfigPath(dir))).toBe(true);

      const reloaded = loadCliConfig(dir);
      expect(reloaded.localAgents?.[0]?.runtime).toEqual({
        model: 'gpt-5.4',
        reasoningEffort: 'high',
        env: { CODEX_API_KEY: 'sk-keep' },
      });
      expect(reloaded.localAgents?.[1]?.runtime).toEqual({
        model: 'opus',
        reasoningEffort: 'max',
      });

      // An external edit changes config.json bytes -> shouldSkipSelfConfigReload immediately becomes false
      saveCliConfig({ userId: 'external-edit' }, dir);
      expect(shouldSkipSelfConfigReload(getConfigPath(dir))).toBe(false);

      await persistLocalAgentRuntime('direct-claude-2', undefined, dir);
      expect(loadCliConfig(dir).localAgents?.[1]?.runtime).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('stashes and restores serverProfiles when switching serverUrl with clearTokenOnServerChange', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bubai-server-profiles-'));
    try {
      saveCliConfig(
        {
          serverUrl: 'https://alpha.example.com/',
          token: 'tok-alpha',
          localAgents: [
            {
              externalId: 'alpha-1',
              name: 'Alpha Bot',
              cliId: 'codex',
              workingDir: dir,
              permissionMode: 'read-only',
            },
          ],
          desktopBindings: { 'alpha-1': { channel: 'alpha-ch', autoReply: true } },
        },
        dir,
      );

      // Switch to beta server without token -> clears token, stashes alpha agents
      const betaCfg = saveCliConfig(
        { serverUrl: 'https://beta.example.com' },
        dir,
        { clearTokenOnServerChange: true },
      );
      expect(betaCfg.token).toBeUndefined();
      expect(betaCfg.localAgents).toBeUndefined();
      expect(betaCfg.desktopBindings).toBeUndefined();
      expect(betaCfg.serverProfiles?.['https://alpha.example.com']?.localAgents?.[0]?.externalId).toBe('alpha-1');

      // Add beta agent
      saveCliConfig(
        {
          token: 'tok-beta',
          localAgents: [
            {
              externalId: 'beta-1',
              name: 'Beta Bot',
              cliId: 'claude',
              workingDir: dir,
              permissionMode: 'workspace-write',
            },
          ],
        },
        dir,
      );

      // Switch back to alpha server with a new token -> restores alpha agents & stashes beta agents
      const backToAlpha = saveCliConfig(
        { serverUrl: 'https://alpha.example.com', token: 'tok-alpha-2' },
        dir,
        { clearTokenOnServerChange: true },
      );
      expect(backToAlpha.token).toBe('tok-alpha-2');
      expect(backToAlpha.localAgents?.map((a) => a.externalId)).toEqual(['alpha-1']);
      expect(backToAlpha.desktopBindings).toEqual({ 'alpha-1': { channel: 'alpha-ch', autoReply: true } });
      expect(backToAlpha.serverProfiles?.['https://beta.example.com']?.localAgents?.[0]?.externalId).toBe('beta-1');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('groups agents by effective desktopBindings and isolates turn journals per distinct binding group', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bubai-binding-groups-'));
    const fakeBin = join(dir, 'fake-codex');
    writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    let wsConnections = 0;
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req, srv) {
        const url = new URL(req.url);
        if (url.pathname === '/ws/bot') {
          if (srv.upgrade(req)) return;
        }
        if (url.pathname === '/api/agents/provision') {
          const body = (await req.json()) as { externalId: string };
          // Return shared token so single startDirectBridge uses 1 WS connection
          return Response.json({ agent: { id: body.externalId }, apiKey: 'bot-server_shared' });
        }
        return Response.json({});
      },
      websocket: {
        open() {
          wsConnections += 1;
        },
        message(ws, raw) {
          const msg = JSON.parse(String(raw));
          if (msg.type === 'bot.hello') {
            ws.send(
              JSON.stringify({
                type: 'bot.welcome',
                payload: { connectionId: 'c', agentIds: msg.payload.agents.map((a: { id: string }) => a.id) },
              }),
            );
          }
        },
      },
    });

    const prevConfigDir = process.env.BUBAI_CONFIG_DIR;
    process.env.BUBAI_CONFIG_DIR = dir;
    try {
      saveCliConfig(
        {
          serverUrl: server.url.origin,
          token: 'human-tok',
          localAgents: [
            { externalId: 'a1', name: 'A1', cliId: 'codex', executable: fakeBin, workingDir: dir, permissionMode: 'read-only' },
            { externalId: 'a2', name: 'A2', cliId: 'codex', executable: fakeBin, workingDir: dir, permissionMode: 'read-only' },
            { externalId: 'a3', name: 'A3', cliId: 'codex', executable: fakeBin, workingDir: dir, permissionMode: 'read-only' },
          ],
          // a1 has { autoReply: false }, a2 has no binding entry (same effective '\0false'), a3 has custom channel 'ops'
          desktopBindings: {
            a1: { autoReply: false },
            a3: { channel: 'ops', autoReply: true },
          },
        },
        dir,
      );

      const rt = await startRuntime(
        { stateDir: dir, serverUrl: server.url.origin, token: 'human-tok', botmuxEndpoint: 'http://127.0.0.1:1' },
        'direct',
      );
      try {
        const deadline = Date.now() + 3_000;
        while (wsConnections < 2 && Date.now() < deadline) {
          await Bun.sleep(20);
        }
        // 2 distinct binding groups ('\0false' for [a1, a2] and 'ops\0true' for [a3]) -> 2 WS connections and 2 isolated journal dirs
        expect(wsConnections).toBe(2);
        const journalDirs = readdirSync(join(dir, 'bridge-turns'));
        expect(journalDirs).toHaveLength(2);
      } finally {
        rt.stop();
      }
    } finally {
      if (prevConfigDir === undefined) delete process.env.BUBAI_CONFIG_DIR;
      else process.env.BUBAI_CONFIG_DIR = prevConfigDir;
      server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
