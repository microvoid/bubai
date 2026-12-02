import { Injectable, OnModuleInit } from '@nestjs/common';
import type { Request as ExpressRequest, Response as ExpressResponse } from 'express';
import {
  TerminalProxyWsGateway,
  type TerminalProxyWsResolver,
} from '../../../realtime/gateways/terminal-proxy-ws.gateway.js';
import { SessionAccessPolicy } from '../policies/session-access.policy.js';

@Injectable()
export class TerminalProxyService implements TerminalProxyWsResolver, OnModuleInit {
  private readonly sessionUpstreams = new Map<string, URL>();

  constructor(
    private readonly sessionAccess: SessionAccessPolicy,
    private readonly wsGateway: TerminalProxyWsGateway,
  ) {}

  onModuleInit(): void {
    this.wsGateway.registerResolver(this);
  }

  canReadTerminalSession(
    sessionId: string,
    organizationId?: string | null,
    viewerId?: string | null,
  ): Promise<boolean> {
    return this.sessionAccess.canReadTerminalSession(sessionId, organizationId, viewerId);
  }

  registerSessionUpstream(sessionId: string, upstreamUrl: string): URL {
    const parsed = new URL(upstreamUrl);
    this.sessionUpstreams.set(sessionId, parsed);
    return parsed;
  }

  buildProxiedTerminalUrl(publicOrigin: string, sessionId: string, upstreamUrl: string): string {
    const parsed = this.registerSessionUpstream(sessionId, upstreamUrl);
    const cleanOrigin = publicOrigin.replace(/\/+$/, '');
    const cleanPath = parsed.pathname.startsWith('/') ? parsed.pathname : `/${parsed.pathname}`;
    return `${cleanOrigin}/api/terminal-proxy/${encodeURIComponent(sessionId)}${cleanPath}${parsed.search}`;
  }

  parseTerminalProxyPath(pathname: string): { sessionId: string; restPath: string } | null {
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

  resolveTerminalUpstreamUrl(pathname: string, search: string): string | null {
    const parsedPath = this.parseTerminalProxyPath(pathname);
    if (!parsedPath) return null;
    const registered = this.sessionUpstreams.get(parsedPath.sessionId);
    if (
      !registered ||
      /%(?:2f|5c|2e|25)|\\|(?:^|\/)\.{1,2}(?:\/|$)/i.test(parsedPath.restPath)
    ) {
      return null;
    }
    const base = registered.pathname.replace(/\/+$/, '');
    const nested = parsedPath.restPath.slice(base.length);
    if (!parsedPath.restPath.startsWith(base) || (nested && !nested.startsWith('/'))) {
      return null;
    }
    if (
      !base &&
      nested !== '/' &&
      !/^\/(?:__botmux\/vendor\/)?(?:xterm|addon-[a-z0-9-]+)-[0-9.]+\/[a-z0-9.-]+\.(?:js|css)$/i.test(
        nested,
      )
    ) {
      return null;
    }
    const upstream = new URL(registered.origin);
    upstream.pathname = parsedPath.restPath;
    upstream.search = search;
    for (const key of ['token', 'viewToken']) {
      const value = registered.searchParams.get(key);
      if (value) upstream.searchParams.set(key, value);
    }
    return upstream.toString();
  }

  async proxyHttpRequest(
    req: ExpressRequest,
    res: ExpressResponse,
    upstreamUrl: string,
    fetchImpl: typeof fetch = fetch,
  ): Promise<void> {
    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) {
      if (value === undefined) continue;
      const lower = key.toLowerCase();
      if (
        lower === 'host' ||
        lower === 'authorization' ||
        lower === 'cookie' ||
        lower === 'connection' ||
        lower === 'upgrade' ||
        lower === 'accept-encoding'
      ) {
        continue;
      }
      if (Array.isArray(value)) {
        for (const item of value) headers.append(key, item);
      } else {
        headers.set(key, value);
      }
    }

    const init: RequestInit = {
      method: req.method,
      headers,
      redirect: 'manual',
    };
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      if (Buffer.isBuffer(req.body)) {
        init.body = new Uint8Array(req.body);
      } else if (typeof req.body === 'string') {
        init.body = req.body;
      } else if (req.body && typeof req.body === 'object' && Object.keys(req.body).length > 0) {
        init.body = JSON.stringify(req.body);
      }
    }

    const upstream = await fetchImpl(upstreamUrl, init);
    res.status(upstream.status);
    upstream.headers.forEach((value, key) => {
      const lower = key.toLowerCase();
      if (
        lower === 'x-frame-options' ||
        lower === 'content-security-policy' ||
        lower === 'content-encoding' ||
        lower === 'content-length'
      ) {
        return;
      }
      res.setHeader(key, value);
    });
    const arrayBuffer = await upstream.arrayBuffer();
    res.send(Buffer.from(arrayBuffer));
  }
}
