import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  GatewayTimeoutException,
  Injectable,
} from '@nestjs/common';
import {
  RUNTIME_CONFIG_CAPABILITY,
  sanitizeReportedRuntimeConfig,
  sanitizeReportedRuntimeSchema,
  type AgentRuntimeConfig,
  type AgentRuntimePatch,
  type AgentRuntimeSchema,
} from '@bubx/bot-adapters/runtimes/cli/schema';
import type { MessageAttachment } from '@buzz-botmux/db';
import { WebSocket } from 'ws';
import type {
  BotGatewayWsData,
  GatewaySocket,
} from '../../../realtime/interfaces/gateway-socket.interface.js';
import type { AgentRegistrationInput } from './agent-adapter.interface.js';

export interface RuntimeCapableSocketState {
  ws: GatewaySocket<BotGatewayWsData>;
  connectionId: string;
  externalId?: string | null;
  capabilities: string[];
  runtime?: AgentRuntimeConfig;
  runtimeSchema?: AgentRuntimeSchema;
  online: boolean;
}

interface PendingRuntimeUpdate {
  agentId: string;
  connectionId: string;
  timer: ReturnType<typeof setTimeout>;
  resolve: (runtime: AgentRuntimeConfig) => void;
  reject: (err: Error) => void;
}

@Injectable()
export class BotGatewayRuntimeTracker {
  private readonly pending = new Map<string, PendingRuntimeUpdate>();

