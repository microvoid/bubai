import { beforeEach, describe, expect, test } from 'bun:test';
import {
  parsePerfSampleRate,
  resolveWebTelemetryConfig,
  type ResolvedWebTelemetryConfig,
} from './config';
import {
  shouldOptOutPosthogUserAgentFilter,
  type TrackPosthogEventOptions,
} from './posthog';
import {
  buildPageLoadTimingProps,
  buildWebVitalProps,
  extractSafeElementTag,
  initWebVitals,
  resetWebVitalsForTest,
  sanitizePerformancePathname,
  type WebVitalMetricInput,
  type WebVitalsDeps,
} from './web-vitals';

function createBaseConfig(
  overrides: Partial<ResolvedWebTelemetryConfig> = {},
): ResolvedWebTelemetryConfig {
  return {
    enabled: true,
    endpoint: 'https://telemetry.bubai.app',
    app: 'web',
    projectId: 1,
    sentryKey: 'pub_sentry_key',
    posthogKey: 'phc_bubai_test',
    release: 'bubai-web@0.1.0',
    environment: 'test',
    perfSampleRate: 1,
    ...overrides,
  };
}

function createHarness(options?: {
  pathname?: string;
  readyState?: DocumentReadyState;
  visibilityState?: DocumentVisibilityState;
  navEntries?: Array<Partial<PerformanceNavigationTiming>>;
  random?: () => number;
}) {
  const tracked: Array<{
    event: string;
    properties?: Record<string, unknown>;
    options?: TrackPosthogEventOptions;
  }> = [];
  const callbacks: Record<string, Array<(metric: WebVitalMetricInput) => void>> = {
    LCP: [],
    INP: [],
    CLS: [],
    FCP: [],
    TTFB: [],
  };
  const registerCounts = { LCP: 0, INP: 0, CLS: 0, FCP: 0, TTFB: 0 };
  const loadListeners: Array<() => void> = [];
  const visibilityListeners = new Set<() => void>();
  const scheduledTasks: Array<() => void> = [];
  let currentPathname = options?.pathname ?? '/c/550e8400-e29b-41d4-a716-446655440000?token=secret#msg-1';
  let currentVisibilityState: DocumentVisibilityState = options?.visibilityState ?? 'visible';

  const docStub = {
    get readyState() {
      return options?.readyState ?? 'complete';
    },
    get visibilityState() {
      return currentVisibilityState;
    },
    addEventListener: ((type: string, listener: EventListenerOrEventListenerObject) => {
      if (type === 'visibilitychange' && typeof listener === 'function') {
        visibilityListeners.add(listener as () => void);
      }
    }) as Document['addEventListener'],
    removeEventListener: ((type: string, listener: EventListenerOrEventListenerObject) => {
      if (type === 'visibilitychange' && typeof listener === 'function') {
        visibilityListeners.delete(listener as () => void);
      }
    }) as Document['removeEventListener'],
  };

  const deps: WebVitalsDeps = {
    onLCP: ((cb: (metric: WebVitalMetricInput) => void) => {
      registerCounts.LCP += 1;
      callbacks.LCP.push(cb);
    }) as WebVitalsDeps['onLCP'],
    onINP: ((cb: (metric: WebVitalMetricInput) => void) => {
      registerCounts.INP += 1;
      callbacks.INP.push(cb);
    }) as WebVitalsDeps['onINP'],
    onCLS: ((cb: (metric: WebVitalMetricInput) => void) => {
      registerCounts.CLS += 1;
      callbacks.CLS.push(cb);
    }) as WebVitalsDeps['onCLS'],
    onFCP: ((cb: (metric: WebVitalMetricInput) => void) => {
      registerCounts.FCP += 1;
      callbacks.FCP.push(cb);
    }) as WebVitalsDeps['onFCP'],
    onTTFB: ((cb: (metric: WebVitalMetricInput) => void) => {
      registerCounts.TTFB += 1;
      callbacks.TTFB.push(cb);
    }) as WebVitalsDeps['onTTFB'],
    trackEvent: (event, properties, trackOptions) => {
      tracked.push(
        trackOptions !== undefined
          ? { event, properties, options: trackOptions }
          : { event, properties },
      );
    },
    random: options?.random ?? (() => 0.99),
    getPathname: () => currentPathname,
    getPerformance: () => ({
      getEntriesByType: (type: string) =>
        type === 'navigation' ? ((options?.navEntries ?? []) as PerformanceEntryList) : [],
    }),
    getDocument: () => docStub,
    getWindow: () => ({
      addEventListener: ((type: string, listener: EventListenerOrEventListenerObject) => {
        if (type === 'load' && typeof listener === 'function') {
          loadListeners.push(() => listener(new Event('load')));
        }
      }) as Window['addEventListener'],
    }),
    scheduleTask: (cb) => {
      scheduledTasks.push(cb);
    },
  };

  return {
    deps,
    tracked,
    callbacks,
    registerCounts,
    loadListeners,
    visibilityListeners,
    scheduledTasks,
    setPathname: (next: string) => {
      currentPathname = next;
    },
    setVisibilityState: (next: DocumentVisibilityState) => {
      currentVisibilityState = next;
      for (const listener of [...visibilityListeners]) {
        listener();
      }
    },
    flushTasks: () => {
      while (scheduledTasks.length > 0) {
        const fn = scheduledTasks.shift();
        fn?.();
      }
    },
    fireLoad: () => {
      for (const listener of [...loadListeners]) {
        listener();
      }
    },
  };
}

