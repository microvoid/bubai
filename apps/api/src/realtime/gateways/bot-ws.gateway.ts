import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { Injectable, Optional } from '@nestjs/common';
import { AuthService } from '../../auth/auth.service.js';
import { ServerLoggerService } from '../../logging/server-logger.service.js';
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

  constructor(
    private readonly authService: AuthService,
    @Optional() private readonly serverLogger?: ServerLoggerService,
  ) {}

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
    this.serverLogger?.info('Bot gateway WebSocket connected', {
      event: 'ws_connected',
      ws_kind: 'bot-gateway',
      connection_id: ws.data.connectionId,
      is_server_key: ws.data.isServerKey,
      ...(ws.data.botUserId ? { user_id: ws.data.botUserId } : {}),
    });
  }

  async handleMessage(ws: GatewaySocket<BotGatewayWsData>, raw: string | Buffer | Uint8Array): Promise<void> {
    await this.handler?.handleMessage(ws, raw);
  }

  async handleClose(ws: GatewaySocket<BotGatewayWsData>): Promise<void> {
    const boundAgentCount = ws.data.boundAgentIds.size;
    await this.handler?.handleClose(ws);
    this.serverLogger?.info('Bot gateway WebSocket disconnected', {
      event: 'ws_disconnected',
      ws_kind: 'bot-gateway',
      connection_id: ws.data.connectionId,
      is_server_key: ws.data.isServerKey,
      bound_agent_count: boundAgentCount,
      ...(ws.data.botUserId ? { user_id: ws.data.botUserId } : {}),
    });
  }

  closeAll(code = 1012, reason = 'Service Restart'): void {
    this.handler?.closeAll(code, reason);
  }
}
