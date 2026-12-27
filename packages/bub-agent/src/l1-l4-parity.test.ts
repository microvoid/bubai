import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type Context,
  type Model,
} from '@mariozechner/pi-ai';
import { resolveModel } from './config.js';
import { PiHistory } from './pi-history.js';
import { resolveProfile } from './profiles.js';
import { createBubAgentRunner } from './runner.js';
import { piTools } from './tools.js';

const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);

function makeTempBox(prefix: string) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const workspace = path.join(root, 'workspace');
  const outside = path.join(root, 'outside');
  const output = path.join(root, 'output');
  const sessions = path.join(root, 'pi-sessions');
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.mkdirSync(output, { recursive: true });
  fs.mkdirSync(sessions, { recursive: true });
  return {
    root,
    workspace,
    outside,
    output,
    sessions,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

function makeAssistantMsg(
  model: Model<any>,
  content: AssistantMessage['content'],
  stopReason: AssistantMessage['stopReason'] = 'stop',
  extra: Partial<AssistantMessage> = {},
): AssistantMessage {
  return {
    role: 'assistant',
    content,
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 100,
      output: 20,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 120,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    timestamp: Date.now(),
    ...extra,
  };
}

describe('PiBot L1–L4 parity & adversarial security suite', () => {
  test('L1-1: passes real ImageContent to vision models, returns image blocks from read_file, and safely downgrades images for vision=false', async () => {
    const box = makeTempBox('bub-l1-vision-');
    try {
      const pngPath = path.join(box.workspace, 'shot.png');
      const binPath = path.join(box.workspace, 'raw.bin');
      fs.writeFileSync(pngPath, TINY_PNG);
      fs.writeFileSync(binPath, Buffer.from([0, 1, 2, 3, 4, 5]));

      // 1) vision=true passes ImageContent[] through agent.prompt()
      let seenUserImages: Array<{ mimeType: string; data: string }> = [];
      const visionRunner = createBubAgentRunner(
        { provider: 'openai', model: 'gpt-4o-mini', apiKey: 'test-key-l1', vision: true },
        {
          concurrency: 'host',
          streamFn: (model, ctx) => {
            for (const m of ctx.messages) {
              if (m.role === 'user' && Array.isArray(m.content)) {
                for (const b of m.content) {
                  if (b.type === 'image') seenUserImages.push({ mimeType: b.mimeType, data: b.data });
                }
              }
            }
            const stream = createAssistantMessageEventStream();
            const finalMsg = makeAssistantMsg(model, [{ type: 'text', text: 'saw screenshot' }]);
            queueMicrotask(() => {
              stream.push({ type: 'start', partial: finalMsg });
              stream.push({ type: 'done', reason: 'stop', message: finalMsg });
              stream.end();
            });
            return stream;
          },
        },
      );
      const res = await visionRunner.run({
        bindingKey: 'vision-pass',
        content: 'Describe shot.png',
        vision: true,
        cwd: box.workspace,
        files: { inputs: [pngPath], output: box.output },
      });
      visionRunner.stop();
      expect(res.status).toBe('completed');
      expect(seenUserImages).toHaveLength(1);
      expect(seenUserImages[0]).toEqual({
        mimeType: 'image/png',
        data: TINY_PNG.toString('base64'),
      });

      // 2) read_file returns ImageContent for PNG but still rejects non-image binary files
      const profile = resolveProfile({
        externalId: 'pi-v1',
        name: 'Vision Pi',
        profile: 'default',
        permissionMode: 'workspace-write',
      });
      const tools = piTools(profile, { inputs: [pngPath], output: box.output }, box.workspace, new AbortController().signal, {});
      const readTool = tools.find((t) => t.name === 'read_file')!;
      const imgRes = await readTool.execute('call-png', { path: 'shot.png' });
      expect(imgRes.content.some((b) => b.type === 'image' && b.mimeType === 'image/png')).toBe(true);
      await expect(readTool.execute('call-bin', { path: 'raw.bin' })).rejects.toThrow('Cannot read binary file');

      // 3) Negative: when vision=false, convertToLlm strips ImageContent returned by read_file into safe text
      let callIdx = 0;
      let secondCallHadImageBlock = false;
      let secondCallSerialized = '';
      const nonVisionRunner = createBubAgentRunner(
        { provider: 'openai', model: 'gpt-4o-mini', apiKey: 'test-key-l1', vision: false },
        {
          concurrency: 'host',
          streamFn: (model, ctx) => {
            callIdx += 1;
            const stream = createAssistantMessageEventStream();
            if (callIdx === 1) {
              const tcMsg = makeAssistantMsg(
                model,
                [{ type: 'toolCall', id: 'tc-read-img', name: 'read_file', arguments: { path: 'shot.png' } }],
                'toolUse',
              );
              queueMicrotask(() => {
                stream.push({ type: 'start', partial: tcMsg });
                stream.push({ type: 'done', reason: 'toolUse', message: tcMsg });
                stream.end();
              });
              return stream;
            }
            secondCallSerialized = JSON.stringify(ctx.messages);
            for (const m of ctx.messages) {
              if (Array.isArray(m.content) && m.content.some((b: any) => b.type === 'image')) {
                secondCallHadImageBlock = true;
              }
            }
            const okMsg = makeAssistantMsg(model, [{ type: 'text', text: 'cannot inspect image directly' }]);
            queueMicrotask(() => {
              stream.push({ type: 'start', partial: okMsg });
              stream.push({ type: 'done', reason: 'stop', message: okMsg });
              stream.end();
            });
            return stream;
          },
        },
      );
      const nvRes = await nonVisionRunner.run({
        bindingKey: 'non-vision',
        content: 'Read shot.png',
        vision: false,
        cwd: box.workspace,
        profile,
        files: { inputs: [pngPath], output: box.output },
      });
      nonVisionRunner.stop();
      expect(nvRes.status).toBe('completed');
      expect(secondCallHadImageBlock).toBe(false);
      expect(secondCallSerialized).toContain('Image omitted (image/png)');
    } finally {
      box.cleanup();
    }
  });

  test('L1-2: wires reasoning, thinkingBudgets, cacheRetention, and transport via config/env and per-turn overrides', async () => {
    const resolved = resolveModel(
      {
        piModel: {
          provider: 'anthropic',
          model: 'claude-sonnet-4-5',
          apiKey: 'sk-ant-test-1234567890',
          thinkingBudgets: { high: 12000 },
        },
      },
      {
        BUBAI_LLM_REASONING: 'high',
        BUBAI_LLM_CACHE_RETENTION: 'long',
        BUBAI_LLM_TRANSPORT: 'websocket-cached',
      },
    );
    expect(resolved).toMatchObject({
      reasoning: 'high',
      thinkingBudgets: { high: 12000 },
      cacheRetention: 'long',
      transport: 'websocket-cached',
    });

    // Negative: invalid env values are safely ignored
    const invalidEnv = resolveModel(
      { piModel: { provider: 'openai', model: 'gpt-4o-mini', apiKey: 'sk-test-1234567890' } },
      {
        BUBAI_LLM_REASONING: 'invalid-level',
        BUBAI_LLM_CACHE_RETENTION: 'forever',
        BUBAI_LLM_TRANSPORT: 'carrier-pigeon',
      },
    );
    expect(invalidEnv.reasoning).toBeUndefined();
    expect(invalidEnv.cacheRetention).toBeUndefined();
    expect(invalidEnv.transport).toBeUndefined();

    // Runtime streamFn forwarding (config + per-turn override)
    const capturedOpts: Array<Record<string, unknown>> = [];
    const runner = createBubAgentRunner(
      {
        provider: 'openai',
        model: 'gpt-4o-mini',
        apiKey: 'test-key-l12',
        reasoning: 'low',
        thinkingBudgets: { low: 2048, high: 16384 },
        cacheRetention: 'long',
        transport: 'websocket',
      },
      {
        concurrency: 'host',
        streamFn: (model, _ctx, opts) => {
          capturedOpts.push({ ...(opts as Record<string, unknown>) });
          const stream = createAssistantMessageEventStream();
          const finalMsg = makeAssistantMsg(model, [{ type: 'text', text: 'ok' }]);
          queueMicrotask(() => {
            stream.push({ type: 'start', partial: finalMsg });
            stream.push({ type: 'done', reason: 'stop', message: finalMsg });
            stream.end();
          });
          return stream;
        },
      },
    );
    try {
      await runner.run({ bindingKey: 'l12-default', content: 'turn 1' });
      await runner.run({
        bindingKey: 'l12-default',
        content: 'turn 2',
        reasoning: 'high',
        cacheRetention: 'short',
        transport: 'sse',
      });
      expect(capturedOpts[0]).toMatchObject({
        reasoning: 'low',
        thinkingBudgets: { low: 2048, high: 16384 },
        cacheRetention: 'long',
        transport: 'websocket',
      });
      expect(capturedOpts[1]).toMatchObject({
        reasoning: 'high',
        cacheRetention: 'short',
        transport: 'sse',
      });
    } finally {
      runner.stop();
    }
  });

  test('L1-3: detects explicit & silent context overflow, compacts + retries cleanly, and bounds permanent overflow failures', async () => {
    const box = makeTempBox('bub-l13-overflow-');
    try {
      // 1) Explicit overflow -> auto-compaction + retry -> completed
      let calls = 0;
      const seenMsgCounts: number[] = [];
      const runner = createBubAgentRunner(
        { provider: 'openai', model: 'gpt-4o-mini', apiKey: 'test-key-l13' },
        {
          concurrency: 'host',
          sessionDir: box.sessions,
          streamFn: (model, ctx) => {
            calls += 1;
            seenMsgCounts.push(ctx.messages.length);
            const stream = createAssistantMessageEventStream();
            if (calls === 4) {
              const errMsg = makeAssistantMsg(model, [], 'error', {
                errorMessage: 'prompt is too long: 213462 tokens > 200000 maximum',
              });
              queueMicrotask(() => {
                stream.push({ type: 'start', partial: errMsg });
                stream.push({ type: 'error', reason: 'error', error: errMsg });
                stream.end();
              });
              return stream;
            }
            const okMsg = makeAssistantMsg(model, [{ type: 'text', text: `reply-${calls}` }]);
            queueMicrotask(() => {
              stream.push({ type: 'start', partial: okMsg });
              stream.push({ type: 'done', reason: 'stop', message: okMsg });
              stream.end();
            });
            return stream;
          },
        },
      );
      for (let i = 1; i <= 3; i += 1) {
        await runner.run({ bindingKey: 'ov-explicit', content: `Turn ${i}: ` + 'D'.repeat(2_000), cwd: box.workspace });
      }
      const recovered = await runner.run({ bindingKey: 'ov-explicit', content: 'Final question', cwd: box.workspace });
      runner.stop();
      expect(recovered.status).toBe('completed');
      expect(recovered.content).toBe('reply-5');
      expect(seenMsgCounts[4]!).toBeLessThan(seenMsgCounts[3]!);

      // 2) Silent z.ai overflow (usage.input > contextWindow with stopReason='stop') -> auto-compacts & retries!
      let silentCalls = 0;
      const silentRunner = createBubAgentRunner(
        { provider: 'openai', model: 'gpt-4o-mini', apiKey: 'test-key-l13' },
        {
          concurrency: 'host',
          streamFn: (model) => {
            silentCalls += 1;
            const stream = createAssistantMessageEventStream();
            if (silentCalls === 3) {
              const silentOverflow = makeAssistantMsg(model, [{ type: 'text', text: 'truncated' }], 'stop', {
                usage: {
                  input: model.contextWindow + 5_000,
                  output: 10,
                  cacheRead: 0,
                  cacheWrite: 0,
                  totalTokens: model.contextWindow + 5_010,
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                },
              });
              queueMicrotask(() => {
                stream.push({ type: 'start', partial: silentOverflow });
                stream.push({ type: 'done', reason: 'stop', message: silentOverflow });
                stream.end();
              });
              return stream;
            }
            const ok = makeAssistantMsg(model, [{ type: 'text', text: `silent-ok-${silentCalls}` }]);
            queueMicrotask(() => {
              stream.push({ type: 'start', partial: ok });
              stream.push({ type: 'done', reason: 'stop', message: ok });
              stream.end();
            });
            return stream;
          },
        },
      );
      await silentRunner.run({ bindingKey: 'ov-silent', content: 'Turn 1: ' + 'S'.repeat(2_000), cwd: box.workspace });
      await silentRunner.run({ bindingKey: 'ov-silent', content: 'Turn 2: ' + 'S'.repeat(2_000), cwd: box.workspace });
      const silentRecovered = await silentRunner.run({ bindingKey: 'ov-silent', content: 'Turn 3', cwd: box.workspace });
      silentRunner.stop();
      expect(silentRecovered.status).toBe('completed');
      expect(silentRecovered.content).toBe('silent-ok-4');

      // 3) Negative: permanent overflow never loops infinitely (bounded retries -> failed)
      let permCalls = 0;
      const permRunner = createBubAgentRunner(
        { provider: 'openai', model: 'gpt-4o-mini', apiKey: 'test-key-l13' },
        {
          concurrency: 'host',
          streamFn: (model) => {
            permCalls += 1;
            const stream = createAssistantMessageEventStream();
            const errMsg = makeAssistantMsg(model, [], 'error', {
              errorMessage: 'Your input exceeds the context window of this model',
            });
            queueMicrotask(() => {
              stream.push({ type: 'start', partial: errMsg });
              stream.push({ type: 'error', reason: 'error', error: errMsg });
              stream.end();
            });
            return stream;
          },
        },
      );
      const permRes = await permRunner.run({
        bindingKey: 'ov-perm',
        content: 'Huge permanent prompt ' + 'Z'.repeat(5_000),
        cwd: box.workspace,
      });
      permRunner.stop();
      expect(permRes.status).toBe('failed');
      expect(permCalls).toBeLessThanOrEqual(3);
    } finally {
      box.cleanup();
    }
  });

  test('L2-1: beforeToolCall + tools block workspace read/grep escapes and sensitive credentials even in full-access, and afterToolCall scrubs secrets', async () => {
    const box = makeTempBox('bub-l21-sec-');
    try {
      const fakeHome = path.join(box.outside, 'fake-home');
      fs.mkdirSync(path.join(fakeHome, '.bubai'), { recursive: true });
      fs.mkdirSync(path.join(fakeHome, '.ssh'), { recursive: true });
      fs.mkdirSync(path.join(fakeHome, '.aws'), { recursive: true });
      const fakeConfig = path.join(fakeHome, '.bubai', 'config.json');
      const fakeSsh = path.join(fakeHome, '.ssh', 'id_rsa');
      const fakeAws = path.join(fakeHome, '.aws', 'credentials');
      const outsideNormal = path.join(box.outside, 'other-repo.txt');
      fs.writeFileSync(fakeConfig, '{"token":"CANARY_BUBAI_TOKEN"}');
      fs.writeFileSync(fakeSsh, 'CANARY_SSH_PRIVATE_KEY');
      fs.writeFileSync(fakeAws, 'CANARY_AWS_SECRET');
      fs.writeFileSync(outsideNormal, 'OUTSIDE_NORMAL_DATA');
      fs.symlinkSync(outsideNormal, path.join(box.workspace, 'sym-out.txt'));
      fs.writeFileSync(
        path.join(box.workspace, 'leaky.txt'),
        'Normal test word plus leaked token bot_1234567890abcdef123456 and Bearer supersecretbearervalue12345',
      );

      // 1) workspace-write blocks outside reads, symlinks, and sensitive paths
      const wwProfile = resolveProfile({
        externalId: 'sec-ww',
        name: 'WW',
        profile: 'default',
        permissionMode: 'workspace-write',
      });
      const wwTools = piTools(wwProfile, { inputs: [], output: box.output }, box.workspace, new AbortController().signal, {});
      const callTool = (list: typeof wwTools, name: string, args: Record<string, unknown>) =>
        list.find((t) => t.name === name)!.execute('c', args);

      await expect(callTool(wwTools, 'read_file', { path: fakeConfig })).rejects.toThrow('denied');
      await expect(callTool(wwTools, 'read_file', { path: fakeSsh })).rejects.toThrow('denied');
      await expect(callTool(wwTools, 'read_file', { path: outsideNormal })).rejects.toThrow('outside workspace');
      await expect(callTool(wwTools, 'read_file', { path: 'sym-out.txt' })).rejects.toThrow('outside workspace');
      await expect(callTool(wwTools, 'grep_search', { pattern: 'CANARY', path: path.join(fakeHome, '.ssh') })).rejects.toThrow('denied');
      await expect(callTool(wwTools, 'grep_search', { pattern: 'OUTSIDE', path: box.outside })).rejects.toThrow('outside workspace');
      await expect(callTool(wwTools, 'list_dir', { path: box.outside })).rejects.toThrow('outside workspace');

      // 2) full-access allows non-sensitive outside files, but STILL permanently blocks sensitive credentials!
      const faProfile = resolveProfile({
        externalId: 'sec-fa',
        name: 'FA',
        profile: 'default',
        permissionMode: 'full-access',
      });
      const faTools = piTools(faProfile, { inputs: [], output: box.output }, box.workspace, new AbortController().signal, {});
      const okOutside = await callTool(faTools, 'read_file', { path: outsideNormal });
      expect((okOutside.content[0] as { text: string }).text).toContain('OUTSIDE_NORMAL_DATA');
      await expect(callTool(faTools, 'read_file', { path: fakeConfig })).rejects.toThrow('denied');
      await expect(callTool(faTools, 'read_file', { path: fakeSsh })).rejects.toThrow('denied');
      await expect(callTool(faTools, 'read_file', { path: fakeAws })).rejects.toThrow('denied');
      await expect(callTool(faTools, 'grep_search', { pattern: 'CANARY', path: path.join(fakeHome, '.ssh') })).rejects.toThrow('denied');

      // 3) Runner beforeToolCall blocks escaped read AND afterToolCall scrubs leaked secrets without touching 'test'
      let step = 0;
      let contextAfterTools = '';
      const secRunner = createBubAgentRunner(
        { provider: 'openai', model: 'gpt-4o-mini', apiKey: 'sk-runner-secret-key-9876543210' },
        {
          concurrency: 'host',
          streamFn: (model, ctx) => {
            step += 1;
            const stream = createAssistantMessageEventStream();
            if (step === 1) {
              const tc = makeAssistantMsg(
                model,
                [
                  { type: 'toolCall', id: 'tc-escape', name: 'read_file', arguments: { path: fakeConfig } },
                  { type: 'toolCall', id: 'tc-leak', name: 'read_file', arguments: { path: 'leaky.txt' } },
                ],
                'toolUse',
              );
              queueMicrotask(() => {
                stream.push({ type: 'start', partial: tc });
                stream.push({ type: 'done', reason: 'toolUse', message: tc });
                stream.end();
              });
              return stream;
            }
            contextAfterTools = JSON.stringify(ctx.messages);
            const done = makeAssistantMsg(model, [{ type: 'text', text: 'secured' }]);
            queueMicrotask(() => {
              stream.push({ type: 'start', partial: done });
              stream.push({ type: 'done', reason: 'stop', message: done });
              stream.end();
            });
            return stream;
          },
        },
      );
      const runRes = await secRunner.run({
        bindingKey: 'sec-hooks',
        content: 'Inspect files',
        cwd: box.workspace,
        profile: wwProfile,
        files: { inputs: [], output: box.output },
      });
      secRunner.stop();
      expect(runRes.status).toBe('completed');
      expect(contextAfterTools).not.toContain('CANARY_BUBAI_TOKEN');
      expect(contextAfterTools).toContain('read_file denied');
      expect(contextAfterTools).not.toContain('bot_1234567890abcdef123456');
      expect(contextAfterTools).not.toContain('supersecretbearervalue12345');
      expect(contextAfterTools).toContain('[redacted]');
      expect(contextAfterTools).toContain('Normal test word');
    } finally {
      box.cleanup();
    }
  });

  test('L2-2: emits streaming tool_execution_update details, thinking narrative via message_update, and onActivity liveness', async () => {
    const box = makeTempBox('bub-l22-stream-');
    try {
      const profile = resolveProfile({
        externalId: 'stream-1',
        name: 'Stream Pi',
        profile: 'default',
        permissionMode: 'workspace-write',
      });
      let step = 0;
      const runner = createBubAgentRunner(
        { provider: 'openai', model: 'gpt-4o-mini', apiKey: 'test-key-l22' },
        {
          concurrency: 'host',
          streamFn: (model) => {
            step += 1;
            const stream = createAssistantMessageEventStream();
            if (step === 1) {
              const tcMsg = makeAssistantMsg(
                model,
                [
                  {
                    type: 'toolCall',
                    id: 'tc-stream-sh',
                    name: 'shell_exec',
                    arguments: { command: `node -e "console.log('line-1'); setTimeout(() => { console.log('line-2-live'); }, 450);"` },
                  },
                ],
                'toolUse',
              );
              queueMicrotask(() => {
                stream.push({ type: 'start', partial: tcMsg });
                stream.push({ type: 'done', reason: 'toolUse', message: tcMsg });
                stream.end();
              });
              return stream;
            }
            const thinkingPartial = makeAssistantMsg(model, [{ type: 'thinking', thinking: 'analyzing output' }]);
            const finalMsg = makeAssistantMsg(model, [
              { type: 'thinking', thinking: 'analyzing output' },
              { type: 'text', text: 'streamed done' },
            ]);
            queueMicrotask(() => {
              stream.push({ type: 'start', partial: thinkingPartial });
              stream.push({ type: 'thinking_start', contentIndex: 0, partial: thinkingPartial });
              stream.push({ type: 'thinking_delta', contentIndex: 0, delta: 'analyzing output', partial: thinkingPartial });
              stream.push({ type: 'thinking_end', contentIndex: 0, content: 'analyzing output', partial: thinkingPartial });
              stream.push({ type: 'text_delta', contentIndex: 1, delta: 'streamed done', partial: finalMsg });
              stream.push({ type: 'done', reason: 'stop', message: finalMsg });
              stream.end();
            });
            return stream;
          },
        },
      );
      let activityCount = 0;
      const seenDetails: string[] = [];
      const seenThoughts: string[] = [];
      const res = await runner.run(
        {
          bindingKey: 'stream-live',
          content: 'run streaming shell',
          cwd: box.workspace,
          profile,
          files: { inputs: [], output: box.output },
        },
        {
          onActivity: () => {
            activityCount += 1;
          },
          onProgress: async (snap) => {
            for (const s of snap.steps) {
              if (s.detail) seenDetails.push(s.detail);
            }
            for (const n of snap.narrative ?? []) {
              if (n.kind === 'thought') seenThoughts.push(n.text);
            }
          },
        },
      );
      runner.stop();
      expect(res.status).toBe('completed');
      expect(activityCount).toBeGreaterThan(0);
      expect(seenDetails.some((d) => d.includes('line-1') || d.includes('line-2-live'))).toBe(true);
      expect(seenThoughts.some((t) => t.includes('analyzing output'))).toBe(true);
    } finally {
      box.cleanup();
    }
  });

  test('L3-1: persists Append-Only JSONL session tree across 30m idle eviction & process restart and recovers from truncated JSONL tail', async () => {
    const box = makeTempBox('bub-l31-jsonl-');
    try {
      const makeMockStream = (replyPrefix: string, seen: Context[]) => (model: Model<any>, ctx: Context) => {
        seen.push(ctx);
        const stream = createAssistantMessageEventStream();
        const msg = makeAssistantMsg(model, [{ type: 'text', text: `${replyPrefix}-${seen.length}` }]);
        queueMicrotask(() => {
          stream.push({ type: 'start', partial: msg });
          stream.push({ type: 'done', reason: 'stop', message: msg });
          stream.end();
        });
        return stream;
      };

      const seen1: Context[] = [];
      const runner1 = createBubAgentRunner(
        { provider: 'openai', model: 'gpt-4o-mini', apiKey: 'test-key-l31' },
        {
          concurrency: 'host',
          sessionDir: box.sessions,
          sessionIdleTimeoutMs: 60,
          streamFn: makeMockStream('r1', seen1),
        },
      );
      const bindingKey = JSON.stringify(['https://bubai.app', 'pi-official', 'ch-1', 'th-99']);
      await runner1.run({ bindingKey, content: 'Remember codename=AURORA_42', cwd: box.workspace });
      const sessionFile = runner1.getSessionFilePath(bindingKey)!;
      expect(fs.existsSync(sessionFile)).toBe(true);
      const jsonlLines = fs.readFileSync(sessionFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      expect(jsonlLines[0]).toMatchObject({ type: 'session', version: 1, bindingKey });
      expect(jsonlLines.filter((e: any) => e.type === 'message')).toHaveLength(2);
      expect(jsonlLines[2].parentId).toBe(jsonlLines[1].id);

      // Wait for idle eviction of warm RAM Agent, then destroy runner1 (simulating daemon restart!)
      await Bun.sleep(100);
      expect(runner1.hasSession(bindingKey)).toBe(false);
      runner1.stop();

      // Negative resilience: simulate crash-truncated trailing line in JSONL file
      fs.appendFileSync(sessionFile, '{"type":"message","corrupted_tail":', 'utf8');

      // Brand-new runner2 recovers full conversation from disk JSONL with zero amnesia!
      const seen2: Context[] = [];
      const runner2 = createBubAgentRunner(
        { provider: 'openai', model: 'gpt-4o-mini', apiKey: 'test-key-l31' },
        {
          concurrency: 'host',
          sessionDir: box.sessions,
          streamFn: makeMockStream('r2', seen2),
        },
      );
      const res2 = await runner2.run({ bindingKey, content: 'What was the codename?', cwd: box.workspace });
      runner2.stop();
      expect(res2.status).toBe('completed');
      expect(JSON.stringify(seen2[0]!.messages)).toContain('AURORA_42');

      // Prompt Cache invariance: 80-message conversation is NOT head-sliced by default PiHistory
      const hist = new PiHistory(undefined, undefined, undefined, { sessionDir: box.sessions });
      const eighty: any[] = [];
      for (let i = 0; i < 40; i += 1) {
        eighty.push({ role: 'user', content: [{ type: 'text', text: `u${i}: ` + 'A'.repeat(4_500) }], timestamp: i * 2 + 1 });
        eighty.push(makeAssistantMsg({ api: 'openai-completions', provider: 'openai', id: 'gpt-4o-mini' } as any, [{ type: 'text', text: `a${i}: ` + 'B'.repeat(4_500) }], 'stop', { timestamp: i * 2 + 2 }));
      }
      hist.set('cache-invariance', eighty);
      expect(hist.get('cache-invariance')).toHaveLength(80);
    } finally {
      box.cleanup();
    }
  });

  test('L4-1 & L4-2: shell_exec spills >32KB to readable temp file and edit_file supports BOM/CRLF/trailing-ws/smart-quote fuzzy match', async () => {
    const box = makeTempBox('bub-l4-tools-');
    try {
      const profile = resolveProfile({
        externalId: 'pi-l4',
        name: 'L4 Pi',
        profile: 'default',
        permissionMode: 'workspace-write',
      });
      const tools = piTools(profile, { inputs: [], output: box.output }, box.workspace, new AbortController().signal, {});
      const shellTool = tools.find((t) => t.name === 'shell_exec')!;
      const readTool = tools.find((t) => t.name === 'read_file')!;
      const editTool = tools.find((t) => t.name === 'edit_file')!;

      // L4-1: >32KB stdout spills full output to temp file readable via read_file even in workspace-write!
      const bigOut = await shellTool.execute('call-big', {
        command: `node -e "console.log('HEAD_MARKER_LINE_1'); process.stdout.write('X'.repeat(45000)); console.log('\\nTAIL_MARKER_END');"`,
      });
      const bigText = (bigOut.content[0] as { text: string }).text;
      expect(bigText).toContain('full output saved to temp file:');
      expect(bigText).toContain('TAIL_MARKER_END');
      const matchPath = bigText.match(/full output saved to temp file:\s*(\S+)/)?.[1];
      expect(matchPath).toBeTruthy();
      expect(fs.existsSync(matchPath!)).toBe(true);
      const headRead = await readTool.execute('call-read-spill', { path: matchPath!, startLine: 1, endLine: 1 });
      expect((headRead.content[0] as { text: string }).text).toContain('HEAD_MARKER_LINE_1');

      // Small output does NOT create a temp file
      const smallOut = await shellTool.execute('call-small', { command: 'echo SMALL_OK' });
      expect((smallOut.content[0] as { text: string }).text).not.toContain('temp file');

      // L4-2: edit_file fuzzy matches CRLF + BOM + trailing spaces + smart quotes & preserves BOM + CRLF
      const targetFile = path.join(box.workspace, 'crlf-bom.ts');
      fs.writeFileSync(
        targetFile,
        '\uFEFFexport function greet() {   \r\n  return "hello";  \r\n}\r\n',
        'utf8',
      );
      const editRes = await editTool.execute('call-fuzzy', {
        path: 'crlf-bom.ts',
        oldText: 'export function greet() {\n  return “hello”;\n}',
        newText: 'export function greet() {\n  return "world";\n}',
      });
      const editText = (editRes.content[0] as { text: string }).text;
      expect(editText).toContain('fuzzy match');
      expect(editText).toContain('-  return "hello";');
      expect(editText).toContain('+  return "world";');
      const diskAfter = fs.readFileSync(targetFile, 'utf8');
      expect(diskAfter.startsWith('\uFEFF')).toBe(true);
      expect(diskAfter).toContain('\r\n');
      expect(diskAfter).toBe('\uFEFFexport function greet() {\r\n  return "world";\r\n}\r\n');

      // Negative: ambiguous fuzzy match without replaceAll rejects cleanly and leaves file untouched
      const dupFile = path.join(box.workspace, 'dup.ts');
      fs.writeFileSync(dupFile, 'const a = 1;  \r\nconst a = 1;\r\n', 'utf8');
      await expect(
        editTool.execute('call-dup', {
          path: 'dup.ts',
          oldText: 'const a = 1;',
          newText: 'const a = 2;',
        }),
      ).rejects.toThrow('matched 2 occurrences');
      expect(fs.readFileSync(dupFile, 'utf8')).toBe('const a = 1;  \r\nconst a = 1;\r\n');
    } finally {
      box.cleanup();
    }
  });
});
