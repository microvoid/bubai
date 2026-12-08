import { describe, expect, test } from 'bun:test';
import {
  CIRCULAR_VALUE,
  REDACTED_JWT_VALUE,
  REDACTED_VALUE,
  sanitizePath,
  sanitizePosthogEvent,
  sanitizeRecord,
  sanitizeSentryEvent,
  sanitizeString,
  sanitizeUrl,
} from './sanitize.js';
import { createPosthogBrowserPreset, createSentryClientPreset } from './presets.js';

describe('sanitizePath', () => {
  test('replaces macOS, Linux, and Windows home paths with ~', () => {
    expect(sanitizePath('/Users/bytedance/Projects/github/bubai/src/main.ts')).toBe(
      '~/Projects/github/bubai/src/main.ts',
    );
    expect(sanitizePath('/home/ubuntu/.bubai/logs/bridge.log')).toBe('~/.bubai/logs/bridge.log');
    expect(sanitizePath('C:\\Users\\Alice\\AppData\\Local\\BubAI\\log.txt')).toBe(
      '~\\AppData\\Local\\BubAI\\log.txt',
    );
    expect(sanitizePath('D:/Users/Bob/repo/file.ts')).toBe('~/repo/file.ts');
  });
});

describe('sanitizeUrl', () => {
  test('strips sensitive query params and embedded credentials while keeping safe params', () => {
    const raw =
      'https://user:pass@bubai.app/api/upload?token=secret1&sign=abc&sig=xyz&key=k&secret=s&password=p&code=c&auth=a&access_token=at&channel=general&page=2';
    const cleaned = sanitizeUrl(raw);
    expect(cleaned).toBe('https://bubai.app/api/upload?channel=general&page=2');
  });

  test('strips sensitive query params from relative URLs and scrubs home paths', () => {
    expect(sanitizeUrl('/api/v1/file?token=t123&Sign=S456&id=42')).toBe('/api/v1/file?id=42');
    expect(sanitizeUrl('file:///Users/bytedance/Projects/bubai/index.html?token=abc')).toBe(
      'file://~/Projects/bubai/index.html',
    );
  });
});

describe('sanitizeString', () => {
  test('strips Bearer tokens, JWTs, embedded query secrets, home paths, and truncates long text', () => {
    const fakeJwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c3JfMTIzIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
    const input = `Auth failed for Bearer super-secret-token-999 jwt=${fakeJwt} at /Users/alice/app.ts url=https://bubai.app/x?token=xyz&ok=1`;
    const result = sanitizeString(input);
    expect(result).not.toContain('super-secret-token-999');
    expect(result).not.toContain(fakeJwt);
    expect(result).not.toContain('/Users/alice');
    expect(result).not.toContain('token=xyz');
    expect(result).toContain(`Bearer ${REDACTED_VALUE}`);
    expect(result).toContain(REDACTED_JWT_VALUE);
    expect(result).toContain('~/app.ts');
    expect(result).toContain('https://bubai.app/x?ok=1');

    const longStr = 'a'.repeat(500);
    const truncated = sanitizeString(longStr, 64);
    expect(truncated.length).toBeLessThanOrEqual(64);
    expect(truncated.endsWith('...[TRUNCATED]')).toBe(true);
  });
});

