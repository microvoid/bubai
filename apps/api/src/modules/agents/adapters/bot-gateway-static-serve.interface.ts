import type {
  BotGatewayStaticServeDescriptor,
  BotStaticAppliedMount,
  BotStaticEndPayload,
  BotStaticHeadPayload,
  BotStaticRejectedMount,
} from '@bubx/bot-adapters/runtimes/cli/schema';
import type {
  BotGatewayWsData,
  GatewaySocket,
} from '../../../realtime/interfaces/gateway-socket.interface.js';

export interface StaticServeSocketState {
  ws: GatewaySocket<BotGatewayWsData>;
  connectionId: string;
  externalId?: string | null;
  capabilities: string[];
  staticServe?: BotGatewayStaticServeDescriptor;
  online: boolean;
}

export interface StaticServeSyncSnapshot {
  installationId: string;
  agentId: string;
  revision: number;
  enabled: boolean;
  ok: boolean;
  syncedAt: string;
  appliedMounts: BotStaticAppliedMount[];
  rejectedMounts: BotStaticRejectedMount[];
  error?: string;
}

export interface StaticServeAuditEntry {
  ts: string;
  installationId: string;
  method: string;
  mount: string;
  path: string;
  status: number;
  bytes: number;
  latencyMs: number;
  mode: 'gateway_tunnel' | 'upstream_http' | 'upload';
  code?: string;
  userId?: string | null;
}

export interface StaticServeStreamCallbacks {
  onHead: (head: BotStaticHeadPayload) => void;
  onChunk: (chunk: Buffer) => void;
  onEnd: (end: BotStaticEndPayload) => void;
  onError: (err: StaticServeStreamError) => void;
}

export interface StaticServeStreamSession {
  requestId: string;
  abort: (reason?: 'client_closed' | 'timeout' | 'limit_exceeded') => void;
  done: Promise<BotStaticEndPayload>;
}

export class StaticServeStreamError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}
