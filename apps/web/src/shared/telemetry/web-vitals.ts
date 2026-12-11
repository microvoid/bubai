import { sanitizeString, type TelemetryEventPropsMap } from '@bubai/telemetry';
import {
  onCLS,
  onFCP,
  onINP,
  onLCP,
  onTTFB,
  type FCPAttribution,
  type INPAttribution,
  type LCPAttribution,
  type LoadState,
  type Metric,
  type TTFBAttribution,
} from 'web-vitals/attribution';
import type { ResolvedWebTelemetryConfig } from './config';
import type { TrackPosthogEventOptions } from './posthog';

const UUID_SEGMENT_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NUMERIC_SEGMENT_RE = /^\d+$/;
const LONG_MIXED_ID_SEGMENT_RE = /^[A-Za-z0-9_-]{16,}$/;
const HAS_ALPHA_RE = /[A-Za-z]/;
const HAS_DIGIT_RE = /\d/;
const SAFE_TAG_NAME_RE = /^[a-z][a-z0-9-]{0,31}$/;

const ALLOWED_LOAD_STATES: ReadonlySet<string> = new Set<LoadState>([
  'loading',
  'dom-interactive',
  'dom-content-loaded',
  'complete',
]);

const ALLOWED_INTERACTION_TYPES: ReadonlySet<string> = new Set(['pointer', 'keyboard']);

/** Initial-load metrics that must stay attributed to the document's entry route even after SPA navigation. */
const ENTRY_ROUTE_METRICS: ReadonlySet<TelemetryEventPropsMap['web_vital']['name']> = new Set([
  'FCP',
  'LCP',
  'TTFB',
]);

export type WebVitalAttributionInput =
  | Partial<LCPAttribution>
  | Partial<FCPAttribution>
  | Partial<TTFBAttribution>
  | Partial<INPAttribution>
  | Record<string, unknown>;

export type WebVitalMetricInput = Pick<Metric, 'name' | 'value' | 'rating'> &
  Partial<Pick<Metric, 'delta' | 'navigationType'>> & {
    attribution?: WebVitalAttributionInput;
  };

export interface WebVitalAttributionProps {
  lcp_ttfb_ms?: number;
  lcp_load_delay_ms?: number;
  lcp_load_duration_ms?: number;
  lcp_render_delay_ms?: number;
  lcp_element_tag?: string;
  fcp_ttfb_ms?: number;
  fcp_first_byte_to_fcp_ms?: number;
  fcp_load_state?: LoadState;
  ttfb_waiting_ms?: number;
  ttfb_dns_ms?: number;
  ttfb_connection_ms?: number;
  ttfb_request_ms?: number;
  inp_input_delay_ms?: number;
  inp_processing_ms?: number;
  inp_presentation_delay_ms?: number;
  inp_interaction_type?: 'pointer' | 'keyboard';
  inp_load_state?: LoadState;
}

export type WebVitalEventProps = TelemetryEventPropsMap['web_vital'] &
  WebVitalAttributionProps;

export type WebVitalsTrackEventFn = (
  eventName: string,
  properties?: Record<string, unknown>,
  options?: TrackPosthogEventOptions,
) => void;

