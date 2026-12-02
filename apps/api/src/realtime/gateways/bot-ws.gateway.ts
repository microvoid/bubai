import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { Injectable } from '@nestjs/common';
import { AuthService } from '../../auth/auth.service.js';
import type { BotGatewayWsData, GatewaySocket } from '../interfaces/gateway-socket.interface.js';

export interface BotGatewaySocketHandler {
  handleOpen(ws: GatewaySocket<BotGatewayWsData>): void;
  handleMessage(ws: GatewaySocket<BotGatewayWsData>, raw: string | Buffer | Uint8Array): Promise<void>;
  handleClose(ws: GatewaySocket<BotGatewayWsData>): Promise<void>;
  closeAll(code?: number, reason?: string): void;
}

@Injectable()
export class BotWsGateway {
  private handler: BotGatewaySocketHandler | null = null;

  constructor(private readonly authService: AuthService) {}

  registerHandler(handler: BotGatewaySocketHandler): void {
    this.handler = handler;
  }

  async authenticateUpgrade(req: IncomingMessage, url: URL): Promise<BotGatewayWsData | null> {
    const botAuth = await this.authService.verifyBotRequest(
      req.headers,
      url.searchParams.get('token'),
    );
    if (!botAuth.ok) return null;
    return {
      kind: 'bot-gateway',
      connectionId: `gw_${randomUUID()}`,
      botUserId: botAuth.botUserId,
      isServerKey: botAuth.method !== 'bot-key',
      boundAgentIds: new Set<string>(),
    };
  }

  handleOpen(ws: GatewaySocket<BotGatewayWsData>): void {
    this.handler?.handleOpen(ws);
  }

  async handleMessage(ws: GatewaySocket<BotGatewayWsData>, raw: string | Buffer | Uint8Array): Promise<void> {
    await this.handler?.handleMessage(ws, raw);
  }

  async handleClose(ws: GatewaySocket<BotGatewayWsData>): Promise<void> {
    await this.handler?.handleClose(ws);
  }

  closeAll(code = 1012, reason = 'Service Restart'): void {
    this.handler?.closeAll(code, reason);
  }
}
