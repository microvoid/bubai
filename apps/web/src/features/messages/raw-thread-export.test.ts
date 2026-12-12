import { afterEach, describe, expect, test } from 'bun:test';
import { ClipboardWriteError } from '../../shared/clipboard';
import {
  RawThreadExportError,
  canExportRawThread,
  copyMessageRawThread,
  downloadMessageRawThread,
  downloadRawThreadPayload,
  fetchMessageRawThread,
  formatDisplayFilename,
  isRawThreadExportError,
  parseFilenameFromContentDisposition,
  resolveRawThreadErrorMessage,
  resolveRawThreadFilename,
  sanitizeRawThreadFilename,
  type RawThreadExportPayload,
} from './raw-thread-export';

const globals = globalThis as Record<string, unknown>;

describe('canExportRawThread', () => {
  test('returns true only for settled agent messages with CLI or session metadata', () => {
    expect(
      canExportRawThread(
        {
          senderRole: 'agent',
          adapterMeta: { sessionId: '01a264bb-1111-2222-3333-444455556666' },
        },
        undefined,
      ),
    ).toBe(true);

    expect(
      canExportRawThread(
        {
          senderRole: 'agent',
          card: { title: 'Done', status: 'completed' },
          adapterMeta: { cliId: 'codex-app' },
        },
        undefined,
      ),
    ).toBe(true);

    expect(
      canExportRawThread(
        {
          senderRole: 'agent',
          card: { title: 'Failed', status: 'failed' },
        },
        { cliId: 'claude-code' },
      ),
    ).toBe(true);
  });

  test('excludes human messages, pending deliveries, running cards, and webhook cards without CLI hints', () => {
    expect(
      canExportRawThread(
        { senderRole: 'human', adapterMeta: { sessionId: 'sess-1' } },
        { cliId: 'codex-app' },
      ),
    ).toBe(false);

    expect(
      canExportRawThread(
        { senderRole: 'agent', delivery: 'sending', adapterMeta: { sessionId: 'sess-1' } },
        { cliId: 'codex-app' },
      ),
    ).toBe(false);

    expect(
      canExportRawThread(
        {
          senderRole: 'agent',
          card: { title: 'Thinking', status: 'running' },
          adapterMeta: { sessionId: 'sess-1' },
        },
        { cliId: 'codex-app' },
      ),
    ).toBe(false);

    // Pure webhook / stateless card without cliId or sessionId
    expect(
      canExportRawThread(
        {
          senderRole: 'agent',
          card: { title: 'Webhook alert', status: 'completed' },
          adapterMeta: { webhookId: 'wh-1' },
        },
        { cliId: undefined },
      ),
    ).toBe(false);

    // Whitespace-only hints must not enable export
    expect(
      canExportRawThread(
        { senderRole: 'agent', adapterMeta: { sessionId: '   ', cliId: '' } },
        { cliId: '  ' },
      ),
    ).toBe(false);
  });
});

describe('filename parsing, sanitization, and display formatting', () => {
  test('parses filename from Content-Disposition (RFC 5987 and quoted/bare forms)', () => {
    expect(
      parseFilenameFromContentDisposition(
        'attachment; filename="codex-thread-01a264bb.json"',
      ),
    ).toBe('codex-thread-01a264bb.json');

    expect(
      parseFilenameFromContentDisposition(
        "attachment; filename=\"fallback.json\"; filename*=UTF-8''claude-thread-abc%20123.json",
      ),
    ).toBe('claude-thread-abc 123.json');

    expect(parseFilenameFromContentDisposition('attachment; filename=bare-name.json')).toBe(
      'bare-name.json',
    );
    expect(parseFilenameFromContentDisposition(null)).toBeNull();
  });

  test('sanitizes unsafe path traversal, control chars, symbols, and missing .json suffix', () => {
    expect(sanitizeRawThreadFilename('codex-thread-01a264bb.json')).toBe(
      'codex-thread-01a264bb.json',
    );
    expect(sanitizeRawThreadFilename('../../etc/passwd')).toBe('passwd.json');
    expect(sanitizeRawThreadFilename('..\\..\\secret\\my thread (1).json')).toBe(
      'my_thread__1_.json',
    );
    expect(sanitizeRawThreadFilename('...leading..dots')).toBe('leading_dots.json');
    expect(sanitizeRawThreadFilename('line\r\nbreak.json')).toBe('linebreak.json');
    expect(sanitizeRawThreadFilename('   ')).toBe('thread.json');
    expect(sanitizeRawThreadFilename('///..//')).toBe('thread.json');
  });

  test('resolves filename priority: X-Bubai-Filename > Content-Disposition > cliId/sessionId > messageId', () => {
    expect(
      resolveRawThreadFilename(
        new Headers({
          'X-Bubai-Filename': 'codex-thread-01a264bb.json',
          'Content-Disposition': 'attachment; filename="other.json"',
          'X-Bubai-Cli-Id': 'codex',
          'X-Bubai-Session-Id': 'sess-1',
        }),
      ),
    ).toBe('codex-thread-01a264bb.json');

    expect(
      resolveRawThreadFilename(
        new Headers({
          'Content-Disposition': 'attachment; filename="from-disposition.json"',
        }),
      ),
    ).toBe('from-disposition.json');

    expect(
      resolveRawThreadFilename(
        new Headers({
          'X-Bubai-Cli-Id': 'claude-code',
          'X-Bubai-Session-Id': 'sess-99',
        }),
      ),
    ).toBe('claude-code-thread-sess-99.json');

    expect(
      resolveRawThreadFilename(new Headers(), { messageId: 'msg-42' }),
    ).toBe('thread-msg-42.json');
  });

  test('middle-truncates long filenames for toast display while keeping short names intact', () => {
    expect(formatDisplayFilename('codex-thread-1234.json')).toBe('codex-thread-1234.json');
    const longName = 'codex-thread-01a264bb-5678-90ab-cdef-1234567890ab.json';
    const display = formatDisplayFilename(longName, 36);
    expect(display.length).toBeLessThanOrEqual(36);
    expect(display).toContain('…');
    expect(display.endsWith('.json')).toBe(true);
  });
});