describe('perfSampleRate config parsing', () => {
  test('defaults to 1, falls back to 1 on invalid values, and clamps valid numbers to [0, 1]', () => {
    expect(parsePerfSampleRate(undefined)).toBe(1);
    expect(parsePerfSampleRate(null)).toBe(1);
    expect(parsePerfSampleRate('')).toBe(1);
    expect(parsePerfSampleRate('   ')).toBe(1);
    expect(parsePerfSampleRate('invalid')).toBe(1);
    expect(parsePerfSampleRate(Number.NaN)).toBe(1);
    expect(parsePerfSampleRate(Number.POSITIVE_INFINITY)).toBe(1);
    expect(parsePerfSampleRate(Number.NEGATIVE_INFINITY)).toBe(1);

    expect(parsePerfSampleRate(0)).toBe(0);
    expect(parsePerfSampleRate('0')).toBe(0);
    expect(parsePerfSampleRate(-0.25)).toBe(0);
    expect(parsePerfSampleRate('-5')).toBe(0);
    expect(parsePerfSampleRate(0.35)).toBe(0.35);
    expect(parsePerfSampleRate('0.5')).toBe(0.5);
    expect(parsePerfSampleRate(1)).toBe(1);
    expect(parsePerfSampleRate('1')).toBe(1);
    expect(parsePerfSampleRate(1.5)).toBe(1);
    expect(parsePerfSampleRate('99')).toBe(1);
  });

  test('resolveWebTelemetryConfig defaults perfSampleRate to 1 and respects runtimeOverride=0', () => {
    const prevWindow = (globalThis as { window?: unknown }).window;
    try {
      (globalThis as { window?: unknown }).window = {
        __BUBAI_TELEMETRY_CONFIG__: {
          endpoint: 'https://telemetry.bubai.app',
          posthogKey: 'phc_test',
        },
      };
      expect(resolveWebTelemetryConfig().perfSampleRate).toBe(1);

      (globalThis as { window?: unknown }).window = {
        __BUBAI_TELEMETRY_CONFIG__: {
          endpoint: 'https://telemetry.bubai.app',
          posthogKey: 'phc_test',
          perfSampleRate: 0,
        },
      };
      expect(resolveWebTelemetryConfig().perfSampleRate).toBe(0);
    } finally {
      if (prevWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window?: unknown }).window = prevWindow;
      }
    }
  });
});

