import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  claudeProgressAdapter,
  codexProgressAdapter,
  parseAntigravityProgress,
  parseClaudeProgress,
  parseCodexProgress,
} from './index.js';

function makeHeadlessRequest(triggerId: string, botId: string, channelId: string): string {
  const payload = {
    triggerId,
    source: { type: 'headless', connectorId: 'buzz-botmux' },
    envelope: {
      format: 'json',
      trusted: false,
      payload: {
        conversation: {
          channel: { id: channelId },
          outboundApi: { channelId, botId },
        },
      },
    },
    options: { asyncReturnSessionId: true },
  };
  return `<USER_REQUEST>\n<botmux_headless_request>\n\`\`\`json\n${JSON.stringify(payload)}\n\`\`\`\n</botmux_headless_request>\n</user_message>\n</USER_REQUEST>`;
}

describe('Botmux progress adapters', () => {
  it('extracts Antigravity tool steps and Async tasks running state', () => {
    const now = new Date();
    const triggerId = 'trg-agy-001';
    const botId = 'cli_bot_1';
    const channelId = 'ch-1';

    const lines = [
      JSON.stringify({
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        status: 'DONE',
        created_at: now.toISOString(),
        content: makeHeadlessRequest(triggerId, botId, channelId),
      }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [
          {
            id: 'c1',
            name: 'default_api:read_file',
            arguments: { Path: '/repo/skills/SKILL.md' },
          },
          {
            id: 'c2',
            name: 'default_api:run_command',
            arguments: { toolSummary: '查看本话题工作目录与项目目录', CommandLine: 'pwd && ls' },
          },
          {
            id: 'c3',
            name: 'default_api:invoke_subagent',
            arguments: { Role: '查前端技能列表截断逻辑' },
          },
        ],
      }),
      JSON.stringify({
        type: 'GENERIC',
        status: 'RUNNING',
        content: 'Subagent running as a background task',
      }),
    ].join('\n');

    const progress = parseAntigravityProgress(lines, {
      cliId: 'antigravity',
      triggerId,
      botId,
      channelId,
      createdAt: new Date(now.getTime() - 1000),
    });

    assert.ok(progress);
    assert.equal(progress.activeLabel, 'Async tasks running');
    assert.equal(progress.toolCount, 4);
    assert.deepEqual(
      progress.steps.map((s) => [s.kind, s.label, s.status]),
      [
        ['read', '读取 SKILL.md', 'done'],
        ['shell', '查看本话题工作目录与项目目录', 'done'],
        ['task', '查前端技能列表截断逻辑', 'done'],
        ['task', 'Async tasks running', 'running'],
      ],
    );
  });

  it('extracts Codex rollout function_call steps and output completion', () => {
    const triggerId = 'trg-codex-002';
    const lines = [
      JSON.stringify({
        payload: { type: 'message', role: 'user', content: `triggerId=${triggerId}` },
      }),
      JSON.stringify({
        payload: {
          type: 'function_call',
          call_id: 'call_1',
          name: 'exec_command',
          arguments: JSON.stringify({ cmd: 'git status -sb' }),
        },
      }),
      JSON.stringify({
        payload: { type: 'function_call_output', call_id: 'call_1', output: 'clean' },
      }),
      JSON.stringify({
        payload: {
          type: 'custom_tool_call',
          call_id: 'call_2',
          name: 'apply_patch',
          input: '*** Begin Patch',
        },
      }),
    ].join('\n');

    const progress = parseCodexProgress(lines, {
      cliId: 'codex',
      triggerId,
      botId: 'bot-2',
      channelId: 'ch-2',
      createdAt: new Date(),
    });

    assert.equal(progress?.toolCount, 2);
    assert.equal(progress?.activeLabel, '修改代码补丁');
    assert.deepEqual(progress?.steps, [
      { id: 'call_1', kind: 'shell', label: 'git status -sb', status: 'done' },
      { id: 'call_2', kind: 'edit', label: '修改代码补丁', status: 'running' },
    ]);
  });

  it('extracts Claude tool_use blocks and tool_result settlement', () => {
    const triggerId = 'trg-claude-003';
    const lines = [
      JSON.stringify({
        message: { role: 'user', content: `run ${triggerId}` },
      }),
      JSON.stringify({
        message: {
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'tu_1', name: 'Read', input: { file_path: '/app/SKILL.md' } },
            { type: 'tool_use', id: 'tu_2', name: 'Bash', input: { description: '查看该 Codex 座位可用模型', command: 'codex models' } },
          ],
        },
      }),
      JSON.stringify({
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'ok' }],
        },
      }),
    ].join('\n');

    const progress = parseClaudeProgress(lines, {
      cliId: 'claude',
      triggerId,
      botId: 'bot-3',
      channelId: 'ch-3',
      createdAt: new Date(),
    });

    assert.equal(progress?.toolCount, 2);
    assert.equal(progress?.activeLabel, '查看该 Codex 座位可用模型');
    assert.deepEqual(progress?.steps, [
      { id: 'tu_1', kind: 'read', label: '读取 SKILL.md', status: 'done' },
      { id: 'tu_2', kind: 'shell', label: '查看该 Codex 座位可用模型', status: 'running' },
    ]);
  });

  it('caches Claude and Codex JSONL progress by (mtimeMs, size) and refreshes on append', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'botmux-prog-cache-'));
    try {
      const claudeDir = path.join(dir, 'claude');
      const codexDir = path.join(dir, 'codex');
      fs.mkdirSync(claudeDir, { recursive: true });
      fs.mkdirSync(codexDir, { recursive: true });

      const createdAt = new Date();
      const claudeFile = path.join(claudeDir, 'session.jsonl');
      const codexFile = path.join(codexDir, 'rollout.jsonl');
      fs.writeFileSync(
        claudeFile,
        [
          JSON.stringify({ message: { role: 'user', content: 'run trg-cache-claude' } }),
          JSON.stringify({
            message: {
              role: 'assistant',
              content: [{ type: 'tool_use', id: 'tu_c1', name: 'Read', input: { file_path: '/a.ts' } }],
            },
          }),
        ].join('\n') + '\n',
      );
      fs.writeFileSync(
        codexFile,
        [
          JSON.stringify({ payload: { type: 'message', role: 'user', content: 'triggerId=trg-cache-codex' } }),
          JSON.stringify({
            payload: { type: 'function_call', call_id: 'c_1', name: 'read_file', arguments: JSON.stringify({ path: '/b.ts' }) },
          }),
        ].join('\n') + '\n',
      );

      const claudeQuery = {
        cliId: 'claude',
        triggerId: 'trg-cache-claude',
        botId: 'b1',
        channelId: 'ch1',
        createdAt,
        roots: { claude: claudeDir, codex: codexDir },
      };
      const codexQuery = {
        cliId: 'codex',
        triggerId: 'trg-cache-codex',
        botId: 'b2',
        channelId: 'ch1',
        createdAt,
        roots: { claude: claudeDir, codex: codexDir },
      };

      const p1Claude = await claudeProgressAdapter.readProgress(claudeQuery);
      const p2Claude = await claudeProgressAdapter.readProgress(claudeQuery);
      assert.ok(p1Claude);
      // Same cached snapshot object returned when mtimeMs and size are unchanged
      assert.equal(p2Claude, p1Claude);
      assert.equal(p1Claude.steps[0]?.status, 'running');

      const p1Codex = await codexProgressAdapter.readProgress(codexQuery);
      const p2Codex = await codexProgressAdapter.readProgress(codexQuery);
      assert.ok(p1Codex);
      assert.equal(p2Codex, p1Codex);
      assert.equal(p1Codex.steps[0]?.status, 'running');

      // Appending changes size -> cache invalidates and reflects new tool settlement
      fs.appendFileSync(
        claudeFile,
        JSON.stringify({
          message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_c1', content: 'done' }] },
        }) + '\n',
      );
      fs.appendFileSync(
        codexFile,
        JSON.stringify({ payload: { type: 'function_call_output', call_id: 'c_1', output: 'done' } }) + '\n',
      );

      const p3Claude = await claudeProgressAdapter.readProgress(claudeQuery);
      const p3Codex = await codexProgressAdapter.readProgress(codexQuery);
      assert.notEqual(p3Claude, p1Claude);
      assert.equal(p3Claude?.steps[0]?.status, 'done');
      assert.notEqual(p3Codex, p1Codex);
      assert.equal(p3Codex?.steps[0]?.status, 'done');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('preserves full >64-char shell commands and >48-char search patterns across Antigravity, Codex, and Claude parsers without premature truncation', () => {
    const longCmd =
      'git fetch origin --quiet && git status --short && git log -n 8 --oneline -- packages/bot-adapters/src/runtimes/cli/adapters/antigravity-acp.ts';
    const longPattern =
      'extractThoughtHeadline|normalizeProgressSnapshot|AgentProgressCard|stepInlinePreview';
    assert.ok(longCmd.length > 64);
    assert.ok(longPattern.length > 48);

    const now = new Date();
    const agyProgress = parseAntigravityProgress(
      [
        JSON.stringify({
          type: 'USER_INPUT',
          source: 'USER_EXPLICIT',
          status: 'DONE',
          created_at: now.toISOString(),
          content: makeHeadlessRequest('trg-long-agy', 'bot-1', 'ch-1'),
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          tool_calls: [
            { id: 'c1', name: 'default_api:run_command', arguments: { CommandLine: longCmd } },
            { id: 'c2', name: 'default_api:grep_search', arguments: { Query: longPattern } },
          ],
        }),
      ].join('\n'),
      { cliId: 'antigravity', triggerId: 'trg-long-agy', botId: 'bot-1', channelId: 'ch-1', createdAt: new Date(now.getTime() - 1000) },
    );
    assert.equal(agyProgress?.steps[0]?.label, longCmd);
    assert.equal(agyProgress?.steps[1]?.label, `搜索 ${longPattern}`);

    const codexProgress = parseCodexProgress(
      [
        JSON.stringify({ payload: { type: 'message', role: 'user', content: 'triggerId=trg-long-codex' } }),
        JSON.stringify({
          payload: { type: 'function_call', call_id: 'c1', name: 'exec_command', arguments: JSON.stringify({ cmd: longCmd }) },
        }),
        JSON.stringify({
          payload: { type: 'function_call', call_id: 'c2', name: 'grep', arguments: JSON.stringify({ pattern: longPattern }) },
        }),
      ].join('\n'),
      { cliId: 'codex', triggerId: 'trg-long-codex', botId: 'bot-2', channelId: 'ch-2', createdAt: now },
    );
    assert.equal(codexProgress?.steps[0]?.label, longCmd);
    assert.equal(codexProgress?.steps[1]?.label, `搜索 ${longPattern}`);

    const claudeProgress = parseClaudeProgress(
      [
        JSON.stringify({ message: { role: 'user', content: 'run trg-long-claude' } }),
        JSON.stringify({
          message: {
            role: 'assistant',
            content: [
              { type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: longCmd } },
              { type: 'tool_use', id: 'tu2', name: 'Grep', input: { pattern: longPattern } },
            ],
          },
        }),
      ].join('\n'),
      { cliId: 'claude', triggerId: 'trg-long-claude', botId: 'bot-3', channelId: 'ch-3', createdAt: now },
    );
    assert.equal(claudeProgress?.steps[0]?.label, longCmd);
    assert.equal(claudeProgress?.steps[1]?.label, `搜索 ${longPattern}`);
  });
});
