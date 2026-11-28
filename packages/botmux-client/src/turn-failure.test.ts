import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { describeBotmuxTurnFailure, formatLegacyBotmuxTurnFailure } from './turn-failure.js';
import type { TriggerResponse } from './trigger-types.js';

const genericFailure = 'Codex 未能完成这次任务，暂时没有更具体的错误信息。';
const quotaFailure = 'Codex 使用额度已用完。请在额度重置后重试，或换一个可用的 Agent。';
const genericRaw = 'worker reported terminal failure: codex_app_turn_failed';
const quotaRaw = 'worker reported terminal failure: usage_limit_exceeded';

const request = {
  triggerId: 'trg_e6e35462-4665-45e6-9ab8-07112cc54672',
  botId: 'local_codex',
  channelId: '68bb6063-2b2b-4410-8ed7-023f2c47f062',
  placeholderMessageId: '050e428a-75b5-4ba9-b24b-76e694594075',
};
const codexFailure: TriggerResponse = {
  ok: true,
  state: 'failed',
  triggerId: request.triggerId,
  errorCode: 'trigger_failed',
  terminalErrorCode: 'codex_app_turn_failed',
  error: genericRaw,
};

function botmuxInput(fields: Partial<typeof request> = {}): string {
  const { triggerId, botId, channelId, placeholderMessageId } = { ...request, ...fields };
  const envelope = {
    triggerId,
    source: { type: 'headless', connectorId: 'buzz-botmux' },
    envelope: {
      format: 'json',
      trusted: false,
      payload: {
        conversation: {
          channel: { id: channelId },
          outboundApi: { channelId, botId, placeholderMessageId },
        },
      },
    },
    options: { asyncReturnSessionId: true },
  };
  return [
    '<botmux_reminder>Return the final reply to the caller.</botmux_reminder>',
    '',
    '<user_message>',
    'Review the default startup mode.',
    '<botmux_headless_request>',
    '```json',
    JSON.stringify(envelope),
    '```',
    '</botmux_headless_request>',
    '</user_message>',
  ].join('\n');
}

function turnEvents(turnId: string, content: string, errorCode?: string) {
  return [
    { type: 'task_started', turn_id: turnId },
    {
      type: 'item_completed',
      turn_id: turnId,
      item: { type: 'UserMessage', id: `${turnId}-input`, content: [{ type: 'text', text: content, text_elements: [] }] },
    },
    {
      type: 'task_complete',
      turn_id: turnId,
      last_agent_message: null,
      error: errorCode ? { codex_error_info: errorCode, message: 'Provider failure.' } : null,
    },
  ];
}

async function writeRollout(t: TestContext, events: ReturnType<typeof turnEvents>) {
  const root = await mkdtemp(join(tmpdir(), 'bubai-turn-failure-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const createdAt = new Date(Date.now() - 10_000);
  const lines = events.map((payload, index) => JSON.stringify({
    type: 'event_msg',
    timestamp: new Date(createdAt.getTime() + (index + 1) * 100).toISOString(),
    payload,
  }));
  await writeFile(join(root, 'rollout-2026-11-29T02-15-00-184e6c98-972e-48cc-972b-535894630bf4.jsonl'),
    `${lines.join('\n')}\n`);
  return { ...request, createdAt, roots: { codex: root } };
}

describe('Botmux turn failure copy', () => {
  it('uses an explicit quota error without requiring local logs', async () => {
    assert.equal(await describeBotmuxTurnFailure({
      ...codexFailure,
      terminalErrorCode: 'usage_limit_exceeded',
      error: undefined,
    }), quotaFailure);
    assert.equal(await describeBotmuxTurnFailure(codexFailure), genericFailure);
  });

  it('identifies the quota error for the same native and Botmux turn', async (t) => {
    const turn = await writeRollout(t, turnEvents('native-target', botmuxInput(), 'usage_limit_exceeded'));
    assert.equal(await describeBotmuxTurnFailure(codexFailure, turn), quotaFailure);
  });

  it('does not use an error from a mismatched Bubai placeholder', async (t) => {
    const input = botmuxInput({ placeholderMessageId: '20e4faba-1325-4527-a400-8b5b97c1888d' });
    const turn = await writeRollout(t, turnEvents('native-target', input, 'usage_limit_exceeded'));
    assert.equal(await describeBotmuxTurnFailure(codexFailure, turn), genericFailure);
  });

  it('does not let a neighboring quota failure replace the matching turn’s error', async (t) => {
    const earlier = turnEvents('native-earlier', botmuxInput({ triggerId: 'trg_earlier' }), 'usage_limit_exceeded');
    const target = turnEvents('native-target', botmuxInput(), 'server_overloaded');
    const later = turnEvents('native-later', botmuxInput({ triggerId: 'trg_later' }), 'usage_limit_exceeded');
    const turn = await writeRollout(t, [...earlier, ...target, ...later]);
    assert.equal(await describeBotmuxTurnFailure(codexFailure, turn), genericFailure);
  });

  it('does not infer a quota error from an unwrapped mention of the trigger', async (t) => {
    const turn = await writeRollout(t, turnEvents('native-target', `Please inspect ${request.triggerId}`, 'usage_limit_exceeded'));
    assert.equal(await describeBotmuxTurnFailure(codexFailure, turn), genericFailure);
  });

  it('keeps unrelated legacy message text unchanged', () => {
    assert.equal(formatLegacyBotmuxTurnFailure(genericRaw), genericFailure);
    assert.equal(formatLegacyBotmuxTurnFailure(quotaRaw), quotaFailure);
    assert.equal(formatLegacyBotmuxTurnFailure(`The log says ${genericRaw}.`), `The log says ${genericRaw}.`);
    assert.equal(formatLegacyBotmuxTurnFailure('Could not read the input file.'), 'Could not read the input file.');
  });
});