describe('fetchMessageRawThread', () => {
  test('fetches raw JSON verbatim with headers and optional download=1 query parameter', async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    const rawBody = '{\n  "id": "01a264bb",\n  "items": [1, 2, 3]\n}';

    const fakeFetch: typeof fetch = (async (input, init) => {
      requests.push({ url: String(input), init });
      return new Response(rawBody, {
        status: 200,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'X-Bubai-Filename': 'codex-thread-01a264bb.json',
          'X-Bubai-Cli-Id': 'codex-app',
          'X-Bubai-Session-Id': '01a264bb',
          'X-Bubai-Thread-Format': 'codex-thread-json',
        },
      });
    }) as typeof fetch;

    const payload = await fetchMessageRawThread({
      serverHttp: 'https://bubai.example/',
      messageId: 'msg-123',
      userId: 'u-owner',
      download: true,
      fetchImpl: fakeFetch,
    });

    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe(
      'https://bubai.example/api/messages/msg-123/raw-thread?download=1&userId=u-owner',
    );
    expect(requests[0]!.init?.method).toBe('GET');
    expect(payload).toEqual({
      rawJson: rawBody,
      filename: 'codex-thread-01a264bb.json',
      cliId: 'codex-app',
      sessionId: '01a264bb',
      format: 'codex-thread-json',
    });
  });

  test('propagates backend error codes and statuses into RawThreadExportError', async () => {
    const cases: Array<{ status: number; code: string; error: string }> = [
      { status: 409, code: 'BOT_OFFLINE', error: 'Agent is offline' },
      { status: 404, code: 'SESSION_NOT_FOUND', error: 'Session not found' },
      { status: 422, code: 'UNSUPPORTED_RUNTIME', error: 'Unsupported runtime' },
      { status: 403, code: 'THREAD_EXPORT_FORBIDDEN', error: 'Forbidden' },
      { status: 400, code: 'CLI_UPGRADE_REQUIRED', error: 'Upgrade bub CLI' },
      { status: 413, code: 'PAYLOAD_TOO_LARGE', error: 'Too large' },
      { status: 504, code: 'THREAD_EXPORT_TIMEOUT', error: 'Timed out' },
    ];

    for (const entry of cases) {
      const fakeFetch: typeof fetch = (async () =>
        new Response(JSON.stringify({ code: entry.code, error: entry.error }), {
          status: entry.status,
          headers: { 'Content-Type': 'application/json' },
        })) as typeof fetch;

      let caught: unknown;
      try {
        await fetchMessageRawThread({
          serverHttp: 'http://localhost:4000',
          messageId: 'msg-err',
          fetchImpl: fakeFetch,
        });
      } catch (err) {
        caught = err;
      }

      expect(isRawThreadExportError(caught)).toBe(true);
      expect((caught as RawThreadExportError).code).toBe(entry.code);
      expect((caught as RawThreadExportError).status).toBe(entry.status);
      expect((caught as RawThreadExportError).serverMessage).toBe(entry.error);
    }
  });

  test('uses authenticated apiFetch transport with Tauri Bearer token and locale headers by default', async () => {
    const prevWindow = globals.window;
    const capturedCalls: Array<{
      cmd: string;
      args?: { req?: { url: string; method: string; headers: Array<[string, string]> } };
    }> = [];

    const storage = new Map<string, string>([
      ['bubai:bearer_token:http://localhost:4000', 'tok_desktop_test_123'],
    ]);

    Object.defineProperty(globals, 'window', {
      value: {
        location: { origin: 'http://localhost:5173' },
        localStorage: {
          getItem: (k: string) => storage.get(k) ?? null,
          setItem: (k: string, v: string) => storage.set(k, v),
          removeItem: (k: string) => storage.delete(k),
        },
        dispatchEvent: () => true,
        __TAURI_INTERNALS__: {
          invoke: async (cmd: string, args?: Record<string, unknown>) => {
            capturedCalls.push({
              cmd,
              args: args as { req?: { url: string; method: string; headers: Array<[string, string]> } },
            });
            return {
              status: 200,
              headers: [
                ['content-type', 'application/json; charset=utf-8'],
                ['x-bubai-filename', 'codex-thread-desktop.json'],
              ],
              bodyBase64: Buffer.from('{"desktop":true}', 'utf8').toString('base64'),
            };
          },
        },
      },
      writable: true,
      configurable: true,
    });

    try {
      const payload = await fetchMessageRawThread({
        serverHttp: 'http://localhost:4000',
        messageId: 'msg-desktop-1',
      });

      expect(payload.rawJson).toBe('{"desktop":true}');
      expect(payload.filename).toBe('codex-thread-desktop.json');
      expect(capturedCalls).toHaveLength(1);
      expect(capturedCalls[0]!.cmd).toBe('http_fetch');
      const sentHeaders = new Headers(capturedCalls[0]!.args?.req?.headers);
      expect(sentHeaders.get('authorization')).toBe('Bearer tok_desktop_test_123');
      expect(sentHeaders.get('x-bubai-locale')).toBeTruthy();
      expect(sentHeaders.get('accept-language')).toBeTruthy();
    } finally {
      if (prevWindow === undefined) {
        delete globals.window;
      } else {
        Object.defineProperty(globals, 'window', {
          value: prevWindow,
          writable: true,
          configurable: true,
        });
      }
    }
  });
});