export interface WebVitalsDeps {
  onLCP?: typeof onLCP;
  onINP?: typeof onINP;
  onCLS?: typeof onCLS;
  onFCP?: typeof onFCP;
  onTTFB?: typeof onTTFB;
  trackEvent?: WebVitalsTrackEventFn;
  random?: () => number;
  getPathname?: () => string;
  getPerformance?: () => Pick<Performance, 'getEntriesByType'> | undefined;
  getDocument?: () =>
    | (Pick<Document, 'readyState'> &
        Partial<Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener'>>)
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

function toSafeLoadState(value: unknown): LoadState | undefined {
  return typeof value === 'string' && ALLOWED_LOAD_STATES.has(value)
    ? (value as LoadState)
    : undefined;
}

/**
 * Extracts ONLY the lowercase HTML/SVG tag name of the LCP element (e.g. `h1`,
 * `img`, `div`) — never text content, IDs, class names, or URLs.
 */
export function extractSafeElementTag(
  attribution: Partial<LCPAttribution> | null | undefined,
): string | undefined {
  if (!attribution || typeof attribution !== 'object') return undefined;

  const rawTag = attribution.lcpEntry?.element?.tagName;
  if (typeof rawTag === 'string') {
    const normalized = rawTag.trim().toLowerCase();
    if (SAFE_TAG_NAME_RE.test(normalized)) {
      return normalized;
    }
  }

  if (typeof attribution.target === 'string' && attribution.target.trim()) {
    const segments = attribution.target.split('>');
    const lastSegment = segments[segments.length - 1]?.trim() ?? '';
    const match = /^([a-zA-Z][a-zA-Z0-9-]{0,31})(?:$|[#.[:\s])/.exec(lastSegment);
    if (match) {
      const normalized = match[1]!.toLowerCase();
      if (SAFE_TAG_NAME_RE.test(normalized)) {
        return normalized;
      }
    }
  }

  return undefined;
}

function extractSafeAttributionProps(
  metric: WebVitalMetricInput,
): WebVitalAttributionProps {
  const raw = metric.attribution;
  if (!raw || typeof raw !== 'object') {
    return {};
  }

  if (metric.name === 'LCP') {
    const attr = raw as Partial<LCPAttribution>;
    const ttfbMs = toNonNegativeFinite(attr.timeToFirstByte, 2);
    const loadDelayMs = toNonNegativeFinite(attr.resourceLoadDelay, 2);
    const loadDurationMs = toNonNegativeFinite(attr.resourceLoadDuration, 2);
    const renderDelayMs = toNonNegativeFinite(attr.elementRenderDelay, 2);
    const elementTag = extractSafeElementTag(attr);
    return {
      ...(ttfbMs !== undefined ? { lcp_ttfb_ms: ttfbMs } : {}),
      ...(loadDelayMs !== undefined ? { lcp_load_delay_ms: loadDelayMs } : {}),
      ...(loadDurationMs !== undefined ? { lcp_load_duration_ms: loadDurationMs } : {}),
      ...(renderDelayMs !== undefined ? { lcp_render_delay_ms: renderDelayMs } : {}),
      ...(elementTag !== undefined ? { lcp_element_tag: elementTag } : {}),
    };
  }

  if (metric.name === 'FCP') {
    const attr = raw as Partial<FCPAttribution>;
    const ttfbMs = toNonNegativeFinite(attr.timeToFirstByte, 2);
    const firstByteToFcpMs = toNonNegativeFinite(attr.firstByteToFCP, 2);
    const loadState = toSafeLoadState(attr.loadState);
    return {
      ...(ttfbMs !== undefined ? { fcp_ttfb_ms: ttfbMs } : {}),
      ...(firstByteToFcpMs !== undefined ? { fcp_first_byte_to_fcp_ms: firstByteToFcpMs } : {}),
      ...(loadState !== undefined ? { fcp_load_state: loadState } : {}),
    };
  }

  if (metric.name === 'TTFB') {
    const attr = raw as Partial<TTFBAttribution>;
    const waitingMs = toNonNegativeFinite(attr.waitingDuration, 2);
    const dnsMs = toNonNegativeFinite(attr.dnsDuration, 2);
    const connectionMs = toNonNegativeFinite(attr.connectionDuration, 2);
    const requestMs = toNonNegativeFinite(attr.requestDuration, 2);
    return {
      ...(waitingMs !== undefined ? { ttfb_waiting_ms: waitingMs } : {}),
      ...(dnsMs !== undefined ? { ttfb_dns_ms: dnsMs } : {}),
      ...(connectionMs !== undefined ? { ttfb_connection_ms: connectionMs } : {}),
      ...(requestMs !== undefined ? { ttfb_request_ms: requestMs } : {}),
    };
  }

  if (metric.name === 'INP') {
    const attr = raw as Partial<INPAttribution>;
    const inputDelayMs = toNonNegativeFinite(attr.inputDelay, 2);
    const processingMs = toNonNegativeFinite(attr.processingDuration, 2);
    const presentationDelayMs = toNonNegativeFinite(attr.presentationDelay, 2);
    const interactionType =
      typeof attr.interactionType === 'string' && ALLOWED_INTERACTION_TYPES.has(attr.interactionType)
        ? (attr.interactionType as 'pointer' | 'keyboard')
        : undefined;
    const loadState = toSafeLoadState(attr.loadState);
    return {
      ...(inputDelayMs !== undefined ? { inp_input_delay_ms: inputDelayMs } : {}),
      ...(processingMs !== undefined ? { inp_processing_ms: processingMs } : {}),
      ...(presentationDelayMs !== undefined ? { inp_presentation_delay_ms: presentationDelayMs } : {}),
      ...(interactionType !== undefined ? { inp_interaction_type: interactionType } : {}),
      ...(loadState !== undefined ? { inp_load_state: loadState } : {}),
    };
  }

  return {};
}

export function buildWebVitalProps(
  metric: WebVitalMetricInput,
  pathname?: string,
): WebVitalEventProps | null {
  if (!Number.isFinite(metric.value)) {
    return null;
  }

  const props: WebVitalEventProps = {
    name: metric.name,
    value: roundWebVitalValue(metric.name, metric.value),
    rating: metric.rating,
    pathname: sanitizePerformancePathname(pathname),
    ...extractSafeAttributionProps(metric),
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

const fallbackLazyTrackEvent: WebVitalsTrackEventFn = (eventName, properties, options) => {
  void import('./posthog')
    .then((mod) => mod.trackPosthogEvent(eventName, properties, options))
    .catch(() => {
      // Telemetry must never throw
    });
};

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

    const track = deps?.trackEvent ?? fallbackLazyTrackEvent;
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

    // Lock the initial document pathname at startup so SPA navigations cannot
    // misattribute initial-load metrics (FCP/LCP/TTFB/page_load_timing).
    const entryPathname = sanitizePerformancePathname(getPathname());

    // Track whether the tab was initially hidden or backgrounded before load
    // completed so background-throttled tabs do not pollute page_load_timing.
    const initialDoc = getDocument();
    let hiddenBeforeLoad = initialDoc?.visibilityState === 'hidden';
    const onVisibilityChange = () => {
      try {
        if (getDocument()?.visibilityState === 'hidden') {
          hiddenBeforeLoad = true;
        }
      } catch {
        // Ignore visibility observer errors
      }
    };
    const detachVisibilityListener = () => {
      try {
        initialDoc?.removeEventListener?.('visibilitychange', onVisibilityChange);
      } catch {
        // Ignore listener cleanup errors
      }
    };
    if (!hiddenBeforeLoad && typeof initialDoc?.addEventListener === 'function') {
      try {
        initialDoc.addEventListener('visibilitychange', onVisibilityChange);
      } catch {
        // Ignore listener registration errors
      }
    }

    const handleMetric = (metric: WebVitalMetricInput): void => {
      try {
        const attributedPath = ENTRY_ROUTE_METRICS.has(metric.name)
          ? entryPathname
          : getPathname();
        const props = buildWebVitalProps(metric, attributedPath);
        if (!props) return;
        const payload: Record<string, unknown> = { ...props };
        if (getDocument()?.visibilityState === 'hidden') {
          track('web_vital', payload, {
            sendInstantly: true,
            transport: 'sendBeacon',
          });
          return;
        }
        track('web_vital', payload);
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
      detachVisibilityListener();
      try {
        if (hiddenBeforeLoad || getDocument()?.visibilityState === 'hidden') {
          return;
        }
        const perf = getPerformance();
        if (!perf || typeof perf.getEntriesByType !== 'function') {
          return;
        }
        const entries = perf.getEntriesByType('navigation');
        const navEntry = entries?.[0] as PerformanceNavigationTiming | undefined;
        const props = buildPageLoadTimingProps(navEntry, entryPathname);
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
