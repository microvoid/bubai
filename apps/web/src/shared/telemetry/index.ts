import type { TelemetryEventName, TelemetryEventPropsMap } from '@bubai/telemetry';
import { resolveWebTelemetryConfig, type ResolvedWebTelemetryConfig } from './config';
import { maybeMountPreviewCrashProbe, setCrashProbeCaptureException } from './crash-probe';
import {
  createTracedFetch,
  getActiveTurnId,
  getLastRequestId,
  setActiveTurnId,
} from './fetch-trace';
import type { TrackPosthogEventOptions } from './posthog';
import { initWebVitals } from './web-vitals';

type PosthogModule = typeof import('./posthog');
type SentryModule = typeof import('./sentry');

type PendingPosthogOp =
  | {
      type: 'track';
      eventName: string;
      properties?: Record<string, unknown>;
      options?: TrackPosthogEventOptions;
    }
  | {
      type: 'identify';
      userId: string;
      orgId?: string | null;
      traits?: Record<string, unknown>;
    }
  | { type: 'reset' };

type PendingSentryOp =
  | { type: 'identify'; userId: string; orgId?: string | null }
  | { type: 'reset' }
  | { type: 'exception'; error: unknown; extra?: Record<string, unknown> };

const MAX_PENDING_POSTHOG_OPS = 120;
const MAX_PENDING_SENTRY_OPS = 40;
const TELEMETRY_IDLE_TIMEOUT_MS = 1500;

let resolvedConfig: ResolvedWebTelemetryConfig | null = null;
let initialized = false;
let currentIdentifiedKey: string | null = null;

let posthogModule: PosthogModule | null = null;
let posthogLoadPromise: Promise<void> | null = null;
const pendingPosthogOps: PendingPosthogOp[] = [];

let sentryModule: SentryModule | null = null;
let sentryLoadPromise: Promise<void> | null = null;
const pendingSentryOps: PendingSentryOp[] = [];

let earlyErrorHandlersAttached = false;
let earlyErrorListener: ((event: ErrorEvent) => void) | null = null;
let earlyRejectionListener: ((event: PromiseRejectionEvent) => void) | null = null;

export type { ResolvedWebTelemetryConfig, RuntimeTelemetryConfigOverride } from './config';
export { triggerTelemetrySelfTestCrash } from './crash-probe';
export { createTracedFetch, getActiveTurnId, getLastRequestId, setActiveTurnId };
export {
  TelemetryErrorBoundary,
  type TelemetryErrorBoundaryProps,
} from './TelemetryErrorBoundary';

function detachEarlyErrorHandlers(): void {
  if (!earlyErrorHandlersAttached || typeof window === 'undefined') return;
  earlyErrorHandlersAttached = false;
  if (earlyErrorListener) {
    window.removeEventListener('error', earlyErrorListener);
    earlyErrorListener = null;
  }
  if (earlyRejectionListener) {
    window.removeEventListener('unhandledrejection', earlyRejectionListener);
    earlyRejectionListener = null;
  }
}

function attachEarlyErrorHandlers(): void {
  if (earlyErrorHandlersAttached || sentryModule || typeof window === 'undefined') return;
  earlyErrorHandlersAttached = true;

  earlyErrorListener = (event: ErrorEvent) => {
    const err = event.error ?? (event.message ? new Error(event.message) : null);
    if (err) {
      captureTelemetryException(err, { early_unhandled_error: true });
    }
  };
  earlyRejectionListener = (event: PromiseRejectionEvent) => {
    if (event.reason !== undefined) {
      captureTelemetryException(event.reason, { early_unhandled_rejection: true });
    }
  };

  window.addEventListener('error', earlyErrorListener);
  window.addEventListener('unhandledrejection', earlyRejectionListener);
}

function enqueuePosthogOp(op: PendingPosthogOp): void {
  if (!resolvedConfig?.enabled || !resolvedConfig.posthogKey) return;
  if (pendingPosthogOps.length >= MAX_PENDING_POSTHOG_OPS) {
    pendingPosthogOps.shift();
  }
  pendingPosthogOps.push(op);
}

function enqueueSentryOp(op: PendingSentryOp): void {
  if (!resolvedConfig?.enabled || !resolvedConfig.sentryKey) return;
  if (pendingSentryOps.length >= MAX_PENDING_SENTRY_OPS) {
    pendingSentryOps.shift();
  }
  pendingSentryOps.push(op);
}

function flushPosthogQueue(mod: PosthogModule): void {
  const ops = pendingPosthogOps.splice(0, pendingPosthogOps.length);
  for (const op of ops) {
    if (op.type === 'track') {
      mod.trackPosthogEvent(op.eventName, op.properties, op.options);
    } else if (op.type === 'identify') {
      mod.identifyPosthogUser(op.userId, op.orgId, op.traits);
    } else {
      mod.resetPosthog();
    }
  }
}

function flushSentryQueue(mod: SentryModule): void {
  const ops = pendingSentryOps.splice(0, pendingSentryOps.length);
  for (const op of ops) {
    if (op.type === 'identify') {
      mod.identifySentryUser(op.userId, op.orgId);
    } else if (op.type === 'reset') {
      mod.resetSentryUser();
    } else {
      mod.captureSentryException(op.error, op.extra);
    }
  }
}

function loadPosthogLazy(): Promise<void> {
  if (posthogModule) return Promise.resolve();
  const config = resolvedConfig;
  if (!config?.enabled || !config.endpoint || !config.posthogKey) {
    return Promise.resolve();
  }
  if (!posthogLoadPromise) {
    posthogLoadPromise = import('./posthog')
      .then((mod) => {
        mod.initPosthog(config);
        posthogModule = mod;
        flushPosthogQueue(mod);
      })
      .catch(() => {
        posthogLoadPromise = null;
      });
  }
  return posthogLoadPromise;
}

