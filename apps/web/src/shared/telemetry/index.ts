import type { TelemetryEventName, TelemetryEventPropsMap } from '@bubai/telemetry';
import { resolveWebTelemetryConfig, type ResolvedWebTelemetryConfig } from './config';
import { maybeMountPreviewCrashProbe } from './crash-probe';
import {
  createTracedFetch,
  getActiveTurnId,
  getLastRequestId,
  setActiveTurnId,
} from './fetch-trace';
import {
  identifyPosthogUser,
  initPosthog,
  resetPosthog,
  trackPosthogEvent,
} from './posthog';
import {
  captureSentryException,
  identifySentryUser,
  initSentry,
  resetSentryUser,
} from './sentry';
import { initWebVitals } from './web-vitals';

let resolvedConfig: ResolvedWebTelemetryConfig | null = null;
let initialized = false;
let currentIdentifiedKey: string | null = null;

export type { ResolvedWebTelemetryConfig, RuntimeTelemetryConfigOverride } from './config';
export { triggerTelemetrySelfTestCrash } from './crash-probe';
export { createTracedFetch, getActiveTurnId, getLastRequestId, setActiveTurnId };
export {
  TelemetryErrorBoundary,
  type TelemetryErrorBoundaryProps,
} from './TelemetryErrorBoundary';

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

  initSentry(config);
  initPosthog(config);
  initWebVitals(config);
  maybeMountPreviewCrashProbe(config.endpoint);
  return config;
}

export function trackEvent<E extends TelemetryEventName>(
  eventName: E,
  properties: TelemetryEventPropsMap[E],
): void {
  trackPosthogEvent(eventName, properties as Record<string, unknown>);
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
  identifySentryUser(normalizedUserId, normalizedOrgId);
  identifyPosthogUser(normalizedUserId, normalizedOrgId, traits);
}

export function resetTelemetry(): void {
  currentIdentifiedKey = null;
  setActiveTurnId(null);
  resetSentryUser();
  resetPosthog();
}

export function captureTelemetryException(
  error: unknown,
  extra?: Record<string, unknown>,
): string | null {
  return captureSentryException(error, extra);
}
