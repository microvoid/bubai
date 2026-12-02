import { readFile } from 'node:fs/promises';
import { describe, expect, test } from 'bun:test';
import type { BotTurnRequestedEvent } from '@buzz-botmux/chat-client';
import { withTurnFiles } from './attachments.js';
import { formatErrorWithCause } from './gateway.js';

function makeEventWithAttachment(): BotTurnRequestedEvent {
  return {
    type: 'bot.turn.requested',
    botId: 'agent-1',
    channel: { id: 'ch-1', name: 'bubai-opt', kind: 'channel' },
    replyTarget: { messageId: 'reply-1', threadId: 'thread-1' },
    triggerMessage: {
      id: 'msg-1',
      senderId: 'user-1',
      senderName: 'whistleryz',
      content: 'check image',
      attachments: [
        {
          id: 'att-1',
          name: 'image.png',
          mimeType: 'image/png',
          size: 11,
          url: '/api/uploads/att-1-image.png',
        },
      ],
    },
    history: [],
    prompt: 'check image',
  } as unknown as BotTurnRequestedEvent;
}

function streamFromBytes(bytes: Uint8Array<ArrayBuffer>) {
  return new ReadableStream<Uint8Array<ArrayBuffer>>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

describe('withTurnFiles download retries', () => {
  test('retries transient fetch failed errors and succeeds', async () => {
    let attempts = 0;
    const sdk = {
      async downloadTurnAttachment() {
        attempts += 1;
        if (attempts < 3) {
          throw new TypeError('fetch failed', {
            cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }),
          });
        }
        return streamFromBytes(new TextEncoder().encode('hello world'));
      },
    };

    const content = await withTurnFiles(
      makeEventWithAttachment(),
      sdk,
      AbortSignal.timeout(5000),
      async (files) => readFile(files.inputs[0]!, 'utf8'),
      { retryBaseMs: 0 },
    );

    expect(attempts).toBe(3);
    expect(content).toBe('hello world');
  });

  test('cleans up partial file and retries on mid-stream error', async () => {
    let attempts = 0;
    const sdk = {
      async downloadTurnAttachment() {
        attempts += 1;
        if (attempts === 1) {
          return new ReadableStream<Uint8Array<ArrayBuffer>>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('partial'));
              controller.error(new TypeError('terminated'));
            },
          });
        }
        return streamFromBytes(new TextEncoder().encode('full payload'));
      },
    };

    const content = await withTurnFiles(
      makeEventWithAttachment(),
      sdk,
      AbortSignal.timeout(5000),
      async (files) => readFile(files.inputs[0]!, 'utf8'),
      { retryBaseMs: 0 },
    );

    expect(attempts).toBe(2);
    expect(content).toBe('full payload');
  });

  test('does not retry non-retryable 4xx HTTP errors', async () => {
    let attempts = 0;
    const sdk = {
      async downloadTurnAttachment() {
        attempts += 1;
        throw Object.assign(new Error('Attachment download failed: HTTP 403'), { status: 403 });
      },
    };

    await expect(
      withTurnFiles(
        makeEventWithAttachment(),
        sdk,
        AbortSignal.timeout(5000),
        async () => 'unreachable',
        { retryBaseMs: 0 },
      ),
    ).rejects.toThrow('HTTP 403');
    expect(attempts).toBe(1);
  });
});

describe('formatErrorWithCause', () => {
  test('preserves plain error messages without cause', () => {
    expect(formatErrorWithCause(new Error('plain failure'))).toBe('plain failure');
  });

  test('includes undici fetch cause and code', () => {
    const err = new TypeError('fetch failed', {
      cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }),
    });
    expect(formatErrorWithCause(err)).toBe('fetch failed: other side closed (UND_ERR_SOCKET)');
  });

  test('does not duplicate code already in cause message', () => {
    const err = new TypeError('fetch failed', {
      cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }),
    });
    expect(formatErrorWithCause(err)).toBe('fetch failed: read ECONNRESET');
  });

  test('unwraps AggregateError causes', () => {
    const agg = new AggregateError(
      [Object.assign(new Error('connect ETIMEDOUT 1.2.3.4:443'), { code: 'ETIMEDOUT' })],
      '',
    );
    const err = new TypeError('fetch failed', { cause: agg });
    expect(formatErrorWithCause(err)).toBe('fetch failed: AggregateError: connect ETIMEDOUT 1.2.3.4:443');
  });
});
