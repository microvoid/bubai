import { Inject, Injectable, OnModuleDestroy, Optional } from '@nestjs/common';
import { WebSocket } from 'ws';
import type { TurnDispatchResult } from './agent-adapter.interface.js';
import type { ConnectedAgentState } from './bot-gateway-protocol.interface.js';

export const TURN_DELIVERY_OPTIONS = Symbol('BOT_GATEWAY_TURN_DELIVERY_OPTIONS');

export interface TurnDeliveryTrackerOptions {
  ackTimeoutMs?: number;
  redeliverWindowMs?: number;
  maxAttempts?: number;
}

interface PendingTurnDelivery {
  eventId: string;
  turnId: string;
  botId: string;
  eventJson: string;
  connectionId: string | null;
  state: 'awaiting_ack' | 'awaiting_reconnect';
  attempts: number;
  ackTimer: ReturnType<typeof setTimeout> | null;
  deadlineTimer: ReturnType<typeof setTimeout>;
  resolve: (result: TurnDispatchResult) => void;
  onStaleSocket: (botId: string, connectionId: string) => void;
}

/**
 * Tracks in-flight `turn.requested` frames on `/ws/bot` connections that advertise
 * `protocolFeatures: ['turn_ack']`.
 *
 * When a half-open / zombie TCP socket silently swallows `ws.send(turn.requested)`,
 * the missing `bot.turn.ack` triggers immediate zombie termination and holds the
 * event for automatic redelivery as soon as the bridge reconnects via `bot.hello`.
 */
@Injectable()
export class BotGatewayTurnDeliveryTracker implements OnModuleDestroy {
  static readonly DEFAULT_ACK_TIMEOUT_MS = 4_000;
  static readonly DEFAULT_REDELIVER_WINDOW_MS = 30_000;
  static readonly DEFAULT_MAX_ATTEMPTS = 3;

  private readonly pendingByEventId = new Map<string, PendingTurnDelivery>();
  private readonly ackTimeoutMs: number;
  private readonly redeliverWindowMs: number;
  private readonly maxAttempts: number;

  constructor(@Optional() @Inject(TURN_DELIVERY_OPTIONS) options?: TurnDeliveryTrackerOptions) {
    const rawAck = options?.ackTimeoutMs ?? BotGatewayTurnDeliveryTracker.DEFAULT_ACK_TIMEOUT_MS;
    const rawWindow =
      options?.redeliverWindowMs ?? BotGatewayTurnDeliveryTracker.DEFAULT_REDELIVER_WINDOW_MS;
    const rawAttempts = options?.maxAttempts ?? BotGatewayTurnDeliveryTracker.DEFAULT_MAX_ATTEMPTS;
    this.ackTimeoutMs = Number.isFinite(rawAck) && rawAck > 0 ? Math.floor(rawAck) : 4_000;
    this.redeliverWindowMs =
      Number.isFinite(rawWindow) && rawWindow >= 0 ? Math.floor(rawWindow) : 30_000;
    this.maxAttempts = Number.isFinite(rawAttempts) && rawAttempts >= 1 ? Math.floor(rawAttempts) : 3;
  }

  onModuleDestroy(): void {
    this.clearAll();
  }

