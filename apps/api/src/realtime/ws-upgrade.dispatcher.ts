import type { IncomingMessage, Server as HttpServer } from 'node:http';
import type { Duplex } from 'node:stream';
import { BeforeApplicationShutdown, Injectable, Optional } from '@nestjs/common';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';
import { AuthService } from '../auth/auth.service.js';
import { BroadcastService } from './broadcast.service.js';
import { BotWsGateway } from './gateways/bot-ws.gateway.js';
import { ChatWsGateway } from './gateways/chat-ws.gateway.js';
import { TerminalProxyWsGateway } from './gateways/terminal-proxy-ws.gateway.js';
import {
  WsSocketAdapter,
  type BotGatewayWsData,
  type ChatWsData,
  type TerminalProxyWsData,
} from './interfaces/gateway-socket.interface.js';

@Injectable()
export class WsUpgradeDispatcher implements BeforeApplicationShutdown {
  static readonly MAX_PAYLOAD_BYTES = 2 * 1024 * 1024; // 2MB
  static readonly DEFAULT_PING_INTERVAL_MS = 15_000;

  private readonly wss = new WebSocketServer({
    noServer: true,
    maxPayload: WsUpgradeDispatcher.MAX_PAYLOAD_BYTES,
  });
  private readonly aliveSockets = new WeakMap<WebSocket, boolean>();
  private pingTimer: NodeJS.Timeout | null = null;
  private forceCloseTimer: NodeJS.Timeout | null = null;
  private httpServer: HttpServer | null = null;
  private shuttingDown = false;
  private attached = false;

  constructor(
    private readonly chatGateway: ChatWsGateway,
    private readonly botGateway: BotWsGateway,
    private readonly terminalGateway: TerminalProxyWsGateway,
    private readonly broadcast: BroadcastService,
    @Optional() private readonly authService?: AuthService,
  ) {}

