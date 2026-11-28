/**
 * Reverse proxy helpers for exposing local Botmux Web Terminal (HTTP + WS)
 * through Bubai's single public-facing server origin.
 */

const sessionUpstreams = new Map<string, URL>();

export function registerSessionUpstream(sessionId: string, upstreamUrl: string): URL {
  const parsed = new URL(upstreamUrl);
  sessionUpstreams.set(sessionId, parsed);
  return parsed;
}

export function buildProxiedTerminalUrl(
  publicOrigin: string,
  sessionId: string,
  upstreamUrl: string,
): string {
  const parsed = registerSessionUpstream(sessionId, upstreamUrl);
  const cleanOrigin = publicOrigin.replace(/\/+$/, '');
  const cleanPath = parsed.pathname.startsWith('/') ? parsed.pathname : `/${parsed.pathname}`;
  return `${cleanOrigin}/api/terminal-proxy/${encodeURIComponent(sessionId)}${cleanPath}${parsed.search}`;
}

export function parseTerminalProxyPath(pathname: string): {
  sessionId: string;
  restPath: string;
} | null {
  const prefix = '/api/terminal-proxy/';
  if (!pathname.startsWith(prefix)) return null;
  const remainder = pathname.slice(prefix.length);
  const slashIdx = remainder.indexOf('/');
  const rawSessionId = slashIdx === -1 ? remainder : remainder.slice(0, slashIdx);
  if (!rawSessionId) return null;
  const sessionId = decodeURIComponent(rawSessionId);
  const restPath = slashIdx === -1 ? '/' : remainder.slice(slashIdx);
  return { sessionId, restPath };
}

export function resolveTerminalUpstreamUrl(
  pathname: string,
  search: string,
): string | null {
  const path = parseTerminalProxyPath(pathname);
  if (!path) return null;
  const registered = sessionUpstreams.get(path.sessionId);
  if (!registered || /%(?:2f|5c|2e|25)|\\|(?:^|\/)\.{1,2}(?:\/|$)/i.test(path.restPath)) return null;
  const base = registered.pathname.replace(/\/+$/, '');
  const nested = path.restPath.slice(base.length);
  if (!path.restPath.startsWith(base) || (nested && !nested.startsWith('/'))) return null;
  // A link to the root of a dedicated worker serves its terminal and bundled static assets.
  if (!base && nested !== '/' && !/^\/(?:__botmux\/vendor\/)?(?:xterm|addon-[a-z0-9-]+)-[0-9.]+\/[a-z0-9.-]+\.(?:js|css)$/i.test(nested)) return null;
  const upstream = new URL(registered.origin);
  upstream.pathname = path.restPath;
  upstream.search = search;
  for (const key of ['token', 'viewToken']) {
    const value = registered.searchParams.get(key);
    if (value) upstream.searchParams.set(key, value);
  }
  return upstream.toString();
}

export async function proxyTerminalHttpRequest(
  req: Request,
  upstreamUrl: string,
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  const headers = new Headers(req.headers);
  headers.delete('host');
  headers.delete('authorization');
  headers.delete('cookie');
  headers.delete('connection');
  headers.delete('upgrade');
  headers.delete('accept-encoding');

  const init: RequestInit = {
    method: req.method,
    headers,
    redirect: 'manual',
  };
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    init.body = await req.arrayBuffer();
  }

  const upstream = await fetchImpl(upstreamUrl, init);
  const outHeaders = new Headers(upstream.headers);
  // Allow embedding inside Bubai Web iframe and Mobile WebView.
  outHeaders.delete('x-frame-options');
  outHeaders.delete('content-security-policy');
  outHeaders.delete('content-encoding');
  outHeaders.delete('content-length');

  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: outHeaders,
  });
}
