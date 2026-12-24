import { describe, expect, test } from 'bun:test';
import { PassThrough } from 'node:stream';
import { antigravity } from './adapters/antigravity.js';
import { claude } from './adapters/claude.js';
import { codex } from './adapters/codex.js';
import { createCodexAppSession } from './adapters/codex-app.js';
import { createDshSession } from './adapters/dsh.js';
import { opencode } from './adapters/opencode.js';
import { pi } from './adapters/pi.js';

describe('CLI adapter turn usage extraction', () => {
  test('claude extracts full usage breakdown, cache hit, model, cost, and duration', () => {
    const parsed = claude.parse({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: 'Done.',
      session_id: 'sess-c1',
      duration_ms: 12400,
      num_turns: 4,
      total_cost_usd: 0.042,
      usage: {
        input_tokens: 12000,
        cache_read_input_tokens: 48000,
        cache_creation_input_tokens: 3000,
        output_tokens: 1850,
      },
      modelUsage: {
        'claude-sonnet-4-5-20250929': {
          inputTokens: 63000,
          outputTokens: 1850,
          contextWindow: 200000,
        },
      },
    });
    expect(parsed.result).toBe('Done.');
    expect(parsed.usageMode).toBe('cumulative');
    expect(parsed.usage).toMatchObject({
      v: 1,
      provider: 'anthropic',
      model: 'claude-sonnet-4-5-20250929',
      uncachedInputTokens: 12000,
      cacheReadTokens: 48000,
      cacheWriteTokens: 3000,
      outputTokens: 1850,
      totalTokens: 64850,
      costUsd: 0.042,
      durationMs: 12400,
      llmCalls: 4,
      contextWindowTokens: 200000,
      source: 'cli_stream',
    });
  });

  test('codex parses turn.completed usage with cached_input_tokens subtraction', () => {
    const parsed = codex.parse(
      {
        type: 'turn.completed',
        usage: {
          input_tokens: 50000,
          cached_input_tokens: 35000,
          output_tokens: 1200,
        },
      },
      { model: 'gpt-5.3-codex' },
    );
    expect(parsed.usageMode).toBe('cumulative');
    expect(parsed.usage).toMatchObject({
      provider: 'openai',
      model: 'gpt-5.3-codex',
      uncachedInputTokens: 15000,
      cacheReadTokens: 35000,
      outputTokens: 1200,
      totalTokens: 51200,
    });
  });

  test('pi and opencode parse per-step usage payloads', () => {
    const piEv = pi.parse({
      type: 'message_end',
      message: {
        role: 'assistant',
        provider: 'deepseek-official',
        model: 'deepseek-flash',
        content: [{ type: 'text', text: 'Hello' }],
        usage: {
          input: 21084,
          cacheRead: 62080,
          cacheWrite: 0,
          output: 2769,
          totalTokens: 85933,
          cost: { input: 0.01, output: 0.005, cacheRead: 0.002, cacheWrite: 0, total: 0.017 },
        },
      },
    });
    expect(piEv.usageMode).toBe('step');
    expect(piEv.usage).toMatchObject({
      provider: 'deepseek-official',
      model: 'deepseek-flash',
      uncachedInputTokens: 21084,
      cacheReadTokens: 62080,
      cacheWriteTokens: 0,
      outputTokens: 2769,
      totalTokens: 85933,
      costUsd: 0.017,
    });

    const ocEv = opencode.parse({
      type: 'step_finish',
      sessionID: 'oc-1',
      part: {
        providerID: 'anthropic',
        modelID: 'claude-3-7-sonnet',
        cost: 0.012,
        tokens: { input: 4000, output: 600, reasoning: 200, cache: { read: 8000, write: 500 } },
      },
    });
    expect(ocEv.usageMode).toBe('step');
    expect(ocEv.usage).toMatchObject({
      provider: 'anthropic',
      model: 'claude-3-7-sonnet',
      uncachedInputTokens: 4000,
      cacheReadTokens: 8000,
      cacheWriteTokens: 500,
      outputTokens: 600,
      reasoningTokens: 200,
      totalTokens: 13100,
      costUsd: 0.012,
    });
  });

  test('antigravity parses stats when present and omits usage when absent', () => {
    const withoutStats = antigravity.parse({
      event: 'result',
      result: { conversation_id: 'c-1', status: 'SUCCESS', response: 'OK' },
    });
    expect(withoutStats.usage).toBeUndefined();

    const withStats = antigravity.parse({
      event: 'result',
      result: {
        conversation_id: 'c-2',
        status: 'SUCCESS',
        response: 'Done',
        stats: {
          model: 'gemini-3-pro',
          input_tokens: 30000,
          cached_tokens: 20000,
          output_tokens: 900,
        },
      },
    });
    expect(withStats.usage).toMatchObject({
      provider: 'antigravity',
      model: 'gemini-3-pro',
      uncachedInputTokens: 10000,
      cacheReadTokens: 20000,
      outputTokens: 900,
      totalTokens: 30900,
    });
  });

  test('codex-app computes per-turn delta from thread/tokenUsage/updated', async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const session = createCodexAppSession(
      {
        cliId: 'codex-app',
        workingDir: process.cwd(),
        permissionMode: 'full-access',
        runtime: { model: 'gpt-5.3-codex' },
      },
      stdin,
      stdout,
    );

    let turnCount = 0;
    stdin.on('data', (chunk) => {
      for (const line of chunk.toString('utf8').split('\n')) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          stdout.write(JSON.stringify({ id: msg.id, result: { ok: true } }) + '\n');
        } else if (msg.method === 'thread/start') {
          stdout.write(JSON.stringify({ id: msg.id, result: { threadId: 'thr-1' } }) + '\n');
        } else if (msg.method === 'turn/start') {
          turnCount += 1;
          stdout.write(JSON.stringify({ id: msg.id, result: { turnId: `t-${turnCount}` } }) + '\n');
          if (turnCount === 1) {
            stdout.write(
              JSON.stringify({
                method: 'thread/tokenUsage/updated',
                params: {
                  tokenUsage: {
                    total: { inputTokens: 10000, cachedInputTokens: 4000, outputTokens: 500, totalTokens: 10500 },
                    last: { inputTokens: 10000, cachedInputTokens: 4000, outputTokens: 500, totalTokens: 10500 },
                    modelContextWindow: 200000,
                  },
                },
              }) + '\n',
            );
            stdout.write(
              JSON.stringify({ method: 'item/agentMessage/delta', params: { itemId: 'm1', delta: 'First reply' } }) + '\n',
            );
            stdout.write(JSON.stringify({ method: 'turn/completed', params: { turn: { status: 'completed' } } }) + '\n');
          } else {
            stdout.write(
              JSON.stringify({
                method: 'thread/tokenUsage/updated',
                params: {
                  tokenUsage: {
                    total: { inputTokens: 25000, cachedInputTokens: 16000, outputTokens: 1200, totalTokens: 26200 },
                    last: { inputTokens: 15000, cachedInputTokens: 12000, outputTokens: 700, totalTokens: 15700 },
                    modelContextWindow: 200000,
                  },
                },
              }) + '\n',
            );
            stdout.write(
              JSON.stringify({ method: 'item/agentMessage/delta', params: { itemId: 'm2', delta: 'Second reply' } }) + '\n',
            );
            stdout.write(JSON.stringify({ method: 'turn/completed', params: { turn: { status: 'completed' } } }) + '\n');
          }
        }
      }
    });

    const first = await session.runTurn({
      prompt: 'hi',
      signal: new AbortController().signal,
      progress: () => {},
    });
    expect(first.usage).toMatchObject({
      provider: 'openai',
      model: 'gpt-5.3-codex',
      uncachedInputTokens: 6000,
      cacheReadTokens: 4000,
      outputTokens: 500,
      totalTokens: 10500,
      contextWindowTokens: 200000,
    });

    const second = await session.runTurn({
      prompt: 'next',
      session: 'thr-1',
      signal: new AbortController().signal,
      progress: () => {},
    });
    expect(second.usage).toMatchObject({
      uncachedInputTokens: 3000,
      cacheReadTokens: 12000,
      outputTokens: 700,
      totalTokens: 15700,
    });
    expect(second.usage!.cacheHitRate).toBeCloseTo(12000 / 15000, 4);
    session.close();
  });

  test('dsh accumulates multi-step assistant usage and prefers turn/end cumulative usage', async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const session = createDshSession(
      {
        cliId: 'dsh',
        workingDir: process.cwd(),
        permissionMode: 'full-access',
      },
      stdin,
      stdout,
    );

    stdin.on('data', (chunk) => {
      for (const line of chunk.toString('utf8').split('\n')) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          stdout.write(JSON.stringify({ id: msg.id, result: { ok: true } }) + '\n');
        } else if (msg.method === 'session/prompt') {
          const sid = msg.params.sessionId;
          stdout.write(JSON.stringify({ id: msg.id, result: { ok: true } }) + '\n');
          stdout.write(
            JSON.stringify({
              method: 'session.event',
              params: {
                sessionId: sid,
                event: {
                  type: 'assistant/message',
                  data: {
                    message: {
                      content: [{ type: 'text', text: 'Done via DSH' }],
                      usage: {
                        provider: 'deepseek-official',
                        model: 'deepseek-flash',
                        uncachedInputTokens: 21084,
                        cacheReadTokens: 62080,
                        cacheWriteTokens: 0,
                        outputTokens: 2769,
                        totalTokens: 85933,
                      },
                    },
                  },
                },
              },
            }) + '\n',
          );
          stdout.write(JSON.stringify({ method: 'session.status', params: { sessionId: sid, status: 'idle' } }) + '\n');
        }
      }
    });

    const res = await session.runTurn({
      prompt: 'test',
      signal: new AbortController().signal,
      progress: () => {},
    });
    expect(res.content).toBe('Done via DSH');
    expect(res.usage).toMatchObject({
      provider: 'deepseek-official',
      model: 'deepseek-flash',
      uncachedInputTokens: 21084,
      cacheReadTokens: 62080,
      cacheWriteTokens: 0,
      outputTokens: 2769,
      totalTokens: 85933,
    });
    expect(res.usage!.cacheHitRate).toBeCloseTo(62080 / (21084 + 62080), 4);
    session.close();
  });
});