  attach(httpServer: HttpServer, options?: { pingIntervalMs?: number }): void {
    if (this.attached) return;
    this.attached = true;
    this.httpServer = httpServer;

    httpServer.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      void this.handleUpgrade(req, socket, head);
    });

    const pingIntervalMs = options?.pingIntervalMs ?? WsUpgradeDispatcher.DEFAULT_PING_INTERVAL_MS;
    this.pingTimer = setInterval(() => {
      for (const client of this.wss.clients) {
        if (client.readyState !== client.OPEN) continue;
        if (this.aliveSockets.get(client) === false) {
          try {
            client.terminate();
          } catch {
            // ignore terminate errors on already-closing sockets
          }
          continue;
        }
        this.aliveSockets.set(client, false);
        try {
          client.ping();
        } catch {
          try {
            client.terminate();
          } catch {
            // ignore
          }
        }
      }
    }, pingIntervalMs);
    this.pingTimer.unref();
  }

  beforeApplicationShutdown(signal?: string): void {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    console.log(
      `[Api] Shutting down (${signal || 'shutdown'}), draining connections with WS 1012 (Service Restart)...`,
    );
    this.broadcast.closeAll(1012, 'Service Restart');
    this.botGateway.closeAll(1012, 'Service Restart');
    for (const client of this.wss.clients) {
      if (client.readyState === client.OPEN || client.readyState === client.CONNECTING) {
        try {
          client.close(1012, 'Service Restart');
        } catch {
          // ignore close errors on half-open sockets
        }
      }
    }
    this.httpServer?.closeIdleConnections?.();
    this.wss.close();
    this.forceCloseTimer = setTimeout(() => {
      for (const client of this.wss.clients) {
        try {
          client.terminate();
        } catch {
          // ignore
        }
      }
      this.httpServer?.closeAllConnections?.();
    }, 2_000);
    this.forceCloseTimer.unref();
  }

  private async handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    if (this.shuttingDown) {
      this.rejectUpgrade(socket, 503, 'Service Unavailable');
      return;
    }
    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);

      if (url.pathname === '/ws/bot') {
        const data = await this.botGateway.authenticateUpgrade(req, url);
        if (!data) {
          this.rejectUpgrade(socket, 401, 'Unauthorized');
          return;
        }
        this.wss.handleUpgrade(req, socket, head, (rawWs) => {
          this.bindBotSocket(rawWs, data);
        });
        return;
      }

      if (url.pathname === '/ws') {
        if (!this.isOriginAllowed(req)) {
          this.rejectUpgrade(socket, 403, 'Forbidden');
          return;
        }
        const data = await this.chatGateway.authenticateUpgrade(req, url);
        if (!data) {
          this.rejectUpgrade(socket, 401, 'Unauthorized');
          return;
        }
        this.wss.handleUpgrade(req, socket, head, (rawWs) => {
          this.bindChatSocket(rawWs, data);
        });
        return;
      }

      if (url.pathname.startsWith('/api/terminal-proxy/')) {
        if (!this.isOriginAllowed(req)) {
          this.rejectUpgrade(socket, 403, 'Forbidden');
          return;
        }
        const auth = await this.terminalGateway.authenticateUpgrade(req, url);
        if (!auth.ok) {
          const text = auth.status === 401 ? 'Unauthorized' : auth.status === 403 ? 'Forbidden' : 'Bad Request';
          this.rejectUpgrade(socket, auth.status, text);
          return;
        }
        this.wss.handleUpgrade(req, socket, head, (rawWs) => {
          this.bindTerminalSocket(rawWs, auth.data);
        });
        return;
      }

      this.rejectUpgrade(socket, 404, 'Not Found');
    } catch {
      this.rejectUpgrade(socket, 400, 'Bad Request');
    }
  }

  private trackSocketLiveness(rawWs: WebSocket): void {
    this.aliveSockets.set(rawWs, true);
    rawWs.on('pong', () => {
      this.aliveSockets.set(rawWs, true);
    });
    rawWs.on('message', () => {
      this.aliveSockets.set(rawWs, true);
    });
  }

  private bindChatSocket(rawWs: WebSocket, data: ChatWsData): void {
    this.trackSocketLiveness(rawWs);
    const adapter = new WsSocketAdapter(rawWs, data);
    this.chatGateway.handleOpen(adapter);
    rawWs.on('message', (raw: RawData) => {
      void this.chatGateway.handleMessage(adapter, this.normalizeRaw(raw));
    });
    rawWs.on('close', () => {
      void this.chatGateway.handleClose(adapter);
    });
  }

  private bindBotSocket(rawWs: WebSocket, data: BotGatewayWsData): void {
    this.trackSocketLiveness(rawWs);
    const adapter = new WsSocketAdapter(rawWs, data);
    this.botGateway.handleOpen(adapter);
    rawWs.on('message', (raw: RawData) => {
      void this.botGateway.handleMessage(adapter, this.normalizeRaw(raw));
    });
    rawWs.on('close', () => {
      void this.botGateway.handleClose(adapter);
    });
  }

  private bindTerminalSocket(rawWs: WebSocket, data: TerminalProxyWsData): void {
    this.trackSocketLiveness(rawWs);
    const adapter = new WsSocketAdapter(rawWs, data);
    this.terminalGateway.handleOpen(adapter);
    rawWs.on('message', (raw: RawData, isBinary: boolean) => {
      const payload = isBinary ? this.normalizeBuffer(raw) : String(raw);
      this.terminalGateway.handleMessage(adapter, payload);
    });
    rawWs.on('close', () => {
      this.terminalGateway.handleClose(adapter);
    });
  }

  private normalizeRaw(raw: RawData): Buffer {
    return this.normalizeBuffer(raw);
  }

  private normalizeBuffer(raw: RawData): Buffer {
    if (Buffer.isBuffer(raw)) return raw;
    if (Array.isArray(raw)) return Buffer.concat(raw);
    return Buffer.from(raw);
  }

  private isOriginAllowed(req: IncomingMessage): boolean {
    const rawOrigin = req.headers.origin;
    const origin = Array.isArray(rawOrigin) ? rawOrigin[0] : rawOrigin;
    if (!origin) return true;
    return this.authService ? this.authService.isOriginTrusted(origin) : true;
  }

  private rejectUpgrade(socket: Duplex, status: number, message: string): void {
    socket.write(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\nContent-Length: ${message.length}\r\n\r\n${message}`);
    socket.destroy();
  }
}
