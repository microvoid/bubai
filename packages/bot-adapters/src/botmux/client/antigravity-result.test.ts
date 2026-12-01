import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readAntigravityTurnOutcome } from './antigravity-result.js';

function makeRequest(triggerId: string, placeholderMessageId: string, prompt: string) {
  return [
    '<USER_REQUEST>',
    '<user_message>',
    '<botmux_headless_request>',
    '```json',
    JSON.stringify({
      triggerId,
      source: { type: 'headless', connectorId: 'buzz-botmux' },
      envelope: {
        format: 'json',
        trusted: false,
        payload: {
          message: prompt,
          conversation: {
            channel: { id: 'ch-1' },
            outboundApi: { botId: 'bot-1', channelId: 'ch-1', placeholderMessageId },
          },
        },
      },
      options: { asyncReturnSessionId: true },
    }),
    '```',
    '</botmux_headless_request>',
    '</user_message>',
    '</USER_REQUEST>',
  ].join('\n');
}

describe('Antigravity sealed-turn recovery', () => {
  test('recovers a completed turn sealed by a later USER_INPUT even while the session is busy on the next turn', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sealed-'));
    const convId = '11111111-2222-3333-4444-555555555555';
    const logDir = path.join(root, convId, '.system_generated', 'logs');
    fs.mkdirSync(logDir, { recursive: true });
    const t1 = new Date(Date.now() - 10_000).toISOString();
    const t2 = new Date(Date.now() - 5_000).toISOString();
    const t3 = new Date(Date.now() - 2_000).toISOString();

    const lines = [
      JSON.stringify({
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        status: 'DONE',
        created_at: t1,
        content: makeRequest('trg-1', 'msg-1', 'first question'),
      }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        source: 'MODEL',
        status: 'DONE',
        created_at: t2,
        content: 'First answer ready.',
      }),
      JSON.stringify({
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        status: 'DONE',
        created_at: t3,
        content: makeRequest('trg-2', 'msg-2', 'follow-up still running'),
      }),
    ];
    fs.writeFileSync(path.join(logDir, 'transcript_full.jsonl'), lines.join('\n') + '\n');

    try {
      // Turn 1 is sealed by Turn 2's USER_INPUT -> recovers immediately with requireSealedTurn: true
      const sealed = await readAntigravityTurnOutcome({
        triggerId: 'trg-1',
        channelId: 'ch-1',
        botId: 'bot-1',
        placeholderMessageId: 'msg-1',
        createdAt: new Date(Date.parse(t1) - 1000),
        brainDir: root,
        requireSealedTurn: true,
      });
      expect(sealed).toEqual({ status: 'completed', content: 'First answer ready.' });

      // Turn 2 is NOT sealed -> must NOT return early while session is still busy
      const unsealed = await readAntigravityTurnOutcome({
        triggerId: 'trg-2',
        channelId: 'ch-1',
        botId: 'bot-1',
        placeholderMessageId: 'msg-2',
        createdAt: new Date(Date.parse(t3) - 1000),
        brainDir: root,
        requireSealedTurn: true,
      });
      expect(unsealed).toBeUndefined();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('matches an earlier trigger merged into a multi-trigger USER_INPUT block', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-merged-'));
    const convId = '22222222-3333-4444-5555-666666666666';
    const logDir = path.join(root, convId, '.system_generated', 'logs');
    fs.mkdirSync(logDir, { recursive: true });
    const t1 = new Date(Date.now() - 10_000).toISOString();
    const t2 = new Date(Date.now() - 5_000).toISOString();
    const t3 = new Date(Date.now() - 2_000).toISOString();

    const firstInner = makeRequest('trg-merged-1', 'msg-merged-1', 'first merged question')
      .replace(/^<USER_REQUEST>\n/, '')
      .replace(/\n<\/USER_REQUEST>$/, '');
    const secondInner = makeRequest('trg-merged-2', 'msg-merged-2', 'second merged question')
      .replace(/^<USER_REQUEST>\n/, '')
      .replace(/\n<\/USER_REQUEST>$/, '');
    const mergedContent = `<USER_REQUEST>\n${firstInner}\n${secondInner}\n</USER_REQUEST>`;

    const lines = [
      JSON.stringify({
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        status: 'DONE',
        created_at: t1,
        content: mergedContent,
      }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        source: 'MODEL',
        status: 'DONE',
        created_at: t2,
        content: 'Combined answer for both triggers.',
      }),
      JSON.stringify({
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        status: 'DONE',
        created_at: t3,
        content: makeRequest('trg-next', 'msg-next', 'next turn'),
      }),
    ];
    fs.writeFileSync(path.join(logDir, 'transcript_full.jsonl'), lines.join('\n') + '\n');

    try {
      const recovered = await readAntigravityTurnOutcome({
        triggerId: 'trg-merged-1',
        channelId: 'ch-1',
        botId: 'bot-1',
        placeholderMessageId: 'msg-merged-1',
        createdAt: new Date(Date.parse(t1) - 1000),
        brainDir: root,
        requireSealedTurn: true,
      });
      expect(recovered).toEqual({ status: 'completed', content: 'Combined answer for both triggers.' });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
