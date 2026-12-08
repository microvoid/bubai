import { isBlockedPosthogEvent } from './events.js';
import {
  sanitizePosthogEvent,
  sanitizeSentryBreadcrumb,
  sanitizeSentryEvent,
} from './sanitize.js';
import type {
  PosthogEventLike,
  SentryBreadcrumb,
  SentryEventLike,
  TelemetryClientApp,
  TelemetryProjectId,
} from './types.js';
import { TELEMETRY_APP_TO_PROJECT_ID } from './types.js';

export interface BuildSentryDsnOptions {
  endpoint: string;
  key: string;
  projectId: TelemetryProjectId;
}

export function buildSentryDsn(options: BuildSentryDsnOptions): string {
  const parsed = new URL(options.endpoint.trim());
  parsed.username = options.key.trim();
  parsed.password = '';
  const basePath = parsed.pathname.replace(/\/+$/, '');
  parsed.pathname = `${basePath}/${options.projectId}`;
  parsed.search = '';
  parsed.hash = '';
  return parsed.toString();
}

export interface SentryPresetOptions {
  dsn?: string;
  endpoint?: string;
  key?: string;
  app: TelemetryClientApp;
  projectId?: TelemetryProjectId;
  release?: string;
  environment?: string;
  enabled?: boolean;
  maxBreadcrumbs?: number;
  beforeSend?: <T extends SentryEventLike>(event: T, hint?: unknown) => T | null;
}

export interface SentryClientPreset {
  dsn: string;
  enabled: boolean;
  release?: string;
  environment: string;
  tracesSampleRate: 0;
  replaysSessionSampleRate: 0;
  replaysOnErrorSampleRate: 0;
  profilesSampleRate: 0;
  autoSessionTracking: false;
  enableAutoSessionTracking: false;
  sendClientReports: false;
  attachStacktrace: true;
  maxBreadcrumbs: number;
  initialScope: {
    tags: {
      app: TelemetryClientApp;
    };
  };
  beforeSend: <T extends SentryEventLike>(event: T, hint?: unknown) => T | null;
  beforeBreadcrumb: <T extends SentryBreadcrumb>(breadcrumb: T, hint?: unknown) => T | null;
}

export function createSentryClientPreset(options: SentryPresetOptions): SentryClientPreset {
  const projectId = options.projectId ?? TELEMETRY_APP_TO_PROJECT_ID[options.app];
  const dsn =
    options.dsn?.trim() ||
    (options.endpoint && options.key
      ? buildSentryDsn({ endpoint: options.endpoint, key: options.key, projectId })
      : '');

  return {
    dsn,
    enabled: options.enabled ?? Boolean(dsn),
    ...(options.release ? { release: options.release } : {}),
    environment: options.environment ?? 'production',
    // Strictly disable all heavy / noisy / high-volume Sentry features
    tracesSampleRate: 0,
    replaysSessionSampleRate: 0,
    replaysOnErrorSampleRate: 0,
    profilesSampleRate: 0,
    autoSessionTracking: false,
    enableAutoSessionTracking: false,
    sendClientReports: false,
    attachStacktrace: true,
    maxBreadcrumbs: options.maxBreadcrumbs ?? 30,
    initialScope: {
      tags: {
        app: options.app,
      },
    },
    beforeSend: <T extends SentryEventLike>(event: T, hint?: unknown): T | null => {
      const sanitized = sanitizeSentryEvent(event);
      if (options.beforeSend) {
        return options.beforeSend(sanitized, hint);
      }
      return sanitized;
    },
    beforeBreadcrumb: <T extends SentryBreadcrumb>(breadcrumb: T): T | null => {
      return sanitizeSentryBreadcrumb(breadcrumb);
    },
  };
}

export interface PosthogBrowserPresetOptions {
  apiHost: string;
  capturePageview?: boolean;
  persistence?: 'localStorage' | 'localStorage+cookie' | 'sessionStorage' | 'memory' | 'cookie';
  beforeSend?: <T extends PosthogEventLike>(event: T | null) => T | null;
}

export interface PosthogBrowserPreset {
  api_host: string;
  autocapture: false;
  capture_pageview: boolean;
  capture_pageleave: false;
  capture_performance: false;
  capture_dead_clicks: false;
  capture_exceptions: false;
  disable_session_recording: true;
  disable_surveys: true;
  disable_external_dependency_loading: true;
  enable_heatmaps: false;
  advanced_disable_decide: true;
  advanced_disable_flags: true;
  advanced_disable_feature_flags: true;
  advanced_disable_feature_flags_on_first_load: true;
  advanced_disable_toolbar_metrics: true;
  persistence: 'localStorage' | 'localStorage+cookie' | 'sessionStorage' | 'memory' | 'cookie';
  before_send: <T extends PosthogEventLike>(event: T | null) => T | null;
}

export function createPosthogBrowserPreset(options: PosthogBrowserPresetOptions): PosthogBrowserPreset {
  return {
    api_host: options.apiHost.trim().replace(/\/+$/, ''),
    // Strictly disable autocapture, recording, remote scripts, feature flags, surveys, heatmaps
    autocapture: false,
    capture_pageview: options.capturePageview ?? true,
    capture_pageleave: false,
    capture_performance: false,
    capture_dead_clicks: false,
    capture_exceptions: false,
    disable_session_recording: true,
    disable_surveys: true,
    disable_external_dependency_loading: true,
    enable_heatmaps: false,
    advanced_disable_decide: true,
    advanced_disable_flags: true,
    advanced_disable_feature_flags: true,
    advanced_disable_feature_flags_on_first_load: true,
    advanced_disable_toolbar_metrics: true,
    persistence: options.persistence ?? 'localStorage',
    before_send: <T extends PosthogEventLike>(event: T | null): T | null => {
      if (!event) return null;
      if (typeof event.event === 'string' && isBlockedPosthogEvent(event.event)) {
        return null;
      }
      const sanitized = sanitizePosthogEvent(event, { preserveTransportToken: true });
      if (options.beforeSend) {
        return options.beforeSend(sanitized);
      }
      return sanitized;
    },
  };
}

export interface PosthogReactNativePresetOptions {
  host: string;
  captureAppLifecycleEvents?: boolean;
}

export interface PosthogReactNativePreset {
  host: string;
  preloadFeatureFlags: false;
  sendFeatureFlagEvent: false;
  captureAppLifecycleEvents: boolean;
  enableSessionReplay: false;
  disabled: boolean;
}

export function createPosthogReactNativePreset(
  options: PosthogReactNativePresetOptions,
): PosthogReactNativePreset {
  const host = options.host.trim().replace(/\/+$/, '');
  return {
    host,
    preloadFeatureFlags: false,
    sendFeatureFlagEvent: false,
    captureAppLifecycleEvents: options.captureAppLifecycleEvents ?? true,
    enableSessionReplay: false,
    disabled: !host,
  };
}

export interface PosthogNodePresetOptions {
  host: string;
  disabled?: boolean;
  flushAt?: number;
  flushInterval?: number;
}

export interface PosthogNodePreset {
  host: string;
  disabled: boolean;
  flushAt: number;
  flushInterval: number;
  disableGeoip: true;
}

export function createPosthogNodePreset(options: PosthogNodePresetOptions): PosthogNodePreset {
  const host = options.host.trim().replace(/\/+$/, '');
  return {
    host,
    disabled: options.disabled ?? !host,
    flushAt: options.flushAt ?? 20,
    flushInterval: options.flushInterval ?? 5000,
    disableGeoip: true,
  };
}