describe('copyMessageRawThread & downloadMessageRawThread', () => {
  const samplePayload: RawThreadExportPayload = {
    rawJson: '{"thread":"data"}',
    filename: 'codex-thread-abc.json',
    cliId: 'codex-app',
    sessionId: 'abc',
    format: 'codex-thread-json',
  };

  test('copies payload text via writeAsync and returns copied outcome', async () => {
    let copiedText = '';
    let downloaded = false;

    const result = await copyMessageRawThread(async () => samplePayload, {
      writeAsync: async (loadText) => {
        copiedText = await loadText();
      },
      downloadPayload: () => {
        downloaded = true;
      },
    });

    expect(copiedText).toBe('{"thread":"data"}');
    expect(downloaded).toBe(false);
    expect(result).toEqual({ outcome: 'copied', payload: samplePayload });
  });

  test('automatically falls back to downloading file when clipboard fails after payload loads', async () => {
    let downloadedPayload: RawThreadExportPayload | null = null;

    const result = await copyMessageRawThread(async () => samplePayload, {
      writeAsync: async (loadText) => {
        await loadText();
        throw new ClipboardWriteError('Quota exceeded');
      },
      downloadPayload: (payload) => {
        downloadedPayload = payload;
      },
    });

    expect(result).toEqual({ outcome: 'downloaded_fallback', payload: samplePayload });
    expect(downloadedPayload).toEqual(samplePayload);
  });

  test('rethrows API errors without triggering fallback download', async () => {
    let downloaded = false;
    const offlineError = new RawThreadExportError({
      code: 'BOT_OFFLINE',
      status: 409,
      message: 'Agent is offline',
    });

    await expect(
      copyMessageRawThread(
        async () => {
          throw offlineError;
        },
        {
          writeAsync: async (loadText) => {
            await loadText();
          },
          downloadPayload: () => {
            downloaded = true;
          },
        },
      ),
    ).rejects.toBe(offlineError);

    expect(downloaded).toBe(false);
  });

  test('downloadMessageRawThread triggers download with fetched payload', async () => {
    let downloadedPayload: RawThreadExportPayload | null = null;
    const payload = await downloadMessageRawThread(async () => samplePayload, {
      downloadPayload: (p) => {
        downloadedPayload = p;
      },
    });

    expect(payload).toEqual(samplePayload);
    expect(downloadedPayload).toEqual(samplePayload);
  });
});