describe('sanitizePerformancePathname', () => {
  test('strips query/hash, collapses UUID/numeric/long mixed IDs to :id, and preserves static slugs', () => {
    expect(
      sanitizePerformancePathname(
        '/c/550e8400-e29b-41d4-a716-446655440000/messages/98765?token=secret&tab=chat#bottom',
      ),
    ).toBe('/c/:id/messages/:id');

    expect(
      sanitizePerformancePathname('/w/cm3a8f9k20001abc123def456/channel-preferences/'),
    ).toBe('/w/:id/channel-preferences');

    expect(
      sanitizePerformancePathname('https://bubai.app/dm/usr_01J9XYZ1234567890?auth=leak'),
    ).toBe('/dm/:id');

    expect(sanitizePerformancePathname('/Users/alice/workspace/file')).toBe('~/workspace/file');
    expect(sanitizePerformancePathname('')).toBe('/');
    expect(sanitizePerformancePathname(undefined)).toBe('/');
  });
});

describe('web-vitals safe attribution extraction', () => {
  test('extractSafeElementTag returns only lowercase tag names and strips IDs/classes/PII', () => {
    expect(
      extractSafeElementTag({
        lcpEntry: {
          element: { tagName: 'H1' } as unknown as Element,
        } as LargestContentfulPaint,
        target: 'div#secret-user-alice>h1.private-msg',
      }),
    ).toBe('h1');

    expect(
      extractSafeElementTag({
        target: 'html>body>div#root>main>img.avatar-alice',
      }),
    ).toBe('img');

    expect(
      extractSafeElementTag({
        target: '#user-alice-123',
      }),
    ).toBeUndefined();

    expect(extractSafeElementTag(undefined)).toBeUndefined();
  });

  test('buildWebVitalProps attaches safe LCP/FCP/TTFB/INP attribution fields without leaking text, URLs, or selectors', () => {
    const lcpProps = buildWebVitalProps(
      {
        name: 'LCP',
        value: 2134.567,
        rating: 'good',
        delta: 2134.567,
        navigationType: 'navigate',
        attribution: {
          timeToFirstByte: 145.678,
          resourceLoadDelay: 320.123,
          resourceLoadDuration: 410.999,
          elementRenderDelay: 1257.767,
          target: 'html>body>div#root>main>h1.secret-headline',
          url: 'https://cdn.example.com/private-user-avatar.png?token=secret',
        },
      },
      '/',
    );

    expect(lcpProps).toEqual({
      name: 'LCP',
      value: 2134.57,
      rating: 'good',
      delta: 2134.57,
      navigation_type: 'navigate',
      pathname: '/',
      lcp_ttfb_ms: 145.68,
      lcp_load_delay_ms: 320.12,
      lcp_load_duration_ms: 411,
      lcp_render_delay_ms: 1257.77,
      lcp_element_tag: 'h1',
    });
    expect(JSON.stringify(lcpProps)).not.toContain('secret');
    expect(JSON.stringify(lcpProps)).not.toContain('private-user-avatar');

    const fcpProps = buildWebVitalProps(
      {
        name: 'FCP',
        value: 812.345,
        rating: 'good',
        attribution: {
          timeToFirstByte: 112.444,
          firstByteToFCP: 699.901,
          loadState: 'dom-interactive',
        },
      },
      '/app',
    );
    expect(fcpProps).toEqual({
      name: 'FCP',
      value: 812.35,
      rating: 'good',
      pathname: '/app',
      fcp_ttfb_ms: 112.44,
      fcp_first_byte_to_fcp_ms: 699.9,
      fcp_load_state: 'dom-interactive',
    });

    const ttfbProps = buildWebVitalProps(
      {
        name: 'TTFB',
        value: 180.5,
        rating: 'good',
        attribution: {
          waitingDuration: 12.34,
          dnsDuration: 15.67,
          connectionDuration: 42.11,
          requestDuration: 110.38,
        },
      },
      '/',
    );
    expect(ttfbProps).toEqual({
      name: 'TTFB',
      value: 180.5,
      rating: 'good',
      pathname: '/',
      ttfb_waiting_ms: 12.34,
      ttfb_dns_ms: 15.67,
      ttfb_connection_ms: 42.11,
      ttfb_request_ms: 110.38,
    });

    const inpProps = buildWebVitalProps(
      {
        name: 'INP',
        value: 132.4,
        rating: 'good',
        attribution: {
          inputDelay: 22.15,
          processingDuration: 84.25,
          presentationDelay: 26,
          interactionType: 'pointer',
          loadState: 'complete',
          interactionTarget: 'button#secret-send-btn',
        } as Record<string, unknown>,
      },
      '/c/general',
    );
    expect(inpProps).toEqual({
      name: 'INP',
      value: 132.4,
      rating: 'good',
      pathname: '/c/general',
      inp_input_delay_ms: 22.15,
      inp_processing_ms: 84.25,
      inp_presentation_delay_ms: 26,
      inp_interaction_type: 'pointer',
      inp_load_state: 'complete',
    });
    expect(JSON.stringify(inpProps)).not.toContain('secret-send-btn');
  });
});

