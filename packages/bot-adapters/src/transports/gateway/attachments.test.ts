import { readFile } from 'node:fs/promises';
import { describe, expect, test } from 'bun:test';
import type { BotTurnRequestedEvent } from '@bubai/chat-client';
import { rewriteInlineMarkdownImageUrls, withTurnFiles } from './attachments.js';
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

describe('rewriteInlineMarkdownImageUrls', () => {
  test('rewrites absolute, file://, angle-bracketed with spaces, relative, and titled image links', () => {
    const attachments = [
      {
        name: 'shot.png',
        url: '/api/uploads/att-1-shot.png',
        mimeType: 'image/png',
        localPath: '/var/folders/ab/shot.png',
      },
      {
        name: 'my chart.png',
        url: '/api/uploads/att-2-chart.png',
        mimeType: 'image/png',
        localPath: '/tmp/out/my chart.png',
      },
      {
        name: 'report.pdf',
        url: '/api/uploads/att-3-report.pdf',
        mimeType: 'application/pdf',
        localPath: '/tmp/out/report.pdf',
      },
    ];

    const input = [
      'A: ![首页 \\[v1\\]](/var/folders/ab/shot.png "Home")',
      'B: ![文件协议](file:///var/folders/ab/shot.png?v=1#top)',
      'C: ![本地主机](file://localhost/tmp/out/my%20chart.png)',
      'D: ![空格路径](</tmp/out/my chart.png> "Chart Title")',
      'E: ![相对路径](./shot.png)',
      'F: ![纯文件名](SHOT.PNG)',
      'G: ![Windows](C:\\Users\\me\\shot.png)',
      'H: ![非图片](/tmp/out/report.pdf)',
    ].join('\n');

    const output = rewriteInlineMarkdownImageUrls(input, attachments);
    expect(output).toBe(
      [
        'A: ![首页 \\[v1\\]](/api/uploads/att-1-shot.png "Home")',
        'B: ![文件协议](/api/uploads/att-1-shot.png)',
        'C: ![本地主机](/api/uploads/att-2-chart.png)',
        'D: ![空格路径](/api/uploads/att-2-chart.png "Chart Title")',
        'E: ![相对路径](/api/uploads/att-1-shot.png)',
        'F: ![纯文件名](/api/uploads/att-1-shot.png)',
        'G: ![Windows](/api/uploads/att-1-shot.png)',
        'H: ![非图片](/tmp/out/report.pdf)',
      ].join('\n'),
    );
  });

  test('prefers exact localPath match over basename match', () => {
    const attachments = [
      {
        name: 'shot.png',
        url: '/api/uploads/att-first.png',
        mimeType: 'image/png',
        localPath: '/tmp/dir-a/shot.png',
      },
      {
        name: 'shot.png',
        url: '/api/uploads/att-second.png',
        mimeType: 'image/png',
        localPath: '/tmp/dir-b/shot.png',
      },
    ];

    const input = '![b](/tmp/dir-b/shot.png) and ![a](/tmp/dir-a/shot.png)';
    expect(rewriteInlineMarkdownImageUrls(input, attachments)).toBe(
      '![b](/api/uploads/att-second.png) and ![a](/api/uploads/att-first.png)',
    );
  });

  test('skips fenced code blocks, indented code lines, inline code, external URLs, and /api/uploads/', () => {
    const attachments = [
      {
        name: 'shot.png',
        url: '/api/uploads/att-1.png',
        mimeType: 'image/png',
        localPath: '/tmp/shot.png',
      },
    ];

    const input = [
      '```md',
      '![fenced-bt](/tmp/shot.png)',
      '```',
      '~~~md',
      '![fenced-tilde](/tmp/shot.png)',
      '~~~',
      '    ![indented-spaces](/tmp/shot.png)',
      '\t![indented-tab](/tmp/shot.png)',
      'Inline `![inline-code](/tmp/shot.png)` and ``![double-tick](/tmp/shot.png)``.',
      'External ![ext](https://example.com/shot.png) ![http](http://example.com/shot.png) ![proto](//cdn.example.com/shot.png)',
      'Data ![data](data:image/png;base64,AAAA) ![blob](blob:https://example.com/1)',
      'Already uploaded ![up](/api/uploads/existing-shot.png)',
      'Real ![real](/tmp/shot.png)',
    ].join('\n');

    const output = rewriteInlineMarkdownImageUrls(input, attachments);
    expect(output).toContain('![fenced-bt](/tmp/shot.png)');
    expect(output).toContain('![fenced-tilde](/tmp/shot.png)');
    expect(output).toContain('    ![indented-spaces](/tmp/shot.png)');
    expect(output).toContain('\t![indented-tab](/tmp/shot.png)');
    expect(output).toContain('`![inline-code](/tmp/shot.png)`');
    expect(output).toContain('``![double-tick](/tmp/shot.png)``');
    expect(output).toContain('![ext](https://example.com/shot.png)');
    expect(output).toContain('![http](http://example.com/shot.png)');
    expect(output).toContain('![proto](//cdn.example.com/shot.png)');
    expect(output).toContain('![data](data:image/png;base64,AAAA)');
    expect(output).toContain('![blob](blob:https://example.com/1)');
    expect(output).toContain('![up](/api/uploads/existing-shot.png)');
    expect(output).toContain('Real ![real](/api/uploads/att-1.png)');
  });
});
