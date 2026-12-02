import type { IncomingMessage, Server as HttpServer } from 'node:http';
import type { Duplex } from 'node:stream';
import { BeforeApplicationShutdown, Injectable } from '@nestjs/common';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';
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
  private readonly wss = new WebSocketServer({ noServer: true });
  private pingTimer: NodeJS.Timeout | null = null;
  private attached = false;

  constructor(
    private readonly chatGateway: ChatWsGateway,
    private readonly botGateway: BotWsGateway,
    private readonly terminalGateway: TerminalProxyWsGateway,
    private readonly broadcast: BroadcastService,
  ) {}

  attach(httpServer: HttpServer): void {
    if (this.attached) return;
    this.attached = true;

    httpServer.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      void this.handleUpgrade(req, socket, head);
    });

    this.pingTimer = setInterval(() => {
      for (const client of this.wss.clients) {
        if (client.readyState === client.OPEN) {
          client.ping();
        }
      }
    }, 30_000);
    this.pingTimer.unref();
  }

  beforeApplicationShutdown(signal?: string): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    console.log(
      `[Api] Shutting down (${signal || 'shutdown'}), draining connections with WS 1012 (Service Restart)...`,
    );
    this.broadcast.closeAll(1012, 'Service Restart');
    this.botGateway.closeAll(1012, 'Service Restart');
    this.wss.close();
  }

  private async handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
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

  private bindChatSocket(rawWs: WebSocket, data: ChatWsData): void {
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

  private rejectUpgrade(socket: Duplex, status: number, message: string): void {
    socket.write(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\nContent-Length: ${message.length}\r\n\r\n${message}`);
    socket.destroy();
  }
}
