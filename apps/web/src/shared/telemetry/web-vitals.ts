import { sanitizeString, type TelemetryEventPropsMap } from '@bubai/telemetry';
import { onCLS, onFCP, onINP, onLCP, onTTFB, type Metric } from 'web-vitals';
import type { ResolvedWebTelemetryConfig } from './config';
import { trackPosthogEvent } from './posthog';

const UUID_SEGMENT_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NUMERIC_SEGMENT_RE = /^\d+$/;
const LONG_MIXED_ID_SEGMENT_RE = /^[A-Za-z0-9_-]{16,}$/;
const HAS_ALPHA_RE = /[A-Za-z]/;
const HAS_DIGIT_RE = /\d/;

export type WebVitalMetricInput = Pick<Metric, 'name' | 'value' | 'rating'> &
  Partial<Pick<Metric, 'delta' | 'navigationType'>>;

export interface WebVitalsDeps {
  onLCP?: typeof onLCP;
  onINP?: typeof onINP;
  onCLS?: typeof onCLS;
  onFCP?: typeof onFCP;
  onTTFB?: typeof onTTFB;
  trackEvent?: typeof trackPosthogEvent;
  random?: () => number;
  getPathname?: () => string;
  getPerformance?: () => Pick<Performance, 'getEntriesByType'> | undefined;
  getDocument?: () =>
    | (Pick<Document, 'readyState'> & Partial<Pick<Document, 'visibilityState'>>)
    | undefined;
  getWindow?: () => Pick<Window, 'addEventListener'> | undefined;
  scheduleTask?: (cb: () => void) => void;
}

let webVitalsInitialized = false;
let webVitalsSampledOut = false;

export function resetWebVitalsForTest(): void {
  webVitalsInitialized = false;
  webVitalsSampledOut = false;
}

export function roundNumber(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  const rounded = Math.round(value * factor) / factor;
  return Object.is(rounded, -0) ? 0 : rounded;
}

export function roundWebVitalValue(
  name: TelemetryEventPropsMap['web_vital']['name'],
  value: number,
): number {
  return roundNumber(value, name === 'CLS' ? 4 : 2);
}

function isDynamicIdSegment(segment: string): boolean {
  if (!segment) return false;
  if (UUID_SEGMENT_RE.test(segment)) return true;
  if (NUMERIC_SEGMENT_RE.test(segment)) return true;
  if (
    LONG_MIXED_ID_SEGMENT_RE.test(segment) &&
    HAS_ALPHA_RE.test(segment) &&
    HAS_DIGIT_RE.test(segment)
  ) {
    return true;
  }
  return false;
}

export function sanitizePerformancePathname(rawPath: string | undefined): string {
  try {
    if (typeof rawPath !== 'string') return '/';
    let path = rawPath.trim();
    if (!path) return '/';

    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(path)) {
      try {
        path = new URL(path).pathname;
      } catch {
        // Fall through to manual stripping
      }
    }

    const hashIdx = path.indexOf('#');
    if (hashIdx >= 0) {
      path = path.slice(0, hashIdx);
    }
    const queryIdx = path.indexOf('?');
    if (queryIdx >= 0) {
      path = path.slice(0, queryIdx);
    }

    path = path.trim();
    if (!path) return '/';

    const normalizedSegments = path
      .split('/')
      .filter((segment) => segment.length > 0)
      .map((segment) => (isDynamicIdSegment(segment) ? ':id' : segment));

    const collapsed = normalizedSegments.length > 0 ? `/${normalizedSegments.join('/')}` : '/';
    const sanitized = sanitizeString(collapsed, 256);
    return sanitized || '/';
  } catch {
    return '/';
  }
}

function toNonNegativeFinite(value: unknown, decimals: number): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return undefined;
  }
  return roundNumber(value, decimals);
}

export function buildWebVitalProps(
  metric: WebVitalMetricInput,
  pathname?: string,
): TelemetryEventPropsMap['web_vital'] | null {
  if (!Number.isFinite(metric.value)) {
    return null;
  }

  const props: TelemetryEventPropsMap['web_vital'] = {
    name: metric.name,
    value: roundWebVitalValue(metric.name, metric.value),
    rating: metric.rating,
    pathname: sanitizePerformancePathname(pathname),
  };

  if (typeof metric.delta === 'number' && Number.isFinite(metric.delta)) {
    props.delta = roundWebVitalValue(metric.name, metric.delta);
  }

  if (typeof metric.navigationType === 'string' && metric.navigationType.trim()) {
    props.navigation_type = sanitizeString(metric.navigationType.trim(), 64);
  }

  return props;
}