function loadSentryLazy(): Promise<void> {
  if (sentryModule) return Promise.resolve();
  const config = resolvedConfig;
  if (!config?.enabled || !config.endpoint || !config.sentryKey) {
    detachEarlyErrorHandlers();
    return Promise.resolve();
  }
  if (!sentryLoadPromise) {
    sentryLoadPromise = import('./sentry')
      .then((mod) => {
        mod.initSentry(config);
        detachEarlyErrorHandlers();
        sentryModule = mod;
        flushSentryQueue(mod);
      })
      .catch(() => {
        sentryLoadPromise = null;
      });
  }
  return sentryLoadPromise;
}

function scheduleDeferredSdks(): void {
  let triggered = false;
  let idleId: number | null = null;
  let timerId: ReturnType<typeof setTimeout> | null = null;

  const cleanupTriggers = () => {
    if (typeof window !== 'undefined') {
      window.removeEventListener('pagehide', startNow);
    }
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onVisibilityChange);
    }
    if (idleId !== null && typeof window !== 'undefined') {
      const cancelIdle = (
        window as Window & { cancelIdleCallback?: (handle: number) => void }
      ).cancelIdleCallback;
      cancelIdle?.(idleId);
      idleId = null;
    }
    if (timerId !== null) {
      clearTimeout(timerId);
      timerId = null;
    }
  };

  const startNow = () => {
    if (triggered) return;
    triggered = true;
    cleanupTriggers();
    void loadSentryLazy();
    void loadPosthogLazy();
  };

  const onVisibilityChange = () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
      startNow();
    }
  };

  if (typeof window === 'undefined') {
    startNow();
    return;
  }

  window.addEventListener('pagehide', startNow, { once: true });
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibilityChange);
  }

  const scheduleAfterPaint = () => {
    if (triggered) return;
    const requestIdle = (
      window as Window & {
        requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      }
    ).requestIdleCallback;
    if (typeof requestIdle === 'function') {
      idleId = requestIdle(startNow, { timeout: TELEMETRY_IDLE_TIMEOUT_MS });
    } else {
      timerId = setTimeout(startNow, 250);
    }
  };

  if (typeof window.requestAnimationFrame === 'function') {
    window.requestAnimationFrame(() => {
      scheduleAfterPaint();
    });
  } else {
    scheduleAfterPaint();
  }
}

function dispatchPosthogEvent(
  eventName: string,
  properties?: Record<string, unknown>,
  options?: TrackPosthogEventOptions,
): void {
  if (posthogModule) {
    posthogModule.trackPosthogEvent(eventName, properties, options);
    return;
  }
  enqueuePosthogOp({ type: 'track', eventName, properties, options });
  if (options?.sendInstantly) {
    void loadPosthogLazy();
  }
}

setCrashProbeCaptureException((error, extra) => captureTelemetryException(error, extra));

export function initWebTelemetry(): ResolvedWebTelemetryConfig {
  if (initialized && resolvedConfig) {
    return resolvedConfig;
  }

  const config = resolveWebTelemetryConfig();
  resolvedConfig = config;
  initialized = true;

  if (!config.enabled) {
    return config;
  }

  if (config.sentryKey) {
    attachEarlyErrorHandlers();
  }

  initWebVitals(config, {
    trackEvent: dispatchPosthogEvent,
  });
  maybeMountPreviewCrashProbe(config.endpoint);
  scheduleDeferredSdks();
  return config;
}

export function trackEvent<E extends TelemetryEventName>(
  eventName: E,
  properties: TelemetryEventPropsMap[E],
): void {
  dispatchPosthogEvent(eventName, properties as Record<string, unknown>);
}

export function identifyUser(
  userId: string,
  orgId?: string | null,
  traits?: Record<string, unknown>,
): void {
  const normalizedUserId = userId.trim();
  if (!normalizedUserId) return;
  const normalizedOrgId = orgId?.trim() || null;
  const key = `${normalizedUserId}::${normalizedOrgId ?? ''}`;
  if (currentIdentifiedKey === key && !traits) {
    return;
  }
  currentIdentifiedKey = key;

  if (sentryModule) {
    sentryModule.identifySentryUser(normalizedUserId, normalizedOrgId);
  } else {
    enqueueSentryOp({ type: 'identify', userId: normalizedUserId, orgId: normalizedOrgId });
  }

  if (posthogModule) {
    posthogModule.identifyPosthogUser(normalizedUserId, normalizedOrgId, traits);
  } else {
    enqueuePosthogOp({
      type: 'identify',
      userId: normalizedUserId,
      orgId: normalizedOrgId,
      traits,
    });
  }
}

export function resetTelemetry(): void {
  currentIdentifiedKey = null;
  setActiveTurnId(null);

  if (sentryModule) {
    sentryModule.resetSentryUser();
  } else {
    enqueueSentryOp({ type: 'reset' });
  }

  if (posthogModule) {
    posthogModule.resetPosthog();
  } else {
    enqueuePosthogOp({ type: 'reset' });
  }
}

export function captureTelemetryException(
  error: unknown,
  extra?: Record<string, unknown>,
): string | null {
  if (sentryModule) {
    return sentryModule.captureSentryException(error, extra);
  }
  enqueueSentryOp({ type: 'exception', error, extra });
  void loadSentryLazy();
  return null;
}