  dispatch(params: {
    agentId: string;
    eventId: string;
    turnId: string;
    eventJson: string;
    state: ConnectedAgentState;
    onStaleSocket: (botId: string, connectionId: string) => void;
  }): Promise<TurnDispatchResult> {
    const { agentId, eventId, turnId, eventJson, state, onStaleSocket } = params;
    if (!state.supportsTurnAck) {
      try {
        state.ws.send(eventJson);
        return Promise.resolve({
          ok: true,
          adapterType: 'gateway',
          adapterMeta: { adapter: 'gateway', eventId, connectionId: state.connectionId },
        });
      } catch (err) {
        return Promise.resolve({
          ok: false,
          adapterType: 'gateway',
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return new Promise<TurnDispatchResult>((resolve) => {
      const deadlineMs = this.ackTimeoutMs + this.redeliverWindowMs;
      const entry: PendingTurnDelivery = {
        eventId,
        turnId,
        botId: agentId,
        eventJson,
        connectionId: null,
        state: 'awaiting_reconnect',
        attempts: 0,
        ackTimer: null,
        deadlineTimer: setTimeout(() => {
          if (this.pendingByEventId.get(eventId) !== entry) return;
          this.settle(entry, {
            ok: false,
            adapterType: 'gateway',
            error: 'Agent did not acknowledge turn dispatch (connection lost)',
          });
        }, deadlineMs),
        resolve,
        onStaleSocket,
      };
      entry.deadlineTimer.unref?.();
      this.pendingByEventId.set(eventId, entry);
      this.sendAttempt(entry, state);
    });
  }

  handleAck(
    connectionId: string,
    boundAgentIds: ReadonlySet<string>,
    payload: Record<string, unknown>,
  ): { botId: string; turnId: string } | null {
    const eventId = typeof payload.eventId === 'string' ? payload.eventId.trim() : '';
    const turnId = typeof payload.turnId === 'string' ? payload.turnId.trim() : '';
    const botId = typeof payload.botId === 'string' ? payload.botId.trim() : '';

    let entry: PendingTurnDelivery | undefined;
    if (eventId) {
      entry = this.pendingByEventId.get(eventId);
    } else if (turnId) {
      for (const candidate of this.pendingByEventId.values()) {
        if (candidate.turnId === turnId && candidate.connectionId === connectionId) {
          entry = candidate;
          break;
        }
      }
    }
    if (!entry) return null;
    if (!boundAgentIds.has(entry.botId)) return null;
    if (botId && botId !== entry.botId) return null;
    if (entry.connectionId !== connectionId) return null;

    this.settle(entry, {
      ok: true,
      adapterType: 'gateway',
      adapterMeta: { adapter: 'gateway', eventId: entry.eventId, connectionId },
    });
    return { botId: entry.botId, turnId: entry.turnId };
  }

  confirmTurn(botId: string, turnId: string, connectionId?: string): void {
    if (!botId || !turnId) return;
    for (const entry of [...this.pendingByEventId.values()]) {
      if (entry.botId !== botId || entry.turnId !== turnId) continue;
      this.settle(entry, {
        ok: true,
        adapterType: 'gateway',
        adapterMeta: {
          adapter: 'gateway',
          eventId: entry.eventId,
          connectionId: connectionId ?? entry.connectionId ?? '',
        },
      });
    }
  }

  confirmActiveTurns(botId: string, activeTurnIds: ReadonlySet<string>, connectionId: string): void {
    if (!activeTurnIds.size) return;
    for (const turnId of activeTurnIds) {
      this.confirmTurn(botId, turnId, connectionId);
    }
  }

  onConnectionClosed(connectionId: string): void {
    for (const entry of [...this.pendingByEventId.values()]) {
      if (entry.connectionId !== connectionId) continue;
      this.clearAckTimer(entry);
      entry.connectionId = null;
      entry.state = 'awaiting_reconnect';
      if (this.redeliverWindowMs <= 0 || entry.attempts >= this.maxAttempts) {
        this.settle(entry, {
          ok: false,
          adapterType: 'gateway',
          error: 'Agent disconnected before acknowledging turn dispatch',
        });
      }
    }
  }

  onAgentConnected(
    agentId: string,
    state: ConnectedAgentState,
    activeTurnIds?: ReadonlySet<string>,
  ): void {
    for (const entry of [...this.pendingByEventId.values()]) {
      if (entry.botId !== agentId) continue;
      if (activeTurnIds?.has(entry.turnId)) {
        this.settle(entry, {
          ok: true,
          adapterType: 'gateway',
          adapterMeta: { adapter: 'gateway', eventId: entry.eventId, connectionId: state.connectionId },
        });
        continue;
      }
      if (entry.connectionId === state.connectionId) continue;
      if (!state.online || state.ws.readyState !== WebSocket.OPEN) continue;

      if (!state.supportsTurnAck) {
        try {
          state.ws.send(entry.eventJson);
          this.settle(entry, {
            ok: true,
            adapterType: 'gateway',
            adapterMeta: { adapter: 'gateway', eventId: entry.eventId, connectionId: state.connectionId },
          });
        } catch {
          // Wait for next reconnect or deadline expiry.
        }
        continue;
      }

      if (entry.attempts >= this.maxAttempts) {
        this.settle(entry, {
          ok: false,
          adapterType: 'gateway',
          error: 'Agent did not acknowledge turn dispatch after reconnect',
        });
        continue;
      }
      this.sendAttempt(entry, state);
    }
  }

  cancelTurn(turnId: string, reason = 'Turn cancelled before delivery acknowledgement'): boolean {
    let cancelled = false;
    for (const entry of [...this.pendingByEventId.values()]) {
      if (entry.turnId !== turnId) continue;
      cancelled = true;
      this.settle(entry, { ok: false, adapterType: 'gateway', error: reason });
    }
    return cancelled;
  }

  clearAll(): void {
    for (const entry of [...this.pendingByEventId.values()]) {
      this.settle(entry, {
        ok: false,
        adapterType: 'gateway',
        error: 'Gateway shutting down before turn acknowledgement',
      });
    }
  }

  private sendAttempt(entry: PendingTurnDelivery, state: ConnectedAgentState): void {
    this.clearAckTimer(entry);
    entry.attempts += 1;
    entry.connectionId = state.connectionId;
    entry.state = 'awaiting_ack';
    try {
      state.ws.send(entry.eventJson);
    } catch {
      const staleConnId = state.connectionId;
      entry.connectionId = null;
      entry.state = 'awaiting_reconnect';
      if (this.redeliverWindowMs <= 0 || entry.attempts >= this.maxAttempts) {
        this.settle(entry, {
          ok: false,
          adapterType: 'gateway',
          error: 'Failed to send turn over gateway socket',
        });
      }
      entry.onStaleSocket(entry.botId, staleConnId);
      return;
    }

    const expectedConnId = state.connectionId;
    entry.ackTimer = setTimeout(() => {
      if (this.pendingByEventId.get(entry.eventId) !== entry) return;
      if (entry.connectionId !== expectedConnId) return;
      entry.ackTimer = null;
      entry.connectionId = null;
      entry.state = 'awaiting_reconnect';
      if (this.redeliverWindowMs <= 0 || entry.attempts >= this.maxAttempts) {
        this.settle(entry, {
          ok: false,
          adapterType: 'gateway',
          error: 'Agent did not acknowledge turn dispatch (connection lost)',
        });
      }
      entry.onStaleSocket(entry.botId, expectedConnId);
    }, this.ackTimeoutMs);
    entry.ackTimer.unref?.();
  }

  private clearAckTimer(entry: PendingTurnDelivery): void {
    if (entry.ackTimer) {
      clearTimeout(entry.ackTimer);
      entry.ackTimer = null;
    }
  }

  private settle(entry: PendingTurnDelivery, result: TurnDispatchResult): void {
    if (this.pendingByEventId.get(entry.eventId) !== entry) return;
    this.pendingByEventId.delete(entry.eventId);
    this.clearAckTimer(entry);
    clearTimeout(entry.deadlineTimer);
    entry.resolve(result);
  }
}