  parseHelloRegistrations(
    ws: GatewaySocket<BotGatewayWsData>,
    payload: Record<string, unknown>,
  ): {
    registrations: AgentRegistrationInput[];
    runtimeByAgent: Map<string, { runtime?: AgentRuntimeConfig; runtimeSchema?: AgentRuntimeSchema }>;
  } {
    const rawAgents = Array.isArray(payload.agents) ? payload.agents : [];
    const registrations: AgentRegistrationInput[] = [];
    const runtimeByAgent = new Map<
      string,
      { runtime?: AgentRuntimeConfig; runtimeSchema?: AgentRuntimeSchema }
    >();

    if (rawAgents.length === 0 && ws.data.botUserId) {
      const runtime = sanitizeReportedRuntimeConfig(payload.runtime);
      const runtimeSchema = sanitizeReportedRuntimeSchema(payload.runtimeSchema);
      runtimeByAgent.set(ws.data.botUserId, { runtime, runtimeSchema });
      registrations.push({
        agentId: ws.data.botUserId,
        adapterType: 'gateway',
        defaultName: typeof payload.name === 'string' ? payload.name : undefined,
        capabilities: Array.isArray(payload.capabilities)
          ? payload.capabilities.filter((c): c is string => typeof c === 'string')
          : ['progress_steps', 'interactive_ask'],
        ...(runtime !== undefined ? { runtimeConfig: runtime } : {}),
      });
      return { registrations, runtimeByAgent };
    }

    for (const item of rawAgents) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const id =
        typeof rec.id === 'string' && rec.id.trim()
          ? rec.id.trim()
          : typeof rec.agentId === 'string' && rec.agentId.trim()
            ? rec.agentId.trim()
            : '';
      if (!id) continue;
      if (!ws.data.isServerKey && ws.data.botUserId && id !== ws.data.botUserId) continue;
      const capabilities = Array.isArray(rec.capabilities)
        ? rec.capabilities.filter((c): c is string => typeof c === 'string')
        : ['progress_steps', 'interactive_ask'];
      const cliId = typeof rec.cliId === 'string' ? rec.cliId : undefined;
      const runtime = sanitizeReportedRuntimeConfig(rec.runtime);
      const runtimeSchema = sanitizeReportedRuntimeSchema(rec.runtimeSchema, cliId);
      runtimeByAgent.set(id, { runtime, runtimeSchema });
      registrations.push({
        agentId: id,
        adapterType: 'gateway',
        externalId: typeof rec.externalId === 'string' ? rec.externalId : id,
        defaultName: typeof rec.name === 'string' ? rec.name : id,
        description: typeof rec.description === 'string' ? rec.description : undefined,
        cliId,
        workingDir: typeof rec.workingDir === 'string' ? rec.workingDir : undefined,
        capabilities,
        ...(runtime !== undefined ? { runtimeConfig: runtime } : {}),
      });
    }
    return { registrations, runtimeByAgent };
  }

  handleAck(
    connectionId: string,
    payload: Record<string, unknown>,
    onAccepted: (agentId: string, runtime: AgentRuntimeConfig) => void,
  ): void {
    const requestId = typeof payload.requestId === 'string' ? payload.requestId.trim() : '';
    if (!requestId) return;
    const entry = this.pending.get(requestId);
    if (!entry || entry.connectionId !== connectionId) return;
    this.pending.delete(requestId);
    clearTimeout(entry.timer);
    if (payload.ok === true) {
      const nextRuntime = sanitizeReportedRuntimeConfig(payload.runtime) ?? {};
      onAccepted(entry.agentId, nextRuntime);
      entry.resolve(nextRuntime);
      return;
    }
    const message =
      typeof payload.error === 'string' && payload.error.trim()
        ? payload.error.trim()
        : 'Runtime update rejected by local agent';
    entry.reject(new BadRequestException(message));
  }

  rejectConnection(connectionId: string): void {
    for (const [requestId, entry] of this.pending) {
      if (entry.connectionId === connectionId) {
        this.pending.delete(requestId);
        clearTimeout(entry.timer);
        entry.reject(new ConflictException('Agent disconnected before acknowledging runtime update'));
      }
    }
  }

  async dispatchUpdate(
    state: RuntimeCapableSocketState | undefined,
    params: {
      agentId: string;
      externalId?: string | null;
      runtime: AgentRuntimePatch;
      timeoutMs?: number;
    },
  ): Promise<AgentRuntimeConfig> {
    if (!state || !state.online || state.ws.readyState !== WebSocket.OPEN) {
      throw new ConflictException('Agent is offline (not connected to /ws/bot)');
    }
    if (!state.capabilities.includes(RUNTIME_CONFIG_CAPABILITY)) {
      throw new BadRequestException('Agent does not support remote runtime configuration');
    }

    const requestId = randomUUID();
    const timeoutMs = params.timeoutMs ?? 10_000;

    return await new Promise<AgentRuntimeConfig>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(requestId)) {
          reject(new GatewayTimeoutException('Timed out waiting for local agent runtime update ACK'));
        }
      }, timeoutMs);
      timer.unref?.();

      this.pending.set(requestId, {
        agentId: params.agentId,
        connectionId: state.connectionId,
        timer,
        resolve,
        reject,
      });

      try {
        state.ws.send(
          JSON.stringify({
            type: 'bot.runtime.update',
            payload: {
              requestId,
              agentId: params.agentId,
              externalId: params.externalId ?? state.externalId ?? params.agentId,
              runtime: params.runtime,
            },
          }),
        );
      } catch (err) {
        this.pending.delete(requestId);
        clearTimeout(timer);
        reject(
          new ConflictException(
            err instanceof Error ? err.message : 'Failed to send runtime update to agent',
          ),
        );
      }
    });
  }

  parseTurnAttachments(raw: unknown): MessageAttachment[] | undefined | null {
    if (raw === undefined) return undefined;
    if (!Array.isArray(raw) || raw.length > 16) return null;
    const out: MessageAttachment[] = [];
    for (const item of raw) {
      if (!item || typeof item !== 'object') return null;
      const a = item as Record<string, unknown>;
      const url = typeof a.url === 'string' ? a.url : '';
      if (
        typeof a.id !== 'string' ||
        typeof a.name !== 'string' ||
        typeof a.mimeType !== 'string' ||
        typeof a.size !== 'number' ||
        !Number.isInteger(a.size) ||
        a.size < 0 ||
        (!/^https?:\/\//i.test(url) && !url.startsWith('/api/uploads/'))
      ) {
        return null;
      }
      out.push({
        id: a.id,
        name: a.name,
        mimeType: a.mimeType,
        size: a.size,
        url,
        ...(typeof a.width === 'number' && a.width > 0 ? { width: Math.floor(a.width) } : {}),
        ...(typeof a.height === 'number' && a.height > 0 ? { height: Math.floor(a.height) } : {}),
        ...(typeof a.durationMs === 'number' && a.durationMs > 0 ? { durationMs: Math.floor(a.durationMs) } : {}),
      });
    }
    return out;
  }
}
