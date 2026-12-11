import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { BotTurnRequestedEvent } from '@bubai/chat-client';
import { buildDirectTurnPrompt, directInstructions } from './provider.js';
import { buildHydrationPrompt } from './hydration.js';

function makeEvent(overrides: Partial<BotTurnRequestedEvent> = {}): BotTurnRequestedEvent {
  return {
    eventId: 'evt-1',
    type: 'turn.requested',
    botId: 'direct-antigravity-1',
    externalId: 'direct-antigravity-1',
    turnId: 'turn-1',
    channel: {
      id: 'ch-1',
      name: 'bubai-desktop',
      kind: 'channel',
      topic: 'Tauri v2 desktop architecture',
      replyMode: 'follow_source',
    },
    threadId: 'thread-42',
    triggerMessage: {
      id: 'msg-10',
      senderId: 'u-alice',
      senderName: 'alice',
      content: '@Local AGY Direct D1-D4 落地',
      attachments: [
        {
          id: 'att-1',
          name: 'spec.md',
          mimeType: 'text/markdown',
          size: 128,
          url: 'https://bubai.app/files/spec.md',
        },
      ],
    },
    replyTarget: {
      channelId: 'ch-1',
      threadId: 'thread-42',
      messageId: 'msg-11',
    },
    systemPrompt: 'Always answer in concise Chinese.',
    history: [
      { sender: 'bob', role: 'human', content: '我们先确认 D1 要不要用 sidecar' },
      { sender: 'Local Codex', role: 'agent', content: '建议先用 sidecar 打包 bub CLI' },
      { sender: 'alice', role: 'human', content: '同意，接下来直接推进 D1-D4' },
    ],
    outboundApi: {
      endpoint: 'https://bubai.app/api/bot/messages',
      progressEndpoint: 'https://bubai.app/api/bot/progress',
      botId: 'direct-antigravity-1',
      channelId: 'ch-1',
      threadId: 'thread-42',
      placeholderMessageId: 'msg-11',
    },
    ...overrides,
  };
}

describe('Direct turn prompt parity with Botmux', () => {
  test('first turn includes systemPrompt, bot identity, channel metadata, history boundary instructions, senderName, and structured attachments', () => {
    const prompt = buildDirectTurnPrompt(makeEvent(), 'antigravity', false, ['/tmp/in/spec.md'], false, undefined, undefined, {
      botName: 'Local AGY Direct',
    });

    expect(prompt).toContain('Always answer in concise Chinese.');
    expect(prompt).toContain('当前身份: Local AGY Direct (id=direct-antigravity-1)');
    expect(prompt).toContain('bubai-desktop');
    expect(prompt).toContain('Tauri v2 desktop architecture');
    expect(prompt).toContain('thread-42');
    expect(prompt).toContain('会话历史仅供理解上下文，请根据下面的最新消息回复。');
    // Normal non-bare-mention turn must NOT emit bare-mention follow-up hint
    expect(prompt).not.toContain('当前最新消息仅在呼叫你');
    expect(prompt).toContain('bob');
    expect(prompt).toContain('Local Codex');
    expect(prompt).toContain('建议先用 sidecar 打包 bub CLI');
    expect(prompt).toContain('alice (human, id=u-alice, msg=msg-10)：');
    expect(prompt).toContain('@Local AGY Direct D1-D4 落地');
    expect(prompt).toContain('<attachments>');
    expect(prompt).toContain('/tmp/in/spec.md');
    expect(prompt).toContain('NEVER include file:/// links');
  });

  test('resumed turn still preserves senderName, channel metadata, and latest channel history so multi-user/multi-bot context is never lost', () => {
    const prompt = buildDirectTurnPrompt(makeEvent(), 'antigravity', true);

    // Must NOT drop channel history on resume!
    expect(prompt).toContain('bubai-desktop');
    expect(prompt).toContain('thread-42');
    expect(prompt).toContain('bob');
    expect(prompt).toContain('Local Codex');
    expect(prompt).toContain('建议先用 sidecar 打包 bub CLI');
    expect(prompt).toContain('会话历史仅供理解上下文，请根据下面的最新消息回复。');
    expect(prompt).toContain('alice (human, id=u-alice, msg=msg-10)：');
    expect(prompt).toContain('@Local AGY Direct D1-D4 落地');
    expect(prompt).toContain('<attachments>');
    expect(prompt).toContain('"name":"spec.md"');
    expect(prompt).toContain('"url":"https://bubai.app/files/spec.md"');
    // First-turn-only system prompt / attachment rules should not be duplicated on resume.
    expect(prompt).not.toContain('$BUBAI_OUTPUT_DIR');
  });

  test('omits history instructions when history is empty and keeps senderName intact', () => {
    const prompt = buildDirectTurnPrompt(
      makeEvent({
        history: [],
        threadId: undefined,
        systemPrompt: undefined,
        channel: { id: 'ch-dm', name: 'dm', kind: 'dm', topic: '', replyMode: 'follow_source' },
        triggerMessage: {
          id: 'msg-1',
          senderId: 'u-alice',
          senderName: 'alice',
          content: '你好',
          attachments: [],
        },
      }),
      'grok',
      false,
    );

    expect(prompt).toContain('alice (human, id=u-alice, msg=msg-1)：');
    expect(prompt).toContain('你好');
    expect(prompt).not.toContain('会话历史仅供理解上下文');
    // Grok receives attachment rules via --rules flag, not inline prompt.
    expect(prompt).not.toContain('$BUBAI_OUTPUT_DIR');
  });

  test('tool hydration injects CLI binary, $BUBAI_OUTPUT_DIR contract, and SKILL.md content into direct instructions', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hydration-skill-'));
    const skillFile = path.join(dir, 'SKILL.md');
    fs.writeFileSync(skillFile, '# Dreamina Canvas\nUse `dreamina-canvas image generate` to create images.');
    try {
      const hydration = {
        bin: '/usr/local/bin/dreamina-canvas',
        skills: [skillFile],
        instructions: '你是专职即梦创作助手。',
      };
      const block = buildHydrationPrompt(hydration);
      expect(block).toContain('你是专职即梦创作助手。');
      expect(block).toContain('/usr/local/bin/dreamina-canvas');
      expect(block).toContain('$BUBAI_OUTPUT_DIR');
      expect(block).toContain('dreamina-canvas image generate');

      // directInstructions always appends hydration even when botTokenOnly is false and serverRole is empty
      const merged = directInstructions(undefined, undefined, false, hydration);
      expect(merged).toContain('你是专职即梦创作助手。');
      expect(merged).toContain('$BUBAI_OUTPUT_DIR');

      const prompt = buildDirectTurnPrompt(makeEvent({ systemPrompt: merged }), 'codex', false);
      expect(prompt).toContain('[Agent System Prompt]');
      expect(prompt).toContain('dreamina-canvas image generate');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
