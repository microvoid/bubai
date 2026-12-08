import {
  isBlockedPosthogEvent,
  type TelemetryEventName,
  type TelemetryEventPropsMap,
} from '@bubai/telemetry/events';
import {
  createPosthogReactNativePreset,
  createSentryClientPreset,
  type PosthogReactNativePreset,
  type SentryClientPreset,
} from '@bubai/telemetry/presets';
import { sanitizePosthogEvent, sanitizeRecord } from '@bubai/telemetry/sanitize';
import {
  REQUEST_ID_HEADER,
  TRACEPARENT_HEADER,
  TURN_ID_HEADER,
  TURN_ID_LOG_FIELD,
  generateRequestId,
  generateTraceparent,
} from '@bubai/telemetry/trace';
import type { PosthogEventLike, SentryBreadcrumb, SentryEventLike } from '@bubai/telemetry/types';
import type * as SentryReactNative from '@sentry/react-native';
import type { PostHog as PostHogRNClient, PostHogOptions } from 'posthog-react-native';

const MOBILE_LIB_NAME = 'bubai-mobile' as const;
const DEFAULT_MOBILE_RELEASE = '0.1.0';
const MOBILE_SENTRY_PROJECT_ID = 2 as const;

const FORBIDDEN_HOST_SUFFIXES = ['sentry.io', 'posthog.com'] as const;

export interface MobileTelemetryEnv {
  EXPO_PUBLIC_TELEMETRY_ENDPOINT?: string;
  EXPO_PUBLIC_TELEMETRY_SENTRY_KEY?: string;
  EXPO_PUBLIC_TELEMETRY_POSTHOG_KEY?: string;
  EXPO_PUBLIC_TELEMETRY_RELEASE?: string;
  EXPO_PUBLIC_TELEMETRY_ENV?: string;
}

export interface ResolvedMobileTelemetryConfig {
  enabled: boolean;
  endpoint: string;
  projectId: typeof MOBILE_SENTRY_PROJECT_ID;
  sentryKey: string;
  posthogKey: string;
  release: string;
  environment: string;
}

export interface MobileSentryAdapter {
  init: (options: Record<string, unknown>) => void;
  setUser: (user: { id: string } | null) => void;
  setTag: (key: string, value: string) => void;
  captureException: (error: unknown, context?: { extra?: Record<string, unknown> }) => string;
  flush?: () => Promise<boolean> | void;
}

export interface MobilePosthogAdapter {
  capture: (event: string, properties?: Record<string, unknown>) => void;
  identify: (distinctId: string, properties?: Record<string, unknown>) => void;
  reset: () => void;
  flush?: () => Promise<void> | void;
}

export interface MobileTelemetryInitOptions {
  env?: MobileTelemetryEnv;
  platformOs?: string;
  sentryAdapter?: MobileSentryAdapter | null;
  createPosthogClient?: (
    apiKey: string,
    options: PosthogReactNativePreset & Record<string, unknown>,
  ) => MobilePosthogAdapter | null;
}

export interface MobileTelemetryInitResult {
  enabled: boolean;
  sentryInitialized: boolean;
  posthogInitialized: boolean;
  sentryPreset: SentryClientPreset | null;
  posthogPreset: PosthogReactNativePreset | null;
}

let sentryClient: MobileSentryAdapter | null = null;
let posthogClient: MobilePosthogAdapter | null = null;
let initialized = false;
let resolvedConfig: ResolvedMobileTelemetryConfig | null = null;
let cachedPlatformOs: string | null = null;
let lastRequestId: string | null = null;
let activeTurnId: string | null = null;

function trimOrEmpty(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function isForbiddenThirdPartyHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return FORBIDDEN_HOST_SUFFIXES.some(
    (suffix) => lower === suffix || lower.endsWith(`.${suffix}`),
  );
}

function normalizeEndpoint(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return '';
    }
    if (isForbiddenThirdPartyHost(parsed.hostname)) {
      return '';
    }
    return trimmed;
  } catch {
    return '';
  }
}

function readDefaultEnv(): MobileTelemetryEnv {
  if (typeof process === 'undefined' || !process.env) {
    return {};
  }
  return {
    EXPO_PUBLIC_TELEMETRY_ENDPOINT: process.env.EXPO_PUBLIC_TELEMETRY_ENDPOINT,
    EXPO_PUBLIC_TELEMETRY_SENTRY_KEY: process.env.EXPO_PUBLIC_TELEMETRY_SENTRY_KEY,
    EXPO_PUBLIC_TELEMETRY_POSTHOG_KEY: process.env.EXPO_PUBLIC_TELEMETRY_POSTHOG_KEY,
    EXPO_PUBLIC_TELEMETRY_RELEASE: process.env.EXPO_PUBLIC_TELEMETRY_RELEASE,
    EXPO_PUBLIC_TELEMETRY_ENV: process.env.EXPO_PUBLIC_TELEMETRY_ENV,
  };
}