describe('sanitizeRecord', () => {
  test('redacts sensitive fields and chat/prompt plaintext keys case-insensitively', () => {
    const out = sanitizeRecord({
      Authorization: 'Bearer abc123',
      'Set-Cookie': 'sid=xyz',
      COOKIE: 'session=abc',
      password: 'p',
      Passwd: 'p2',
      token: 't',
      access_token: 'at',
      refreshToken: 'rt',
      id_token: 'it',
      API_KEY: 'ak',
      apikey: 'ak2',
      secret: 'sec',
      private_key: 'pk',
      sign: 's',
      signature: 'sig',
      'X-Sentry-Auth': 'Sentry sentry_key=123',
      session_secret: 'ss',
      message_content: 'hello private chat',
      message_body: 'body',
      prompt: 'my secret prompt',
      raw_text: 'raw',
      content_text: 'content',
      body_text: 'btext',
      chat_text: 'ctext',
      attachment_bytes: 'base64data',
      safe_field: 'ok',
    });

    expect(out.Authorization).toBe(REDACTED_VALUE);
    expect(out['Set-Cookie']).toBe(REDACTED_VALUE);
    expect(out.COOKIE).toBe(REDACTED_VALUE);
    expect(out.password).toBe(REDACTED_VALUE);
    expect(out.Passwd).toBe(REDACTED_VALUE);
    expect(out.token).toBe(REDACTED_VALUE);
    expect(out.access_token).toBe(REDACTED_VALUE);
    expect(out.refreshToken).toBe(REDACTED_VALUE);
    expect(out.id_token).toBe(REDACTED_VALUE);
    expect(out.API_KEY).toBe(REDACTED_VALUE);
    expect(out.apikey).toBe(REDACTED_VALUE);
    expect(out.secret).toBe(REDACTED_VALUE);
    expect(out.private_key).toBe(REDACTED_VALUE);
    expect(out.sign).toBe(REDACTED_VALUE);
    expect(out.signature).toBe(REDACTED_VALUE);
    expect(out['X-Sentry-Auth']).toBe(REDACTED_VALUE);
    expect(out.session_secret).toBe(REDACTED_VALUE);
    expect(out.message_content).toBe(REDACTED_VALUE);
    expect(out.message_body).toBe(REDACTED_VALUE);
    expect(out.prompt).toBe(REDACTED_VALUE);
    expect(out.raw_text).toBe(REDACTED_VALUE);
    expect(out.content_text).toBe(REDACTED_VALUE);
    expect(out.body_text).toBe(REDACTED_VALUE);
    expect(out.chat_text).toBe(REDACTED_VALUE);
    expect(out.attachment_bytes).toBe(REDACTED_VALUE);
    expect(out.safe_field).toBe('ok');
  });

  test('guards against circular references and excessive depth', () => {
    const obj: Record<string, unknown> = { name: 'root' };
    obj.self = obj;
    const out = sanitizeRecord(obj);
    expect(out.name).toBe('root');
    expect(out.self).toBe(CIRCULAR_VALUE);
  });
});

