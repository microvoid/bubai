import posthog from 'posthog-js/dist/module.no-external';
import { createPosthogBrowserPreset, TURN_ID_LOG_FIELD } from '@bubai/telemetry';
import type { PosthogEventLike } from '@bubai/telemetry';
import { desktopFetch, isTauriDesktop } from '../desktop-bridge';
import { isLocalTelemetryEndpoint, type ResolvedWebTelemetryConfig } from './config';
import { getActiveTurnId } from './fetch-trace';

export interface TrackPosthogEventOptions {
  sendInstantly?: boolean;
  transport?: 'fetch' | 'XHR' | 'sendBeacon';
}

interface PosthogRequestConfigLike {
  url?: string;
  method?: string;
  data?: unknown;
  headers?: Record<string, string>;
  callback?: (response: {
    statusCode: number;
    text?: string;
    json?: unknown;
    error?: unknown;
  }) => void;
}

interface PosthogTransportHost {
  _send_request?: (req: PosthogRequestConfigLike) => void;
  _send_retriable_request?: (req: PosthogRequestConfigLike, transport?: string) => void;
}

export function shouldOptOutPosthogUserAgentFilter(
  config: Pick<ResolvedWebTelemetryConfig, 'environment' | 'endpoint'>,
): boolean {
  return config.environment !== 'production' || isLocalTelemetryEndpoint(config.endpoint);
}

let posthogInitialized = false;
let desktopBridgeInstalled = false;

function resolveOrigin(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

function dispatchPosthogRequestViaDesktopFetch(
  req: PosthogRequestConfigLike | undefined,
  telemetryOrigin: string,
): boolean {
  if (!isTauriDesktop() || !req?.url) return false;
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(req.url);
  } catch {
    return false;
  }
  if (parsedUrl.origin !== telemetryOrigin) {
    return false;
  }

  const method = (req.method || 'POST').toUpperCase();
  const headers: Record<string, string> = { ...(req.headers ?? {}) };
  let body: string | undefined;
  if (method !== 'GET' && method !== 'HEAD' && req.data !== undefined) {
    parsedUrl.searchParams.delete('compression');
    body = typeof req.data === 'string' ? req.data : JSON.stringify(req.data);
    if (!Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) {
      headers['Content-Type'] = 'application/json';
    }
  }

  void desktopFetch(parsedUrl.toString(), {
    method,
    headers,
    ...(body !== undefined ? { body } : {}),
  })
    .then(async (response) => {
      const text = await response.text().catch(() => '');
      let json: unknown;
      if (response.status === 200 && text) {
        try {
          json = JSON.parse(text);
        } catch {
          /* ignore non-JSON body */
        }
      }
      req.callback?.({
        statusCode: response.status,
        text,
        ...(json !== undefined ? { json } : {}),
      });
    })
    .catch((error: unknown) => {
      req.callback?.({ statusCode: 0, error });
    });

  return true;
}

function installDesktopPosthogBridge(telemetryEndpoint: string): void {
  if (desktopBridgeInstalled || !isTauriDesktop()) return;
  const telemetryOrigin = resolveOrigin(telemetryEndpoint);
  if (!telemetryOrigin) return;

  const host = posthog as unknown as PosthogTransportHost;
  if (typeof host._send_request === 'function') {
    const originalSendRequest = host._send_request.bind(posthog);
    host._send_request = (req) => {
      if (dispatchPosthogRequestViaDesktopFetch(req, telemetryOrigin)) return;
      originalSendRequest(req);
    };
  }
  if (typeof host._send_retriable_request === 'function') {
    const originalSendRetriable = host._send_retriable_request.bind(posthog);
    host._send_retriable_request = (req, transport) => {
      if (dispatchPosthogRequestViaDesktopFetch(req, telemetryOrigin)) return;
      originalSendRetriable(req, transport);
    };
  }
  desktopBridgeInstalled = true;
}

function getTelemetryLibName(): 'bubai-desktop' | 'bubai-web' {
  return isTauriDesktop() ? 'bubai-desktop' : 'bubai-web';
}

export function isPosthogInitialized(): boolean {
  return posthogInitialized;
}

export function initPosthog(config: ResolvedWebTelemetryConfig): boolean {
  if (posthogInitialized) return true;
  if (!config.enabled || !config.endpoint || !config.posthogKey) {
    return false;
  }

  const preset = createPosthogBrowserPreset({
    apiHost: config.endpoint,
    capturePageview: true,
    persistence: 'localStorage',
    beforeSend: <T extends PosthogEventLike>(event: T | null): T | null => {
      if (!event) return null;
      const turnId = getActiveTurnId();
      const properties: Record<string, unknown> = {
        ...(event.properties ?? {}),
        $lib: getTelemetryLibName(),
      };
      if (turnId && !properties[TURN_ID_LOG_FIELD]) {
        properties[TURN_ID_LOG_FIELD] = turnId;
      }
      return {
        ...event,
        properties,
      };
    },
  });

  if (!preset.api_host) {
    return false;
  }

  const desktop = isTauriDesktop();
  if (desktop) {
    installDesktopPosthogBridge(preset.api_host);
  }

  posthog.init(config.posthogKey, {
    api_host: preset.api_host,
    ...(desktop ? { api_transport: 'fetch' as const, disable_beacon: true } : {}),
    autocapture: false,
    capture_pageview: preset.capture_pageview,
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
    opt_out_useragent_filter: shouldOptOutPosthogUserAgentFilter(config),
    persistence: preset.persistence,
    before_send: (event) =>
      preset.before_send(event as unknown as PosthogEventLike | null) as typeof event,
  });

  posthogInitialized = true;
  return true;
}

export function trackPosthogEvent(
  eventName: string,
  properties?: Record<string, unknown>,
  options?: TrackPosthogEventOptions,
): void {
  if (!posthogInitialized) return;
  const turnId = getActiveTurnId();
  const payload = {
    ...properties,
    $lib: getTelemetryLibName(),
    ...(turnId ? { [TURN_ID_LOG_FIELD]: turnId } : {}),
  };
  if (options && (options.sendInstantly || options.transport)) {
    posthog.capture(eventName, payload, {
      ...(options.sendInstantly ? { send_instantly: true } : {}),
      ...(options.transport ? { transport: options.transport } : {}),
    });
    return;
  }
  posthog.capture(eventName, payload);
}

export function identifyPosthogUser(
  userId: string,
  orgId?: string | null,
  traits?: Record<string, unknown>,
): void {
  if (!posthogInitialized) return;
  const normalizedOrgId = orgId?.trim() || undefined;
  posthog.identify(userId, {
    ...(traits ?? {}),
    ...(normalizedOrgId ? { org_id: normalizedOrgId } : {}),
  });
}

export function resetPosthog(): void {
  if (!posthogInitialized) return;
  posthog.reset();
}