function detectPlatformOs(override?: string): string {
  if (override && override.trim()) {
    return override.trim();
  }
  if (cachedPlatformOs) {
    return cachedPlatformOs;
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const rn = require('react-native') as { Platform?: { OS?: string } };
    if (typeof rn?.Platform?.OS === 'string' && rn.Platform.OS.trim()) {
      cachedPlatformOs = rn.Platform.OS.trim();
      return cachedPlatformOs;
    }
  } catch {
    // Pure JS / Bun test environment without react-native runtime
  }
  cachedPlatformOs = 'unknown';
  return cachedPlatformOs;
}

function loadDefaultSentryAdapter(): MobileSentryAdapter | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('@sentry/react-native') as typeof SentryReactNative;
    if (!mod || typeof mod.init !== 'function') {
      return null;
    }
    return {
      init: (options) => mod.init(options as SentryReactNative.ReactNativeOptions),
      setUser: (user) => mod.setUser(user),
      setTag: (key, value) => mod.setTag(key, value),
      captureException: (error, context) => mod.captureException(error, context),
      flush: () => mod.flush(),
    };
  } catch {
    return null;
  }
}

function createDefaultPosthogClient(
  apiKey: string,
  options: PosthogReactNativePreset & Record<string, unknown>,
): MobilePosthogAdapter | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('posthog-react-native') as {
      default?: new (key: string, opts?: PostHogOptions) => PostHogRNClient;
      PostHog?: new (key: string, opts?: PostHogOptions) => PostHogRNClient;
    };
    const PostHogCtor = mod?.PostHog ?? mod?.default;
    if (typeof PostHogCtor !== 'function') {
      return null;
    }
    const client = new PostHogCtor(apiKey, options as unknown as PostHogOptions);
    return {
      capture: (event, properties) => {
        client.capture(event, properties as Record<string, never> | undefined);
      },
      identify: (distinctId, properties) => {
        client.identify(distinctId, properties as Record<string, never> | undefined);
      },
      reset: () => {
        client.reset();
      },
      flush: () => client.flush(),
    };
  } catch {
    return null;
  }
}

export function resolveMobileTelemetryConfig(
  envInput?: MobileTelemetryEnv,
): ResolvedMobileTelemetryConfig {
  const env = envInput ?? readDefaultEnv();
  const endpoint = normalizeEndpoint(trimOrEmpty(env.EXPO_PUBLIC_TELEMETRY_ENDPOINT));
  const sentryKey = trimOrEmpty(env.EXPO_PUBLIC_TELEMETRY_SENTRY_KEY);
  const posthogKey = trimOrEmpty(env.EXPO_PUBLIC_TELEMETRY_POSTHOG_KEY);
  const release = trimOrEmpty(env.EXPO_PUBLIC_TELEMETRY_RELEASE) || DEFAULT_MOBILE_RELEASE;
  const isDev = typeof __DEV__ !== 'undefined' ? __DEV__ : false;
  const environment =
    trimOrEmpty(env.EXPO_PUBLIC_TELEMETRY_ENV) || (isDev ? 'development' : 'production');

  const enabled = Boolean(endpoint) && Boolean(sentryKey || posthogKey);

  return {
    enabled,
    endpoint,
    projectId: MOBILE_SENTRY_PROJECT_ID,
    sentryKey,
    posthogKey,
    release,
    environment,
  };
}

export function getLastMobileRequestId(): string | null {
  return lastRequestId;
}

export function setActiveMobileTurnId(turnId?: string | null): void {
  const normalized = typeof turnId === 'string' ? turnId.trim() : '';
  activeTurnId = normalized || null;
}

export function getActiveMobileTurnId(): string | null {
  return activeTurnId;
}

export function isMobileTelemetryInitialized(): boolean {
  return initialized;
}

