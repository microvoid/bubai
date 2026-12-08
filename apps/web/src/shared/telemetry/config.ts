import type { TelemetryClientApp, TelemetryProjectId } from '@bubai/telemetry';
import { TELEMETRY_APP_TO_PROJECT_ID } from '@bubai/telemetry';
import { isTauriDesktop } from '../desktop-bridge';

export interface RuntimeTelemetryConfigOverride {
  endpoint?: string;
  sentryKey?: string;
  desktopSentryKey?: string;
  posthogKey?: string;
  release?: string;
  environment?: string;
  enabled?: boolean;
  perfSampleRate?: number;
}

declare global {
  interface Window {
    __BUBAI_TELEMETRY_CONFIG__?: RuntimeTelemetryConfigOverride;
  }
}

export interface ResolvedWebTelemetryConfig {
  enabled: boolean;
  endpoint: string;
  app: TelemetryClientApp;
  projectId: TelemetryProjectId;
  sentryKey: string;
  posthogKey: string;
  release: string;
  environment: string;
  perfSampleRate: number;
}

function trimOrEmpty(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

export function parsePerfSampleRate(raw: unknown): number {
  if (raw === undefined || raw === null) {
    return 1;
  }

  let parsed: number;
  if (typeof raw === 'number') {
    parsed = raw;
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return 1;
    parsed = Number(trimmed);
  } else {
    return 1;
  }

  if (!Number.isFinite(parsed)) {
    return 1;
  }
  if (parsed <= 0) return 0;
  if (parsed >= 1) return 1;
  return parsed;
}

function normalizeEndpoint(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return '';
    }
    return trimmed;
  } catch {
    return '';
  }
}

export function isLocalTelemetryEndpoint(endpoint: string): boolean {
  if (!endpoint) return false;
  try {
    const { hostname } = new URL(endpoint);
    return hostname === '127.0.0.1' || hostname === 'localhost';
  } catch {
    return false;
  }
}

export function resolveWebTelemetryConfig(): ResolvedWebTelemetryConfig {
  const env = import.meta.env as Record<string, string | boolean | undefined>;
  const runtimeOverride: RuntimeTelemetryConfigOverride =
    typeof window !== 'undefined' && window.__BUBAI_TELEMETRY_CONFIG__
      ? window.__BUBAI_TELEMETRY_CONFIG__
      : {};

  const app: TelemetryClientApp = isTauriDesktop() ? 'desktop' : 'web';
  const projectId: TelemetryProjectId = TELEMETRY_APP_TO_PROJECT_ID[app];

  const endpoint = normalizeEndpoint(
    trimOrEmpty(runtimeOverride.endpoint) || trimOrEmpty(env.VITE_TELEMETRY_ENDPOINT),
  );

  const webSentryKey =
    trimOrEmpty(runtimeOverride.sentryKey) || trimOrEmpty(env.VITE_TELEMETRY_SENTRY_KEY);
  const desktopSentryKey =
    trimOrEmpty(runtimeOverride.desktopSentryKey) ||
    trimOrEmpty(env.VITE_TELEMETRY_DESKTOP_SENTRY_KEY);
  const sentryKey = app === 'desktop' ? desktopSentryKey || webSentryKey : webSentryKey;

  const posthogKey =
    trimOrEmpty(runtimeOverride.posthogKey) || trimOrEmpty(env.VITE_TELEMETRY_POSTHOG_KEY);

  const release =
    trimOrEmpty(runtimeOverride.release) || trimOrEmpty(env.VITE_TELEMETRY_RELEASE) || '0.1.0';
  const environment =
    trimOrEmpty(runtimeOverride.environment) ||
    trimOrEmpty(env.VITE_TELEMETRY_ENV) ||
    (import.meta.env.PROD ? 'production' : 'development');

  const explicitlyDisabled = runtimeOverride.enabled === false;
  const enabled = !explicitlyDisabled && Boolean(endpoint) && Boolean(sentryKey || posthogKey);
  const perfSampleRate = parsePerfSampleRate(
    runtimeOverride.perfSampleRate !== undefined
      ? runtimeOverride.perfSampleRate
      : env.VITE_TELEMETRY_PERF_SAMPLE_RATE,
  );

  return {
    enabled,
    endpoint,
    app,
    projectId,
    sentryKey,
    posthogKey,
    release,
    environment,
    perfSampleRate,
  };
}
