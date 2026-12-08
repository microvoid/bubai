import { afterEach, describe, expect, mock, test } from 'bun:test';
import { parseTraceparent } from '@bubai/telemetry/trace';
import {
  __resetMobileTelemetryForTest,
  captureMobileException,
  createMobileTracedFetch,
  flushMobileTelemetry,
  getLastMobileRequestId,
  identifyMobileUser,
  initMobileTelemetry,
  resetMobileTelemetry,
  resolveMobileTelemetryConfig,
  setActiveMobileTurnId,
  trackMobileEvent,
  type MobilePosthogAdapter,
  type MobileSentryAdapter,
} from './telemetry';

afterEach(() => {
  __resetMobileTelemetryForTest();
});

describe('mobile telemetry configuration & safe degradation', () => {
  test('stays disabled with zero network requests when env vars are missing', async () => {
    const fetchSpy = mock(() => Promise.resolve(new Response('ok')));
    const originalFetch = globalThis.fetch;
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    try {
      const sentryInit = mock(() => {});
      const posthogFactory = mock(() => null);

      const result = initMobileTelemetry({
        env: {},
        sentryAdapter: {
          init: sentryInit,
          setUser: mock(() => {}),
          setTag: mock(() => {}),
          captureException: mock(() => 'evt'),
        },
        createPosthogClient: posthogFactory,
      });

      expect(result.enabled).toBe(false);
      expect(result.sentryInitialized).toBe(false);
      expect(result.posthogInitialized).toBe(false);
      expect(sentryInit).not.toHaveBeenCalled();
      expect(posthogFactory).not.toHaveBeenCalled();

      trackMobileEvent('app_opened', { is_authenticated: false });
      identifyMobileUser('u-1', 'org-1');
      expect(captureMobileException(new Error('boom'))).toBeNull();
      resetMobileTelemetry();
      await flushMobileTelemetry();

      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('rejects third-party sentry.io and posthog.com endpoints', () => {
    const sentryCloud = resolveMobileTelemetryConfig({
      EXPO_PUBLIC_TELEMETRY_ENDPOINT: 'https://o123.ingest.sentry.io',
      EXPO_PUBLIC_TELEMETRY_SENTRY_KEY: 'key_abc',
      EXPO_PUBLIC_TELEMETRY_POSTHOG_KEY: 'phc_abc',
    });
    expect(sentryCloud.enabled).toBe(false);
    expect(sentryCloud.endpoint).toBe('');

    const posthogCloud = resolveMobileTelemetryConfig({
      EXPO_PUBLIC_TELEMETRY_ENDPOINT: 'https://us.i.posthog.com',
      EXPO_PUBLIC_TELEMETRY_POSTHOG_KEY: 'phc_abc',
    });
    expect(posthogCloud.enabled).toBe(false);
    expect(posthogCloud.endpoint).toBe('');
  });

  test('degrades gracefully without throwing when native Sentry init fails', () => {
    const throwingSentry: MobileSentryAdapter = {
      init: () => {
        throw new Error('Native RNSentry module not linked');
      },
      setUser: mock(() => {}),
      setTag: mock(() => {}),
      captureException: mock(() => ''),
    };

    const result = initMobileTelemetry({
      env: {
        EXPO_PUBLIC_TELEMETRY_ENDPOINT: 'https://telemetry.bubai.app',
        EXPO_PUBLIC_TELEMETRY_SENTRY_KEY: 'mobile_key_123',
      },
      sentryAdapter: throwingSentry,
    });

    expect(result.sentryInitialized).toBe(false);
    expect(result.enabled).toBe(false);
    expect(captureMobileException(new Error('safe'))).toBeNull();
  });
});

describe('mobile telemetry Sentry projectId=2 & preset enforcement', () => {
  test('builds projectId=2 DSN and disables traces, auto-sessions, replay, and client reports', () => {
    let capturedInitOptions: Record<string, unknown> | null = null;
    const setUser = mock(() => {});
    const setTag = mock(() => {});
    const captureException = mock(() => 'sentry_evt_1');
    const flush = mock(async () => true);

    const sentryAdapter: MobileSentryAdapter = {
      init: (opts) => {
        capturedInitOptions = opts;
      },
      setUser,
      setTag,
      captureException,
      flush,
    };

    const result = initMobileTelemetry({
      env: {
        EXPO_PUBLIC_TELEMETRY_ENDPOINT: 'https://telemetry.bubai.app/',
        EXPO_PUBLIC_TELEMETRY_SENTRY_KEY: 'pub_mobile_key',
        EXPO_PUBLIC_TELEMETRY_RELEASE: 'bubai-mobile@1.2.3',
        EXPO_PUBLIC_TELEMETRY_ENV: 'staging',
      },
      sentryAdapter,
    });

    expect(result.enabled).toBe(true);
    expect(result.sentryInitialized).toBe(true);
    expect(result.sentryPreset?.dsn).toBe('https://pub_mobile_key@telemetry.bubai.app/2');
    expect(capturedInitOptions).not.toBeNull();
    expect(capturedInitOptions!.dsn).toBe('https://pub_mobile_key@telemetry.bubai.app/2');
    expect(capturedInitOptions!.tracesSampleRate).toBe(0);
    expect(capturedInitOptions!.enableAutoSessionTracking).toBe(false);
    expect(capturedInitOptions!.replaysSessionSampleRate).toBe(0);
    expect(capturedInitOptions!.replaysOnErrorSampleRate).toBe(0);
    expect(capturedInitOptions!.profilesSampleRate).toBe(0);
    expect(capturedInitOptions!.sendClientReports).toBe(false);
    expect(capturedInitOptions!.release).toBe('bubai-mobile@1.2.3');
    expect(capturedInitOptions!.environment).toBe('staging');
    expect((capturedInitOptions!.initialScope as { tags: { app: string } }).tags.app).toBe(
      'mobile',
    );

    // beforeSend sanitizes sensitive fields and attaches bubai.turn_id
    setActiveMobileTurnId('turn_mobile_42');
    const beforeSend = capturedInitOptions!.beforeSend as (
      event: Record<string, unknown>,
    ) => Record<string, unknown> | null;
    const sanitizedEvent = beforeSend({
      message: 'Failed at /Users/alice/projects/bubai/app.ts with Bearer secretToken123',
      extra: {
        authorization: 'Bearer top-secret',
        message_content: 'private chat text',
      },
    });
    expect(sanitizedEvent).not.toBeNull();
    expect(String(sanitizedEvent!.message)).not.toContain('/Users/alice');
    expect(String(sanitizedEvent!.message)).not.toContain('secretToken123');
    expect((sanitizedEvent!.tags as Record<string, unknown>)['bubai.turn_id']).toBe(
      'turn_mobile_42',
    );
    expect((sanitizedEvent!.extra as Record<string, unknown>).authorization).toBe('[REDACTED]');
    expect((sanitizedEvent!.extra as Record<string, unknown>).message_content).toBe('[REDACTED]');

    // captureMobileException sanitizes extra metadata
    const evtId = captureMobileException(new Error('network'), {
      token: 'super-secret-token',
      filepath: '/Users/bob/Desktop/private.txt',
    });
    expect(evtId).toBe('sentry_evt_1');
    expect(captureException).toHaveBeenCalledTimes(1);
    const [, ctx] = captureException.mock.calls[0] as unknown as [
      unknown,
      { extra: Record<string, unknown> },
    ];
    expect(ctx.extra.token).toBe('[REDACTED]');
    expect(String(ctx.extra.filepath)).not.toContain('/Users/bob');

    identifyMobileUser('user_99', 'org_7');
    expect(setUser).toHaveBeenCalledWith({ id: 'user_99' });
    expect(setTag).toHaveBeenCalledWith('org_id', 'org_7');

    resetMobileTelemetry();
    expect(setUser).toHaveBeenCalledWith(null);
    expect(setTag).toHaveBeenCalledWith('org_id', '');
  });
});

describe('mobile telemetry PostHog preset & payload sanitization', () => {
  test('disables feature flags & replay and sanitizes sensitive fields, chat content, and paths', async () => {
    let capturedPosthogConfig: Record<string, unknown> | null = null;
    const capturedEvents: Array<{ event: string; props?: Record<string, unknown> }> = [];
    const identifyMock = mock(() => {});
    const resetMock = mock(() => {});
    const flushMock = mock(async () => {});

    const posthogAdapter: MobilePosthogAdapter = {
      capture: (event, props) => {
        capturedEvents.push({ event, props });
      },
      identify: identifyMock,
      reset: resetMock,
      flush: flushMock,
    };

    const result = initMobileTelemetry({
      env: {
        EXPO_PUBLIC_TELEMETRY_ENDPOINT: 'https://telemetry.bubai.app',
        EXPO_PUBLIC_TELEMETRY_POSTHOG_KEY: 'phc_mobile_key',
        EXPO_PUBLIC_TELEMETRY_RELEASE: '0.9.0',
      },
      platformOs: 'ios',
      createPosthogClient: (_apiKey, opts) => {
        capturedPosthogConfig = opts;
        return posthogAdapter;
      },
    });

    expect(result.enabled).toBe(true);
    expect(result.posthogInitialized).toBe(true);
    expect(capturedPosthogConfig).not.toBeNull();
    expect(capturedPosthogConfig!.host).toBe('https://telemetry.bubai.app');
    expect(capturedPosthogConfig!.preloadFeatureFlags).toBe(false);
    expect(capturedPosthogConfig!.sendFeatureFlagEvent).toBe(false);
    expect(capturedPosthogConfig!.enableSessionReplay).toBe(false);
    expect(capturedPosthogConfig!.disabled).toBe(false);

    // Blocked autocapture events must be dropped
    trackMobileEvent('$autocapture', { foo: 'bar' });
    expect(capturedEvents).toHaveLength(0);

    setActiveMobileTurnId('turn_abc_123');
    trackMobileEvent('message_sent', {
      has_attachments: true,
      attachment_count: 1,
      mentions_agent: true,
      // Intentionally pass sensitive/forbidden keys to verify sanitizer enforcement
      authorization: 'Bearer secret_jwt_token',
      password: 'my-password',
      message_content: 'DO NOT LEAK THIS MESSAGE',
      prompt: 'DO NOT LEAK THIS PROMPT',
      file_path: '/Users/alice/Documents/secret.pdf',
      url: 'https://bubai.app/api/files?token=abc123&sign=xyz&safe=1',
    });

    expect(capturedEvents).toHaveLength(1);
    const { event, props } = capturedEvents[0]!;
    expect(event).toBe('message_sent');
    expect(props?.$lib).toBe('bubai-mobile');
    expect(props?.$os).toBe('ios');
    expect(props?.$lib_version).toBe('0.9.0');
    expect(props?.['bubai.turn_id']).toBe('turn_abc_123');
    expect(props?.has_attachments).toBe(true);
    expect(props?.attachment_count).toBe(1);
    expect(props?.mentions_agent).toBe(true);
    expect(props?.authorization).toBe('[REDACTED]');
    expect(props?.password).toBe('[REDACTED]');
    expect(props?.message_content).toBe('[REDACTED]');
    expect(props?.prompt).toBe('[REDACTED]');
    expect(String(props?.file_path)).not.toContain('/Users/alice');
    expect(String(props?.url)).not.toContain('abc123');
    expect(String(props?.url)).not.toContain('xyz');
    expect(String(props?.url)).toContain('safe=1');

    identifyMobileUser('u_42', 'org_88');
    expect(identifyMock).toHaveBeenCalledTimes(1);
    const [identifiedId, traits] = identifyMock.mock.calls[0] as unknown as [
      string,
      Record<string, unknown>,
    ];
    expect(identifiedId).toBe('u_42');
    expect(traits.$lib).toBe('bubai-mobile');
    expect(traits.$os).toBe('ios');
    expect(traits.org_id).toBe('org_88');

    resetMobileTelemetry();
    expect(resetMock).toHaveBeenCalledTimes(1);

    await flushMobileTelemetry();
    expect(flushMock).toHaveBeenCalledTimes(1);
  });
});

describe('createMobileTracedFetch', () => {
  test('injects X-Request-Id and traceparent only for target apiBaseUrl and leaves external URLs untouched', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const baseFetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      calls.push({ url, init });
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'x-request-id': 'req_server_echo' },
      });
    }) as unknown as typeof fetch;

    setActiveMobileTurnId('turn_trace_9');
    const tracedFetch = createMobileTracedFetch('https://bubai.app', baseFetch);

    // 1. Target API request gets X-Request-Id, valid W3C traceparent, and X-Bubai-Turn-Id
    await tracedFetch('https://bubai.app/api/v1/bootstrap', {
      method: 'GET',
      headers: { Authorization: 'Bearer keep-me' },
    });

    expect(calls).toHaveLength(1);
    const apiHeaders = new Headers(calls[0]!.init?.headers);
    const reqId = apiHeaders.get('x-request-id');
    const traceparent = apiHeaders.get('traceparent');
    expect(reqId).toBeTruthy();
    expect(reqId!.startsWith('req_')).toBe(true);
    expect(parseTraceparent(traceparent)).not.toBeNull();
    expect(apiHeaders.get('x-bubai-turn-id')).toBe('turn_trace_9');
    expect(apiHeaders.get('authorization')).toBe('Bearer keep-me');
    expect(getLastMobileRequestId()).toBe('req_server_echo');

    // 2. External CDN / presigned R2 URL is passed through untouched
    const externalInit: RequestInit = {
      method: 'PUT',
      headers: { 'Content-Type': 'image/png' },
    };
    await tracedFetch('https://r2-cdn.external.example.com/uploads/photo.png?sig=123', externalInit);

    expect(calls).toHaveLength(2);
    expect(calls[1]!.init).toBe(externalInit);
    const extHeaders = new Headers(calls[1]!.init?.headers);
    expect(extHeaders.get('x-request-id')).toBeNull();
    expect(extHeaders.get('traceparent')).toBeNull();
    expect(extHeaders.get('x-bubai-turn-id')).toBeNull();
  });
});