export function initMobileTelemetry(
  options?: MobileTelemetryInitOptions,
): MobileTelemetryInitResult {
  if (initialized) {
    return {
      enabled: Boolean(resolvedConfig?.enabled),
      sentryInitialized: Boolean(sentryClient),
      posthogInitialized: Boolean(posthogClient),
      sentryPreset: null,
      posthogPreset: null,
    };
  }

  const config = resolveMobileTelemetryConfig(options?.env);
  resolvedConfig = config;
  cachedPlatformOs = options?.platformOs?.trim() || null;

  if (!config.enabled) {
    initialized = true;
    return {
      enabled: false,
      sentryInitialized: false,
      posthogInitialized: false,
      sentryPreset: null,
      posthogPreset: null,
    };
  }

  let sentryPreset: SentryClientPreset | null = null;
  if (config.sentryKey) {
    try {
      const candidatePreset = createSentryClientPreset({
        endpoint: config.endpoint,
        key: config.sentryKey,
        app: 'mobile',
        projectId: MOBILE_SENTRY_PROJECT_ID,
        release: config.release,
        environment: config.environment,
        enabled: true,
        beforeSend: <T extends SentryEventLike>(event: T): T | null => {
          const turnId = activeTurnId;
          const requestId = lastRequestId;
          if (!turnId && !requestId) {
            return event;
          }
          const tags: Record<string, unknown> = { ...(event.tags ?? {}) };
          const extra: Record<string, unknown> = { ...(event.extra ?? {}) };
          if (turnId) {
            tags[TURN_ID_LOG_FIELD] = turnId;
            extra[TURN_ID_LOG_FIELD] = turnId;
          }
          if (requestId) {
            tags.request_id = requestId;
            extra.last_request_id = requestId;
          }
          return { ...event, tags, extra };
        },
      });

      if (candidatePreset.dsn) {
        const adapter =
          options?.sentryAdapter !== undefined
            ? options.sentryAdapter
            : loadDefaultSentryAdapter();
        if (adapter) {
          adapter.init({
            dsn: candidatePreset.dsn,
            enabled: candidatePreset.enabled,
            release: candidatePreset.release,
            environment: candidatePreset.environment,
            tracesSampleRate: 0,
            replaysSessionSampleRate: 0,
            replaysOnErrorSampleRate: 0,
            profilesSampleRate: 0,
            enableAutoSessionTracking: false,
            sendClientReports: false,
            attachStacktrace: candidatePreset.attachStacktrace,
            maxBreadcrumbs: candidatePreset.maxBreadcrumbs,
            initialScope: candidatePreset.initialScope,
            beforeSend: (event: SentryEventLike, hint?: unknown) =>
              candidatePreset.beforeSend(event, hint),
            beforeBreadcrumb: (breadcrumb: SentryBreadcrumb, hint?: unknown) =>
              candidatePreset.beforeBreadcrumb(breadcrumb, hint),
          });
          sentryClient = adapter;
          sentryPreset = candidatePreset;
        }
      }
    } catch {
      sentryClient = null;
      sentryPreset = null;
    }
  }

  let posthogPreset: PosthogReactNativePreset | null = null;
  if (config.posthogKey) {
    try {
      const candidatePreset = createPosthogReactNativePreset({
        host: config.endpoint,
        captureAppLifecycleEvents: false,
      });
      if (!candidatePreset.disabled && candidatePreset.host) {
        const factory = options?.createPosthogClient ?? createDefaultPosthogClient;
        const client = factory(config.posthogKey, {
          ...candidatePreset,
          disableRemoteConfig: true,
          disableSurveys: true,
        });
        if (client) {
          posthogClient = client;
          posthogPreset = candidatePreset;
        }
      }
    } catch {
      posthogClient = null;
      posthogPreset = null;
    }
  }

  initialized = true;
  return {
    enabled: Boolean(sentryClient || posthogClient),
    sentryInitialized: Boolean(sentryClient),
    posthogInitialized: Boolean(posthogClient),
    sentryPreset,
    posthogPreset,
  };
}

export function trackMobileEvent<E extends TelemetryEventName>(
  event: E,
  props?: TelemetryEventPropsMap[E] & Record<string, unknown>,
): void;
export function trackMobileEvent(
  event: string,
  props?: Record<string, unknown>,
): void;
export function trackMobileEvent(
  event: string,
  props?: Record<string, unknown>,
): void {
  if (!posthogClient) return;
  const eventName = event.trim();
  if (!eventName || isBlockedPosthogEvent(eventName)) {
    return;
  }

  try {
    const rawEvent: PosthogEventLike = {
      event: eventName,
      properties: {
        ...(props ?? {}),
        $lib: MOBILE_LIB_NAME,
        $os: detectPlatformOs(),
        $lib_version: resolvedConfig?.release ?? DEFAULT_MOBILE_RELEASE,
        ...(activeTurnId ? { [TURN_ID_LOG_FIELD]: activeTurnId } : {}),
      },
    };
    const sanitized = sanitizePosthogEvent(rawEvent);
    posthogClient.capture(sanitized.event ?? eventName, sanitized.properties ?? {});
  } catch {
    // Telemetry must never crash app flows
  }
}

