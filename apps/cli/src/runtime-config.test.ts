import { describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadCliConfig, persistLocalAgentRuntime, saveCliConfig } from './config';

describe('persistLocalAgentRuntime', () => {
  it('atomically updates target localAgent runtime in config.json without dropping env or sibling agents', async () => {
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

      await persistLocalAgentRuntime('direct-claude-2', undefined, dir);
      expect(loadCliConfig(dir).localAgents?.[1]?.runtime).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