describe('sanitizeSentryEvent & sanitizePosthogEvent & presets', () => {
  test('sanitizes full Sentry event payload including headers, query_string, breadcrumbs, stack frames', () => {
    const cleaned = sanitizeSentryEvent({
      event_id: 'abc123',
      request: {
        url: 'https://bubai.app/chat?token=leak&room=1',
        query_string: 'token=leak&sign=leak2&room=1',
        headers: {
          Authorization: 'Bearer my-secret',
          Cookie: 'sid=123',
          'User-Agent': 'Chrome',
        },
        cookies: 'sid=123',
      },
      extra: {
        message_content: 'sensitive message',
        localFile: '/Users/bytedance/work/file.ts',
      },
      breadcrumbs: [
        {
          category: 'fetch',
          data: {
            url: 'https://bubai.app/api?access_token=secret&ok=1',
            authorization: 'Bearer xyz',
          },
        },
      ],
      exception: {
        values: [
          {
            type: 'Error',
            value: 'Failed at /Users/bytedance/app.ts with Bearer tok_999',
            stacktrace: {
              frames: [
                {
                  filename: '/Users/bytedance/src/index.ts',
                  abs_path: 'file:///Users/bytedance/src/index.ts?token=abc',
                },
              ],
            },
          },
        ],
      },
    });

    expect(cleaned.request?.url).toBe('https://bubai.app/chat?room=1');
    expect(cleaned.request?.query_string).toBe('room=1');
    expect((cleaned.request?.headers as Record<string, unknown>).Authorization).toBe(REDACTED_VALUE);
    expect((cleaned.request?.headers as Record<string, unknown>).Cookie).toBe(REDACTED_VALUE);
    expect(cleaned.request?.cookies).toBe(REDACTED_VALUE);
    expect(cleaned.extra?.message_content).toBe(REDACTED_VALUE);
    expect(cleaned.extra?.localFile).toBe('~/work/file.ts');
    const bcs = cleaned.breadcrumbs as Array<{ data?: Record<string, unknown> }>;
    expect(bcs[0]?.data?.url).toBe('https://bubai.app/api?ok=1');
    expect(bcs[0]?.data?.authorization).toBe(REDACTED_VALUE);
    const frame = cleaned.exception?.values?.[0]?.stacktrace?.frames?.[0];
    expect(frame?.filename).toBe('~/src/index.ts');
    expect(frame?.abs_path).toBe('file://~/src/index.ts');
    expect(cleaned.exception?.values?.[0]?.value).not.toContain('tok_999');
  });

  test('sanitizes PostHog event and drops blocked events in browser preset', () => {
    const preset = createPosthogBrowserPreset({ apiHost: 'https://telemetry.bubai.app/' });
    expect(preset.api_host).toBe('https://telemetry.bubai.app');
    expect(preset.autocapture).toBe(false);
    expect(preset.disable_session_recording).toBe(true);
    expect(preset.advanced_disable_decide).toBe(true);
    expect(preset.disable_external_dependency_loading).toBe(true);

    expect(preset.before_send({ event: '$autocapture', properties: {} })).toBeNull();
    expect(preset.before_send({ event: '$snapshot', properties: {} })).toBeNull();

    const cleaned = sanitizePosthogEvent({
      event: 'message_sent',
      api_key: 'phc_bubai_preview',
      distinct_id: 'usr_1',
      properties: {
        token: 'phc_bubai_preview',
        $current_url: 'https://bubai.app/c/1?token=secret&tab=chat',
        prompt: 'never log prompt',
        local_dir: '/home/dev/project',
      },
    });
    expect(cleaned.api_key).toBe(REDACTED_VALUE);
    expect(cleaned.properties?.token).toBe(REDACTED_VALUE);
    expect(cleaned.properties?.$current_url).toBe('https://bubai.app/c/1?tab=chat');
    expect(cleaned.properties?.prompt).toBe(REDACTED_VALUE);
    expect(cleaned.properties?.local_dir).toBe('~/project');

    const sentryPreset = createSentryClientPreset({
      endpoint: 'https://telemetry.bubai.app',
      key: 'pub_web_key',
      app: 'web',
      release: 'bubai-web@1.0.0',
    });
    expect(sentryPreset.dsn).toBe('https://pub_web_key@telemetry.bubai.app/1');
    expect(sentryPreset.tracesSampleRate).toBe(0);
    expect(sentryPreset.autoSessionTracking).toBe(false);
    expect(sentryPreset.sendClientReports).toBe(false);
  });

  test('createPosthogBrowserPreset before_send preserves transport token while strictly redacting all other sensitive fields', () => {
    const preset = createPosthogBrowserPreset({ apiHost: 'https://telemetry.bubai.app/' });

    const beforeSendResult = preset.before_send({
      event: 'message_sent',
      api_key: 'phc_bubai_preview',
      distinct_id: 'usr_chrome_1',
      properties: {
        token: 'phc_bubai_preview',
        prompt: 'secret user prompt',
        message_content: 'private chat message',
        authorization: 'Bearer top-secret-auth',
        cookie: 'sid=secret_cookie',
        $current_url: 'https://bubai.app/c/1?token=query_secret&tab=chat',
        note: 'Auth header Bearer inline_secret_123 at /Users/bytedance/Projects/bubai/app.ts',
        local_path: '/Users/alice/workspace/file.ts',
        nested: {
          token: 'nested_secret_token',
          api_key: 'nested_secret_api_key',
          safe: 'keep_me',
        },
        safe_prop: 'ok',
      },
    });

    expect(beforeSendResult).not.toBeNull();
    expect(beforeSendResult?.api_key).toBe('phc_bubai_preview');
    expect(beforeSendResult?.properties?.token).toBe('phc_bubai_preview');
    expect(beforeSendResult?.properties?.prompt).toBe(REDACTED_VALUE);
    expect(beforeSendResult?.properties?.message_content).toBe(REDACTED_VALUE);
    expect(beforeSendResult?.properties?.authorization).toBe(REDACTED_VALUE);
    expect(beforeSendResult?.properties?.cookie).toBe(REDACTED_VALUE);
    expect(beforeSendResult?.properties?.$current_url).toBe('https://bubai.app/c/1?tab=chat');
    expect(beforeSendResult?.properties?.note).toBe(
      `Auth header Bearer ${REDACTED_VALUE} at ~/Projects/bubai/app.ts`,
    );
    expect(beforeSendResult?.properties?.local_path).toBe('~/workspace/file.ts');
    expect((beforeSendResult?.properties?.nested as Record<string, unknown>)?.token).toBe(REDACTED_VALUE);
    expect((beforeSendResult?.properties?.nested as Record<string, unknown>)?.api_key).toBe(REDACTED_VALUE);
    expect((beforeSendResult?.properties?.nested as Record<string, unknown>)?.safe).toBe('keep_me');
    expect(beforeSendResult?.properties?.safe_prop).toBe('ok');

    // Empty or whitespace-only transport tokens are NOT preserved
    const emptyTokenResult = sanitizePosthogEvent(
      {
        event: 'message_sent',
        api_key: '   ',
        properties: {
          token: '',
        },
      },
      { preserveTransportToken: true },
    );
    expect(emptyTokenResult.api_key).toBe(REDACTED_VALUE);
    expect(emptyTokenResult.properties?.token).toBe(REDACTED_VALUE);

    // Default gateway-side sanitizePosthogEvent still redacts top-level api_key and properties.token
    const gatewaySanitized = sanitizePosthogEvent({
      event: 'message_sent',
      api_key: 'phc_bubai_preview',
      properties: {
        token: 'phc_bubai_preview',
        safe_prop: 'ok',
      },
    });
    expect(gatewaySanitized.api_key).toBe(REDACTED_VALUE);
    expect(gatewaySanitized.properties?.token).toBe(REDACTED_VALUE);
    expect(gatewaySanitized.properties?.safe_prop).toBe('ok');
  });
});
