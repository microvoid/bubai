import {
  REQUEST_ID_HEADER,
  TRACEPARENT_HEADER,
  TURN_ID_HEADER,
  generateRequestId,
  generateTraceparent,
} from '@bubai/telemetry/trace';

let lastRequestId: string | null = null;
let activeTurnId: string | null = null;

export function getLastRequestId(): string | null {
  return lastRequestId;
}

export function setActiveTurnId(turnId?: string | null): void {
  const normalized = typeof turnId === 'string' ? turnId.trim() : '';
  activeTurnId = normalized || null;
}

export function getActiveTurnId(): string | null {
  return activeTurnId;
}

function resolveOrigin(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const base = typeof window !== 'undefined' ? window.location.origin : undefined;
    return new URL(trimmed, base).origin;
  } catch {
    return null;
  }
}

function extractRequestUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

function shouldAttachTraceHeaders(input: RequestInfo | URL, apiOrigin: string | null): boolean {
  const rawUrl = extractRequestUrl(input);
  if (!rawUrl) return false;
  const pageOrigin = typeof window !== 'undefined' ? window.location.origin : null;
  try {
    const parsed = new URL(rawUrl, pageOrigin ?? apiOrigin ?? undefined);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    if (apiOrigin && parsed.origin === apiOrigin) {
      return true;
    }
    if (pageOrigin && parsed.origin === pageOrigin && parsed.pathname.startsWith('/api/')) {
      return true;
    }
    return false;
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
 * and (when active) `X-Bubai-Turn-Id` strictly on requests targeting
 * `apiBaseUrl` or same-origin `/api/` endpoints.
 *
 * Third-party CDN / R2 presigned URLs are intentionally left untouched so we
 * never trigger unnecessary CORS preflight failures.
 */
export function createTracedFetch(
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
    const responseRequestId = response.headers.get(REQUEST_ID_HEADER)?.trim();
    if (responseRequestId) {
      lastRequestId = responseRequestId;
    }
    return response;
  };
}