describe('downloadRawThreadPayload DOM mechanics', () => {
  const originalDocument = globals.document;
  const originalCreateObjectURL = URL.createObjectURL;
  const originalRevokeObjectURL = URL.revokeObjectURL;

  afterEach(() => {
    if (originalDocument === undefined) {
      delete globals.document;
    } else {
      Object.defineProperty(globals, 'document', {
        value: originalDocument,
        writable: true,
        configurable: true,
      });
    }
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
  });

  test('creates UTF-8 JSON Blob, triggers anchor click with sanitized filename, removes anchor, and revokes URL', async () => {
    let createdBlob: Blob | null = null;
    let revokedUrl = '';
    const events: string[] = [];
    const anchor = {
      href: '',
      download: '',
      rel: '',
      style: {} as Record<string, string>,
      click: () => events.push('click'),
      remove: () => events.push('remove'),
    };

    URL.createObjectURL = ((blob: Blob) => {
      createdBlob = blob;
      return 'blob:bubai-test-url';
    }) as typeof URL.createObjectURL;
    URL.revokeObjectURL = ((url: string) => {
      revokedUrl = url;
    }) as typeof URL.revokeObjectURL;

    Object.defineProperty(globals, 'document', {
      value: {
        body: {
          appendChild: () => events.push('append'),
        },
        createElement: (tag: string) => {
          expect(tag).toBe('a');
          return anchor;
        },
      },
      writable: true,
      configurable: true,
    });

    downloadRawThreadPayload(
      {
        rawJson: '{"hello":"世界"}',
        filename: '../unsafe/codex thread.json',
      },
      { revokeDelayMs: 0 },
    );

    expect(anchor.href).toBe('blob:bubai-test-url');
    expect(anchor.download).toBe('codex_thread.json');
    expect(events).toEqual(['append', 'click', 'remove']);
    expect(revokedUrl).toBe('blob:bubai-test-url');
    expect(createdBlob).not.toBeNull();
    expect(createdBlob!.type).toContain('application/json');
    expect(await createdBlob!.text()).toBe('{"hello":"世界"}');
  });
});

describe('resolveRawThreadErrorMessage', () => {
  test('maps every business error code to a dedicated chat:message.rawThreadError* i18n key', () => {
    const seenKeys: Array<[string, string]> = [];
    const t = (key: string, defaultValue: string) => {
      seenKeys.push([key, defaultValue]);
      return `${key}::${defaultValue}`;
    };

    const expectations: Array<[string, string]> = [
      ['BOT_OFFLINE', 'chat:message.rawThreadErrorBotOffline'],
      ['SESSION_NOT_FOUND', 'chat:message.rawThreadErrorSessionNotFound'],
      ['UNSUPPORTED_RUNTIME', 'chat:message.rawThreadErrorUnsupportedRuntime'],
      ['THREAD_EXPORT_FORBIDDEN', 'chat:message.rawThreadErrorForbidden'],
      ['FORBIDDEN', 'chat:message.rawThreadErrorForbidden'],
      ['CLI_UPGRADE_REQUIRED', 'chat:message.rawThreadErrorCliUpgradeRequired'],
      ['PAYLOAD_TOO_LARGE', 'chat:message.rawThreadErrorPayloadTooLarge'],
      ['THREAD_EXPORT_TIMEOUT', 'chat:message.rawThreadErrorTimeout'],
      ['NOT_AGENT_MESSAGE', 'chat:message.rawThreadErrorNotAgentMessage'],
      ['INVALID_SESSION_ID', 'chat:message.rawThreadErrorInvalidSession'],
      ['THREAD_EXPORT_FAILED', 'chat:message.rawThreadErrorFailed'],
    ];

    for (const [code, expectedKey] of expectations) {
      const msg = resolveRawThreadErrorMessage(
        new RawThreadExportError({ code, message: 'server text' }),
        t,
      );
      expect(msg.startsWith(`${expectedKey}::`)).toBe(true);
    }

    // Unknown error falls back to generic export failure key (not copyFailed)
    const fallback = resolveRawThreadErrorMessage(new Error('boom'), t);
    expect(fallback.startsWith('chat:message.rawThreadErrorFailed::')).toBe(true);
    expect(seenKeys.length).toBe(expectations.length + 1);
  });
});
