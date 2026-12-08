import type { IncomingMessage } from 'node:http';
import { Injectable } from '@nestjs/common';
import { WebSocket } from 'ws';
import { AuthService } from '../../auth/auth.service.js';
import type {
  GatewaySocket,
  TerminalProxyWsData,
} from '../interfaces/gateway-socket.interface.js';

export interface TerminalProxyWsResolver {
  canReadTerminalSession(
    sessionId: string,
    organizationId?: string | null,
    viewerId?: string | null,
  ): Promise<boolean>;
  resolveTerminalUpstreamUrl(pathname: string, search: string): string | null;
}

@Injectable()
export class TerminalProxyWsGateway {
  static readonly MAX_PENDING_FRAMES = 256;
  static readonly MAX_PENDING_BYTES = 1024 * 1024; // 1MB

  private resolver: TerminalProxyWsResolver | null = null;

  constructor(private readonly authService: AuthService) {}

  registerResolver(resolver: TerminalProxyWsResolver): void {
    this.resolver = resolver;
  }

  async authenticateUpgrade(
    req: IncomingMessage,
    url: URL,
  ): Promise<{ ok: true; data: TerminalProxyWsData } | { ok: false; status: 400 | 401 | 403 }> {
    const wsHeaders = this.authService.buildSessionHeaders(req.headers, url.searchParams.get('token'));
    const identity = await this.authService.resolveRequestIdentity(wsHeaders);
    if (!identity) {
      return { ok: false, status: 401 };
    }

    const proxySid = url.pathname.split('/')[3];
    if (
      !proxySid ||
      !this.resolver ||
      !(await this.resolver.canReadTerminalSession(
        decodeURIComponent(proxySid),
        identity.organizationId,
        identity.userId,
      ))
    ) {
      return { ok: false, status: 403 };
    }

    const upstreamHttp = this.resolver.resolveTerminalUpstreamUrl(url.pathname, url.search);
    if (!upstreamHttp) {
      return { ok: false, status: 400 };
    }

    return {
      ok: true,
      data: {
        kind: 'terminal-proxy',
        upstreamWsUrl: upstreamHttp.replace(/^http/i, 'ws'),
        upstreamWs: null,
        pendingFrames: [],
        pendingBytes: 0,
      },
    };
  }

  handleOpen(ws: GatewaySocket<TerminalProxyWsData>): void {
    const upstream = new WebSocket(ws.data.upstreamWsUrl);
    ws.data.upstreamWs = upstream;

    upstream.on('open', () => {
      const queued = ws.data.pendingFrames ?? [];
      ws.data.pendingFrames = [];
      ws.data.pendingBytes = 0;
      for (const frame of queued) {
        upstream.send(frame);
      }
    });

    upstream.on('message', (data, isBinary) => {
      try {
        if (isBinary) {
          const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
          ws.send(buf);
        } else {
          ws.send(String(data));
        }
      } catch {
        // client closed
      }
    });

    upstream.on('close', () => {
      try {
        ws.close();
      } catch {
        // ignore
      }
    });

    upstream.on('error', () => {
      try {
        ws.close();
      } catch {
        // ignore
      }
    });
  }

  handleMessage(ws: GatewaySocket<TerminalProxyWsData>, raw: string | Buffer): void {
    const upstream = ws.data.upstreamWs;
    if (upstream && upstream.readyState === WebSocket.OPEN) {
      upstream.send(raw);
    } else {
      const frameBytes = typeof raw === 'string' ? Buffer.byteLength(raw, 'utf8') : raw.byteLength;
      const nextCount = ws.data.pendingFrames.length + 1;
      const nextBytes = (ws.data.pendingBytes ?? 0) + frameBytes;
      if (
        nextCount > TerminalProxyWsGateway.MAX_PENDING_FRAMES ||
        nextBytes > TerminalProxyWsGateway.MAX_PENDING_BYTES
      ) {
        ws.data.pendingFrames = [];
        ws.data.pendingBytes = 0;
        ws.close(1008, 'Pending buffer limit exceeded');
        return;
      }
      ws.data.pendingFrames.push(raw);
      ws.data.pendingBytes = nextBytes;
    }
  }

  handleClose(ws: GatewaySocket<TerminalProxyWsData>): void {
    try {
      ws.data.upstreamWs?.close();
    } catch {
      // ignore
    }
    ws.data.upstreamWs = null;
    ws.data.pendingFrames = [];
    ws.data.pendingBytes = 0;
  }
}