export function identifyMobileUser(userId: string, orgId?: string | null): void {
  const normalizedUserId = userId.trim();
  if (!normalizedUserId) return;
  const normalizedOrgId = orgId?.trim() || undefined;

  if (sentryClient) {
    try {
      sentryClient.setUser({ id: normalizedUserId });
      sentryClient.setTag('org_id', normalizedOrgId ?? '');
    } catch {
      // Ignore SDK errors
    }
  }

  if (posthogClient) {
    try {
      const sanitizedTraits = sanitizeRecord({
        $lib: MOBILE_LIB_NAME,
        $os: detectPlatformOs(),
        $lib_version: resolvedConfig?.release ?? DEFAULT_MOBILE_RELEASE,
        ...(normalizedOrgId ? { org_id: normalizedOrgId } : {}),
      });
      posthogClient.identify(normalizedUserId, sanitizedTraits);
    } catch {
      // Ignore SDK errors
    }
  }
}

export function resetMobileTelemetry(): void {
  if (sentryClient) {
    try {
      sentryClient.setUser(null);
      sentryClient.setTag('org_id', '');
    } catch {
      // Ignore SDK errors
    }
  }

  if (posthogClient) {
    try {
      posthogClient.reset();
    } catch {
      // Ignore SDK errors
    }
  }
}

export function captureMobileException(
  err: unknown,
  extra?: Record<string, unknown>,
): string | null {
  if (!sentryClient) return null;
  try {
    const sanitizedExtra = extra ? sanitizeRecord(extra) : undefined;
    return (
      sentryClient.captureException(
        err,
        sanitizedExtra ? { extra: sanitizedExtra } : undefined,
      ) || null
    );
  } catch {
    return null;
  }
}

export async function flushMobileTelemetry(): Promise<void> {
  const tasks: Array<Promise<unknown>> = [];
  if (posthogClient?.flush) {
    try {
      tasks.push(Promise.resolve(posthogClient.flush()));
    } catch {
      // Ignore
    }
  }
  if (sentryClient?.flush) {
    try {
      tasks.push(Promise.resolve(sentryClient.flush()));
    } catch {
      // Ignore
    }
  }
  await Promise.allSettled(tasks);
}

function resolveOrigin(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

function extractRequestUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

function shouldAttachTraceHeaders(
  input: RequestInfo | URL,
  apiOrigin: string | null,
): boolean {
  if (!apiOrigin) return false;
  const rawUrl = extractRequestUrl(input);
  if (!rawUrl) return false;
  try {
    const parsed = new URL(rawUrl, apiOrigin);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    return parsed.origin === apiOrigin;
  } catch {
    return false;
  }
}

function mergeRequestHeaders(input: RequestInfo | URL, init?: RequestInit): Headers {
  const headers = new Headers();
  if (typeof Request !== 'undefined' && input instanceof Request) {
    input.headers.forEach((value, key) => {
      headers.set(key, value);
    });
  }
  if (init?.headers) {
    new Headers(init.headers).forEach((value, key) => {
      headers.set(key, value);
    });
  }
  return headers;
}

/**
 * Wraps a fetch implementation to inject `X-Request-Id`, W3C `traceparent`,
 * and (when active) `X-Bubai-Turn-Id` strictly on requests targeting `apiBaseUrl`.
 * External CDN / third-party URLs are passed through untouched.
 */
export function createMobileTracedFetch(
  apiBaseUrl: string,
  baseFetch: typeof fetch = fetch,
): typeof fetch {
  const apiOrigin = resolveOrigin(apiBaseUrl);

  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    if (!shouldAttachTraceHeaders(input, apiOrigin)) {
      return baseFetch(input, init);
    }

    const headers = mergeRequestHeaders(input, init);
    let requestId = headers.get(REQUEST_ID_HEADER)?.trim() || '';
    if (!requestId) {
      requestId = generateRequestId();
      headers.set('X-Request-Id', requestId);
    }
    if (!headers.has(TRACEPARENT_HEADER)) {
      headers.set(TRACEPARENT_HEADER, generateTraceparent());
    }
    if (activeTurnId && !headers.has(TURN_ID_HEADER)) {
      headers.set('X-Bubai-Turn-Id', activeTurnId);
    }

    lastRequestId = requestId;

    const response = await baseFetch(input, { ...init, headers });
    const responseRequestId = response.headers?.get?.(REQUEST_ID_HEADER)?.trim();
    if (responseRequestId) {
      lastRequestId = responseRequestId;
    }
    return response;
  };
}

/**
 * Internal helper for unit tests to reset module-level singleton state.
 */
export function __resetMobileTelemetryForTest(): void {
  sentryClient = null;
  posthogClient = null;
  initialized = false;
  resolvedConfig = null;
  cachedPlatformOs = null;
  lastRequestId = null;
  activeTurnId = null;
}
