import type { WebSocket as WsWebSocket } from 'ws';

export interface GatewaySocket<TData = unknown> {
  readonly data: TData;
  readonly readyState: number;
  send(data: string | Uint8Array | Buffer): void;
  close(code?: number, reason?: string): void;
  terminate?(): void;
}

export interface ChatWsData {
  kind: 'chat';
  userId?: string;
  organizationId?: string;
  authenticated: boolean;
}

export interface BotGatewayWsData {
  kind: 'bot-gateway';
  connectionId: string;
  botUserId?: string;
  isServerKey: boolean;
  boundAgentIds: Set<string>;
}

export interface TerminalProxyWsData {
  kind: 'terminal-proxy';
  upstreamWsUrl: string;
  upstreamWs: WsWebSocket | null;
  pendingFrames: Array<string | Buffer>;
  pendingBytes?: number;
}

export type WsClientData = ChatWsData | BotGatewayWsData | TerminalProxyWsData;

export interface ChannelEventEnvelope {
  type: string;
  payload: unknown;
}

export class WsSocketAdapter<TData> implements GatewaySocket<TData> {
  constructor(
    private readonly raw: WsWebSocket,
    public readonly data: TData,
  ) {}

  get readyState(): number {
    return this.raw.readyState;
  }

  send(data: string | Uint8Array | Buffer): void {
    this.raw.send(data);
  }

  close(code?: number, reason?: string): void {
    this.raw.close(code, reason);
  }

  terminate(): void {
    this.raw.terminate();
  }
}