export function buildPageLoadTimingProps(
  entry: Partial<PerformanceNavigationTiming> | null | undefined,
  pathname?: string,
): TelemetryEventPropsMap['page_load_timing'] | null {
  if (!entry || typeof entry !== 'object') {
    return null;
  }

  const baseStart =
    typeof entry.startTime === 'number' && Number.isFinite(entry.startTime) && entry.startTime >= 0
      ? entry.startTime
      : 0;

  const ttfbMs =
    typeof entry.responseStart === 'number' &&
    !(entry.responseStart === 0 && typeof entry.fetchStart === 'number' && entry.fetchStart > 0)
      ? toNonNegativeFinite(entry.responseStart - baseStart, 2)
      : undefined;

  const domContentLoadedMs =
    typeof entry.domContentLoadedEventEnd === 'number' &&
    !(
      entry.domContentLoadedEventEnd === 0 &&
      typeof entry.domContentLoadedEventStart === 'number' &&
      entry.domContentLoadedEventStart > 0
    )
      ? toNonNegativeFinite(entry.domContentLoadedEventEnd - baseStart, 2)
      : undefined;

  const loadMs =
    typeof entry.loadEventEnd === 'number' &&
    !(
      entry.loadEventEnd === 0 &&
      typeof entry.loadEventStart === 'number' &&
      entry.loadEventStart > 0
    )
      ? toNonNegativeFinite(entry.loadEventEnd - baseStart, 2)
      : undefined;

  const transferSize = toNonNegativeFinite(entry.transferSize, 0);

  if (
    ttfbMs === undefined &&
    domContentLoadedMs === undefined &&
    loadMs === undefined &&
    transferSize === undefined
  ) {
    return null;
  }

  const props: TelemetryEventPropsMap['page_load_timing'] = {
    ...(ttfbMs !== undefined ? { ttfb_ms: ttfbMs } : {}),
    ...(domContentLoadedMs !== undefined ? { dom_content_loaded_ms: domContentLoadedMs } : {}),
    ...(loadMs !== undefined ? { load_ms: loadMs } : {}),
    ...(transferSize !== undefined ? { transfer_size: transferSize } : {}),
    ...(typeof entry.type === 'string' && entry.type.trim()
      ? { navigation_type: sanitizeString(entry.type.trim(), 64) }
      : {}),
    pathname: sanitizePerformancePathname(pathname),
  };

  return props;
}

export function initWebVitals(
  config: ResolvedWebTelemetryConfig,
  deps?: WebVitalsDeps,
): boolean {
  try {
    if (webVitalsInitialized) {
      return true;
    }
    if (webVitalsSampledOut) {
      return false;
    }
    if (!config.enabled || !config.posthogKey || config.perfSampleRate <= 0) {
      return false;
    }

    const win = deps?.getWindow
      ? deps.getWindow()
      : typeof window !== 'undefined'
        ? window
        : undefined;
    if (!win && !deps) {
      return false;
    }

    if (config.perfSampleRate < 1) {
      const randomFn = deps?.random ?? Math.random;
      if (randomFn() >= config.perfSampleRate) {
        webVitalsSampledOut = true;
        return false;
      }
    }

    webVitalsInitialized = true;

    const track = deps?.trackEvent ?? trackPosthogEvent;
    const getPathname =
      deps?.getPathname ??
      (() =>
        typeof window !== 'undefined' && window.location ? window.location.pathname : '/');
    const getPerformance =
      deps?.getPerformance ??
      (() => (typeof performance !== 'undefined' ? performance : undefined));
    const getDocument =
      deps?.getDocument ?? (() => (typeof document !== 'undefined' ? document : undefined));
    const scheduleTask =
      deps?.scheduleTask ??
      ((cb: () => void) => {
        setTimeout(cb, 0);
      });

    const handleMetric = (metric: WebVitalMetricInput): void => {
      try {
        const props = buildWebVitalProps(metric, getPathname());
        if (!props) return;
        if (getDocument()?.visibilityState === 'hidden') {
          track('web_vital', props as Record<string, unknown>, {
            sendInstantly: true,
            transport: 'sendBeacon',
          });
          return;
        }
        track('web_vital', props as Record<string, unknown>);
      } catch {
        // Telemetry must never throw
      }
    };

    const registerLCP = deps?.onLCP ?? onLCP;
    const registerINP = deps?.onINP ?? onINP;
    const registerCLS = deps?.onCLS ?? onCLS;
    const registerFCP = deps?.onFCP ?? onFCP;
    const registerTTFB = deps?.onTTFB ?? onTTFB;

    const safeRegister = (register: () => void): void => {
      try {
        register();
      } catch {
        // Ignore unsupported observer errors per metric
      }
    };

    safeRegister(() => registerLCP(handleMetric));
    safeRegister(() => registerINP(handleMetric));
    safeRegister(() => registerCLS(handleMetric));
    safeRegister(() => registerFCP(handleMetric));
    safeRegister(() => registerTTFB(handleMetric));

    let pageLoadTimingReported = false;
    const reportPageLoadTiming = (): void => {
      if (pageLoadTimingReported) return;
      pageLoadTimingReported = true;
      try {
        const perf = getPerformance();
        if (!perf || typeof perf.getEntriesByType !== 'function') {
          return;
        }
        const entries = perf.getEntriesByType('navigation');
        const navEntry = entries?.[0] as PerformanceNavigationTiming | undefined;
        const props = buildPageLoadTimingProps(navEntry, getPathname());
        if (!props) return;
        track('page_load_timing', props as Record<string, unknown>);
      } catch {
        // Telemetry must never throw
      }
    };

    try {
      const doc = getDocument();
      if (doc?.readyState === 'complete') {
        scheduleTask(reportPageLoadTiming);
      } else if (win && typeof win.addEventListener === 'function') {
        win.addEventListener(
          'load',
          () => {
            try {
              scheduleTask(reportPageLoadTiming);
            } catch {
              // Ignore scheduling failure
            }
          },
          { once: true },
        );
      }
    } catch {
      // Ignore load listener registration errors
    }

    return true;
  } catch {
    return false;
  }
}