describe('initWebVitals', () => {
  beforeEach(() => {
    resetWebVitalsForTest();
  });

  test('collects 100% by default (perfSampleRate=1) without consulting random', () => {
    let randomCalled = false;
    const harness = createHarness({
      random: () => {
        randomCalled = true;
        return 0.9999;
      },
      navEntries: [
        {
          startTime: 0,
          responseStart: 110.234,
          domContentLoadedEventEnd: 420.567,
          loadEventEnd: 890.987,
          transferSize: 65432,
          type: 'navigate',
        },
      ],
    });

    const ok = initWebVitals(createBaseConfig({ perfSampleRate: 1 }), harness.deps);
    expect(ok).toBe(true);
    expect(randomCalled).toBe(false);
    expect(harness.registerCounts).toEqual({ LCP: 1, INP: 1, CLS: 1, FCP: 1, TTFB: 1 });
  });

  test('does not collect when sampleRate=0, disabled, or posthogKey missing', () => {
    const h1 = createHarness();
    expect(initWebVitals(createBaseConfig({ perfSampleRate: 0 }), h1.deps)).toBe(false);
    expect(h1.registerCounts).toEqual({ LCP: 0, INP: 0, CLS: 0, FCP: 0, TTFB: 0 });
    expect(h1.tracked).toHaveLength(0);

    const h2 = createHarness();
    expect(initWebVitals(createBaseConfig({ enabled: false }), h2.deps)).toBe(false);
    expect(h2.registerCounts).toEqual({ LCP: 0, INP: 0, CLS: 0, FCP: 0, TTFB: 0 });

    const h3 = createHarness();
    expect(initWebVitals(createBaseConfig({ posthogKey: '' }), h3.deps)).toBe(false);
    expect(h3.registerCounts).toEqual({ LCP: 0, INP: 0, CLS: 0, FCP: 0, TTFB: 0 });
  });

  test('applies session-level sampling when 0 < perfSampleRate < 1', () => {
    const sampledOut = createHarness({ random: () => 0.75 });
    expect(initWebVitals(createBaseConfig({ perfSampleRate: 0.5 }), sampledOut.deps)).toBe(false);
    expect(sampledOut.registerCounts).toEqual({ LCP: 0, INP: 0, CLS: 0, FCP: 0, TTFB: 0 });
    // Session decision is sticky until reset
    expect(initWebVitals(createBaseConfig({ perfSampleRate: 0.5 }), sampledOut.deps)).toBe(false);

    resetWebVitalsForTest();
    const sampledIn = createHarness({ random: () => 0.25 });
    expect(initWebVitals(createBaseConfig({ perfSampleRate: 0.5 }), sampledIn.deps)).toBe(true);
    expect(sampledIn.registerCounts).toEqual({ LCP: 1, INP: 1, CLS: 1, FCP: 1, TTFB: 1 });
  });

  test('locks entryPathname for FCP/LCP/TTFB/page_load_timing while keeping live pathname for INP/CLS after SPA navigation', () => {
    const harness = createHarness({
      readyState: 'interactive',
      pathname: '/c/550e8400-e29b-41d4-a716-446655440000/thread/42?token=secret#top',
      navEntries: [
        {
          startTime: 0,
          responseStart: 92.345,
          domContentLoadedEventEnd: 340.5,
          loadEventEnd: 780.25,
          transferSize: 32000,
          type: 'navigate',
        },
      ],
    });

    expect(initWebVitals(createBaseConfig(), harness.deps)).toBe(true);

    // Simulate SPA route transition BEFORE initial-load vitals & load event finish reporting.
    harness.setPathname('/dm/cm3a8f9k20001abc123def456?sign=leak');

    harness.callbacks.LCP[0]?.({
      name: 'LCP',
      value: 1842.6789,
      rating: 'good',
      delta: 1842.6789,
      navigationType: 'navigate',
      attribution: {
        timeToFirstByte: 92.345,
        resourceLoadDelay: 0,
        resourceLoadDuration: 0,
        elementRenderDelay: 1750.333,
        target: 'main>h1.channel-title',
      },
    });
    harness.callbacks.FCP[0]?.({
      name: 'FCP',
      value: 632.999,
      rating: 'good',
      delta: 632.999,
      navigationType: 'navigate',
    });
    harness.callbacks.TTFB[0]?.({
      name: 'TTFB',
      value: 92.345,
      rating: 'good',
      delta: 92.345,
      navigationType: 'back-forward',
    });
    harness.callbacks.INP[0]?.({
      name: 'INP',
      value: 215.444,
      rating: 'needs-improvement',
      delta: 15.126,
      navigationType: 'navigate',
    });
    harness.callbacks.CLS[0]?.({
      name: 'CLS',
      value: 0.045678,
      rating: 'good',
      delta: 0.012349,
      navigationType: 'reload',
    });

    harness.fireLoad();
    harness.flushTasks();

    expect(harness.tracked).toEqual([
      {
        event: 'web_vital',
        properties: {
          name: 'LCP',
          value: 1842.68,
          rating: 'good',
          delta: 1842.68,
          navigation_type: 'navigate',
          pathname: '/c/:id/thread/:id',
          lcp_ttfb_ms: 92.35,
          lcp_load_delay_ms: 0,
          lcp_load_duration_ms: 0,
          lcp_render_delay_ms: 1750.33,
          lcp_element_tag: 'h1',
        },
      },
      {
        event: 'web_vital',
        properties: {
          name: 'FCP',
          value: 633,
          rating: 'good',
          delta: 633,
          navigation_type: 'navigate',
          pathname: '/c/:id/thread/:id',
        },
      },
      {
        event: 'web_vital',
        properties: {
          name: 'TTFB',
          value: 92.35,
          rating: 'good',
          delta: 92.35,
          navigation_type: 'back-forward',
          pathname: '/c/:id/thread/:id',
        },
      },
      {
        event: 'web_vital',
        properties: {
          name: 'INP',
          value: 215.44,
          rating: 'needs-improvement',
          delta: 15.13,
          navigation_type: 'navigate',
          pathname: '/dm/:id',
        },
      },
      {
        event: 'web_vital',
        properties: {
          name: 'CLS',
          value: 0.0457,
          rating: 'good',
          delta: 0.0123,
          navigation_type: 'reload',
          pathname: '/dm/:id',
        },
      },
      {
        event: 'page_load_timing',
        properties: {
          ttfb_ms: 92.35,
          dom_content_loaded_ms: 340.5,
          load_ms: 780.25,
          transfer_size: 32000,
          navigation_type: 'navigate',
          pathname: '/c/:id/thread/:id',
        },
      },
    ]);
  });

  test('reports page_load_timing once after readyState complete or window load, filtering invalid numbers', () => {
    // Case 1: document already complete -> scheduled immediately
    const completeHarness = createHarness({
      readyState: 'complete',
      pathname: '/w/12345/channels/550e8400-e29b-41d4-a716-446655440000?code=secret',
      navEntries: [
        {
          startTime: 10,
          responseStart: 95.456,
          domContentLoadedEventEnd: 410.123,
          loadEventEnd: 1010.789,
          transferSize: 128000,
          type: 'navigate',
        },
      ],
    });

    expect(initWebVitals(createBaseConfig(), completeHarness.deps)).toBe(true);
    expect(completeHarness.tracked).toHaveLength(0);
    completeHarness.flushTasks();

    expect(completeHarness.tracked).toEqual([
      {
        event: 'page_load_timing',
        properties: {
          ttfb_ms: 85.46,
          dom_content_loaded_ms: 400.12,
          load_ms: 1000.79,
          transfer_size: 128000,
          navigation_type: 'navigate',
          pathname: '/w/:id/channels/:id',
        },
      },
    ]);

    // Case 2: document still loading -> waits for window load event, then schedules task
    resetWebVitalsForTest();
    const loadingHarness = createHarness({
      readyState: 'interactive',
      pathname: '/settings',
      navEntries: [
        {
          startTime: 0,
          responseStart: -5, // invalid negative -> omitted
          domContentLoadedEventEnd: Number.NaN, // invalid NaN -> omitted
          loadEventEnd: Number.POSITIVE_INFINITY, // invalid Infinity -> omitted
          transferSize: 4096,
          type: 'reload',
        },
      ],
    });

    expect(initWebVitals(createBaseConfig(), loadingHarness.deps)).toBe(true);
    expect(loadingHarness.loadListeners).toHaveLength(1);
    expect(loadingHarness.scheduledTasks).toHaveLength(0);

    loadingHarness.fireLoad();
    loadingHarness.flushTasks();

    expect(loadingHarness.tracked).toEqual([
      {
        event: 'page_load_timing',
        properties: {
          transfer_size: 4096,
          navigation_type: 'reload',
          pathname: '/settings',
        },
      },
    ]);

    // Pure builder returns null when all numeric fields are invalid/missing
    expect(
      buildPageLoadTimingProps({
        responseStart: -1,
        domContentLoadedEventEnd: Number.NaN,
        loadEventEnd: Number.POSITIVE_INFINITY,
        transferSize: -10,
      }),
    ).toBeNull();
  });

  test('suppresses page_load_timing when tab starts hidden or becomes hidden before load completes', () => {
    // Case 1: tab opened in background (initially hidden), then foregrounded later
    const initialHiddenHarness = createHarness({
      readyState: 'interactive',
      visibilityState: 'hidden',
      pathname: '/',
      navEntries: [
        {
          startTime: 0,
          responseStart: 120,
          domContentLoadedEventEnd: 800,
          loadEventEnd: 45000,
          transferSize: 16000,
          type: 'navigate',
        },
      ],
    });

    expect(initWebVitals(createBaseConfig(), initialHiddenHarness.deps)).toBe(true);
    initialHiddenHarness.setVisibilityState('visible');
    initialHiddenHarness.fireLoad();
    initialHiddenHarness.flushTasks();
    expect(initialHiddenHarness.tracked.filter((item) => item.event === 'page_load_timing')).toHaveLength(0);

    // Case 2: tab starts visible, gets backgrounded during load, then foregrounded again
    resetWebVitalsForTest();
    const midLoadHiddenHarness = createHarness({
      readyState: 'interactive',
      visibilityState: 'visible',
      pathname: '/app',
      navEntries: [
        {
          startTime: 0,
          responseStart: 120,
          domContentLoadedEventEnd: 900,
          loadEventEnd: 30000,
          transferSize: 16000,
          type: 'navigate',
        },
      ],
    });

    expect(initWebVitals(createBaseConfig(), midLoadHiddenHarness.deps)).toBe(true);
    expect(midLoadHiddenHarness.visibilityListeners.size).toBe(1);
    midLoadHiddenHarness.setVisibilityState('hidden');
    midLoadHiddenHarness.setVisibilityState('visible');
    midLoadHiddenHarness.fireLoad();
    midLoadHiddenHarness.flushTasks();
    expect(midLoadHiddenHarness.tracked.filter((item) => item.event === 'page_load_timing')).toHaveLength(0);
    expect(midLoadHiddenHarness.visibilityListeners.size).toBe(0);
  });

  test('is idempotent and prevents duplicate callback or load listener registration', () => {
    const harness = createHarness({
      readyState: 'interactive',
      navEntries: [
        {
          startTime: 0,
          responseStart: 50,
          domContentLoadedEventEnd: 200,
          loadEventEnd: 500,
          transferSize: 1024,
          type: 'navigate',
        },
      ],
    });

    expect(initWebVitals(createBaseConfig(), harness.deps)).toBe(true);
    expect(initWebVitals(createBaseConfig(), harness.deps)).toBe(true);

    expect(harness.registerCounts).toEqual({ LCP: 1, INP: 1, CLS: 1, FCP: 1, TTFB: 1 });
    expect(harness.loadListeners).toHaveLength(1);

    harness.fireLoad();
    harness.fireLoad();
    harness.flushTasks();
    expect(harness.tracked.filter((item) => item.event === 'page_load_timing')).toHaveLength(1);
  });

  test('does not throw when observers or performance APIs throw', () => {
    const harness = createHarness();
    const throwingDeps: WebVitalsDeps = {
      ...harness.deps,
      onLCP: (() => {
        throw new Error('PerformanceObserver unsupported');
      }) as WebVitalsDeps['onLCP'],
      getPerformance: () => {
        throw new Error('performance blocked');
      },
    };

    expect(() => initWebVitals(createBaseConfig(), throwingDeps)).not.toThrow();
    expect(() => harness.flushTasks()).not.toThrow();
    // Other metrics still registered despite onLCP throwing
    expect(harness.registerCounts.INP).toBe(1);
    expect(harness.registerCounts.CLS).toBe(1);
    expect(harness.registerCounts.FCP).toBe(1);
    expect(harness.registerCounts.TTFB).toBe(1);
  });

  test('flushes web_vital immediately via sendBeacon when document.visibilityState is hidden, and omits options when visible', () => {
    const harness = createHarness({
      pathname: '/c/general',
      visibilityState: 'visible',
    });

    expect(initWebVitals(createBaseConfig(), harness.deps)).toBe(true);

    // Visible: normal batched capture (no sendInstantly / transport option)
    harness.callbacks.FCP[0]?.({
      name: 'FCP',
      value: 412.5,
      rating: 'good',
      delta: 412.5,
      navigationType: 'navigate',
    });

    // Hidden (pagehide / tab backgrounding): immediate flush via sendBeacon
    harness.setVisibilityState('hidden');
    harness.callbacks.CLS[0]?.({
      name: 'CLS',
      value: 0.0123,
      rating: 'good',
      delta: 0.0123,
      navigationType: 'navigate',
    });
    harness.callbacks.INP[0]?.({
      name: 'INP',
      value: 148.2,
      rating: 'good',
      delta: 148.2,
      navigationType: 'navigate',
    });

    expect(harness.tracked).toHaveLength(3);
    expect(harness.tracked[0]?.options).toBeUndefined();
    expect(harness.tracked[1]?.options).toEqual({
      sendInstantly: true,
      transport: 'sendBeacon',
    });
    expect(harness.tracked[2]?.options).toEqual({
      sendInstantly: true,
      transport: 'sendBeacon',
    });
  });
});

describe('shouldOptOutPosthogUserAgentFilter', () => {
  test('opts out in preview/non-production or localhost endpoints, and keeps bot filter enabled in production', () => {
    expect(
      shouldOptOutPosthogUserAgentFilter({
        environment: 'preview',
        endpoint: 'https://telemetry-preview.bubai.app',
      }),
    ).toBe(true);

    expect(
      shouldOptOutPosthogUserAgentFilter({
        environment: 'development',
        endpoint: 'https://telemetry.bubai.app',
      }),
    ).toBe(true);

    expect(
      shouldOptOutPosthogUserAgentFilter({
        environment: 'production',
        endpoint: 'http://127.0.0.1:8787',
      }),
    ).toBe(true);

    expect(
      shouldOptOutPosthogUserAgentFilter({
        environment: 'production',
        endpoint: 'http://localhost:8787',
      }),
    ).toBe(true);

    expect(
      shouldOptOutPosthogUserAgentFilter({
        environment: 'production',
        endpoint: 'https://telemetry.bubai.app',
      }),
    ).toBe(false);
  });
});
