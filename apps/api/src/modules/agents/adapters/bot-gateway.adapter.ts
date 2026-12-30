import { randomUUID } from 'node:crypto';
import { Injectable, OnModuleInit } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import type { AgentRuntimeConfig, AgentRuntimePatch } from '@bubx/bot-adapters/runtimes/cli/schema';
import type { BotmuxPendingAsk, DashboardAskAnswerRequest } from '@bubx/bot-adapters/runtimes/botmux/client';
import { WebSocket } from 'ws';
import { AgentsDisconnectedEvent, AsksChangedEvent, BotGatewayAgentsConnectedEvent, PresenceChangedEvent } from '../../../common/events/domain-events.js';
import { EventNames } from '../../../common/events/event-names.js';
import { BotWsGateway, type BotGatewaySocketHandler } from '../../../realtime/gateways/bot-ws.gateway.js';
import type { BotGatewayWsData, GatewaySocket } from '../../../realtime/interfaces/gateway-socket.interface.js';
import type { AgentAdapter, AgentRuntimePresence, TurnDispatchRequest, TurnDispatchResult } from './agent-adapter.interface.js';
import { BotGatewayProtocol, type ConnectedAgentState, type GatewayTurnHooks } from './bot-gateway-protocol.interface.js';
import { BotGatewayDelegationTracker, type DelegationCapableSocketState } from './bot-gateway-delegation.adapter.js';
import { BotGatewayDisconnectGraceTracker } from './bot-gateway-disconnect-grace.adapter.js';
import { BotGatewayRuntimeTracker } from './bot-gateway-runtime.adapter.js';
import { BotGatewayStaticServeTracker, type StaticServeSocketState } from './bot-gateway-static-serve.adapter.js';
import { BotGatewayThreadExportTracker, type ThreadExportRequestParams, type ThreadExportResult } from './bot-gateway-thread-export.adapter.js';
import { BotGatewayTurnDeliveryTracker } from './bot-gateway-turn-delivery.adapter.js';
import { WebhookAgentAdapter } from './webhook-agent.adapter.js';

export type { GatewayTurnHooks };

@Injectable()
export class BotGatewayAdapter implements AgentAdapter, BotGatewaySocketHandler, OnModuleInit {
  readonly type = 'gateway' as const;
  private readonly connections = new Map<string, GatewaySocket<BotGatewayWsData>>();
  private readonly socketQueues = new Map<string, Promise<void>>();
  private readonly agentConnections = new Map<string, ConnectedAgentState>();
  private readonly nativeAsks = new Map<string, BotmuxPendingAsk>();
  private hooks: GatewayTurnHooks | null = null;

  constructor(
    private readonly botWsGateway: BotWsGateway,
    private readonly webhookAdapter: WebhookAgentAdapter,
    private readonly events: EventEmitter2,
    private readonly runtimeTracker: BotGatewayRuntimeTracker = new BotGatewayRuntimeTracker(),
    private readonly threadExportTracker: BotGatewayThreadExportTracker = new BotGatewayThreadExportTracker(),
    private readonly staticServeTracker: BotGatewayStaticServeTracker = new BotGatewayStaticServeTracker(),
    readonly delegationTracker: BotGatewayDelegationTracker = new BotGatewayDelegationTracker(),
    private readonly disconnectGrace: BotGatewayDisconnectGraceTracker = new BotGatewayDisconnectGraceTracker(),
    private readonly turnDeliveryTracker: BotGatewayTurnDeliveryTracker = new BotGatewayTurnDeliveryTracker(),
  ) {}

  onModuleInit(): void { this.botWsGateway.registerHandler(this); }
  registerHooks(hooks: GatewayTurnHooks): void { this.hooks = hooks; }

  isAgentOnline(agentId: string): boolean {
    const state = this.agentConnections.get(agentId);
    return Boolean(state && state.online && state.ws.readyState === WebSocket.OPEN);
  }

  waitForReconnectInGrace(agentId: string): Promise<boolean> {
    if (this.isAgentOnline(agentId)) return Promise.resolve(true);
    return this.disconnectGrace.waitForReconnect(agentId);
  }

  isTurnActiveOnConnectedBridge(agentId: string, turnId: string): boolean {
    const state = this.agentConnections.get(agentId);
    if (state?.online && state.ws.readyState === WebSocket.OPEN && state.activeTurnIds?.has(turnId)) {
      return true;
    }
    return this.disconnectGrace.hasActiveTurn(agentId, turnId);
  }

  clearActiveTurn(agentId: string, turnId: string): void {
    this.agentConnections.get(agentId)?.activeTurnIds?.delete(turnId);
    this.disconnectGrace.clearActiveTurn(agentId, turnId);
  }

  getAgentPresence(agentId: string): AgentRuntimePresence | null {
    const state = this.agentConnections.get(agentId);
    if (!state || state.ws.readyState !== WebSocket.OPEN) {
      return this.disconnectGrace.getPresence(agentId);
    }
    return {
      online: state.online, adapterType: 'gateway', capabilities: state.capabilities,
      cliId: state.cliId, workingDir: state.workingDir, defaultName: state.defaultName,
      runtime: state.runtime, runtimeSchema: state.runtimeSchema, staticServe: state.staticServe,
    };
  }

  getStaticServeSocket(agentId: string): StaticServeSocketState | undefined { return this.agentConnections.get(agentId); }
  getDelegationSocket(agentId: string): DelegationCapableSocketState | undefined { return this.agentConnections.get(agentId); }

  getConnectedAgentIds(): string[] {
    const ids: string[] = [];
    for (const [id, state] of this.agentConnections.entries()) {
      if (state.online && state.ws.readyState === WebSocket.OPEN) ids.push(id);
    }
    return ids;
  }

  closeAll(code = 1012, reason = 'Service Restart'): void {
    this.disconnectGrace.clearAll();
    this.turnDeliveryTracker.clearAll();
    for (const ws of this.connections.values()) {
      try { ws.close(code, reason); } catch { /* ignore */ }
    }
  }

  async getPendingAsks(): Promise<BotmuxPendingAsk[]> { return Array.from(this.nativeAsks.values()); }
  hasNativeAsk(askId: string): boolean { return this.nativeAsks.has(askId); }
  hasPermissionAsk(askId: string): boolean { return Boolean(this.nativeAsks.get(askId.trim())?.permissionOwnerId); }

  async createNativeAsk(input: Omit<BotmuxPendingAsk, 'askId'> & { askId?: string }, expiresAt?: number): Promise<BotmuxPendingAsk> {
    const ask: BotmuxPendingAsk = { ...input, askId: input.askId?.trim() || `ask_${randomUUID()}`, createdAt: input.createdAt ?? Date.now() };
    this.nativeAsks.set(ask.askId, ask);
    if (expiresAt !== undefined) {
      setTimeout(() => {
        if (this.nativeAsks.get(ask.askId) !== ask) return;
        this.nativeAsks.delete(ask.askId);
        void this.events.emitAsync(EventNames.AsksChanged, new AsksChangedEvent());
      }, Math.min(2_147_483_647, Math.max(1, expiresAt - Date.now()))).unref();
    }
    await this.events.emitAsync(EventNames.AsksChanged, new AsksChangedEvent());
    return ask;
  }

  async removeTurnPermissions(messageId: string): Promise<void> {
    let removed = false;
    for (const [id, ask] of this.nativeAsks) {
      if (ask.permissionOwnerId && ask.sessionId === messageId) { this.nativeAsks.delete(id); removed = true; }
    }
    if (removed) await this.events.emitAsync(EventNames.AsksChanged, new AsksChangedEvent());
  }

  async answerAsk(req: DashboardAskAnswerRequest, permissionOwnerId?: string): Promise<{ ok: boolean; status: number; body: unknown }> {
    const ask = this.nativeAsks.get(req.askId);
    if (!ask || ask.larkAppId !== req.larkAppId || ask.permissionOwnerId !== permissionOwnerId) {
      return { ok: false, status: 404, body: { ok: false, error: 'Ask not found' } };
    }
    this.nativeAsks.delete(req.askId);
    const state = this.agentConnections.get(ask.larkAppId);
    if (state && state.ws.readyState === WebSocket.OPEN) {
      state.ws.send(JSON.stringify({ type: 'ask.answered', payload: { ...req, permissionOwnerId } }));
    } else if (permissionOwnerId) {
      await this.events.emitAsync(EventNames.AsksChanged, new AsksChangedEvent());
      return { ok: false, status: 409, body: { error: 'Agent disconnected' } };
    }
    await this.events.emitAsync(EventNames.AsksChanged, new AsksChangedEvent());
    return { ok: true, status: 200, body: { ok: true, askId: req.askId } };
  }

  handleOpen(ws: GatewaySocket<BotGatewayWsData>): void {
    this.connections.set(ws.data.connectionId, ws);
    if (ws.data.botUserId && !ws.data.isServerKey) {
      ws.data.boundAgentIds.add(ws.data.botUserId);
      this.agentConnections.set(ws.data.botUserId, {
        ws, connectionId: ws.data.connectionId, capabilities: ['progress_steps', 'interactive_ask'], online: true, lastHeartbeatAt: Date.now(),
      });
      const wasInGrace = ws.readyState === WebSocket.OPEN
        ? this.disconnectGrace.resolveReconnected(ws.data.botUserId)
        : this.disconnectGrace.cancel(ws.data.botUserId);
      if (!wasInGrace) void this.events.emitAsync(EventNames.PresenceChanged, new PresenceChangedEvent());
    }
  }

  handleMessage(
    ws: GatewaySocket<BotGatewayWsData>,
    raw: string | Buffer | Uint8Array,
  ): Promise<void> {
    const connectionId = ws.data.connectionId;
    const prev = this.socketQueues.get(connectionId) ?? Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(() => this.processMessage(ws, raw))
      .catch(() => {});
    this.socketQueues.set(connectionId, next);
    void next.finally(() => {
      if (this.socketQueues.get(connectionId) === next) {
        this.socketQueues.delete(connectionId);
      }
    });
    return next;
  }

  private async processMessage(
    ws: GatewaySocket<BotGatewayWsData>,
    raw: string | Buffer | Uint8Array,
  ): Promise<void> {
    let msg: { type?: string; payload?: Record<string, unknown> };
    try {
      msg = JSON.parse(String(raw)) as { type?: string; payload?: Record<string, unknown> };
    } catch {
      ws.send(JSON.stringify({ type: 'bot.error', payload: { error: 'Invalid JSON frame' } }));
      return;
    }

    const type = msg.type;
    const payload = msg.payload || {};

    if (type === 'bot.ping' || type === 'ping') {
      const now = Date.now();
      const activeTurnIds = BotGatewayProtocol.parseActiveTurnIds(payload.activeTurnIds);
      for (const agentId of ws.data.boundAgentIds) {
        const state = this.agentConnections.get(agentId);
        if (state && state.connectionId === ws.data.connectionId) {
          state.lastHeartbeatAt = now;
          if (activeTurnIds) {
            state.reportsActiveTurnIds = true;
            state.activeTurnIds = new Set(activeTurnIds);
            this.turnDeliveryTracker.confirmActiveTurns(agentId, state.activeTurnIds, ws.data.connectionId);
          }
        }
      }
      ws.send(JSON.stringify({ type: 'bot.pong', payload: { ts: now } }));
      return;
    }

    if (type === 'bot.hello') {
      const { registrations, runtimeByAgent } = this.runtimeTracker.parseHelloRegistrations(ws, payload);
      const activeTurnIds = BotGatewayProtocol.parseActiveTurnIds(payload.activeTurnIds);
      const protocolFeatures = BotGatewayProtocol.parseProtocolFeatures(payload.protocolFeatures);
      const boundIds: string[] = [];
      const activeTurnIdsByAgent: Record<string, string[]> = {};

      if (registrations.length > 0) {
        await this.hooks?.onAgentsRegistered(registrations);
        const now = Date.now();
        for (const reg of registrations) {
          const reported = runtimeByAgent.get(reg.agentId);
          ws.data.boundAgentIds.add(reg.agentId);
          boundIds.push(reg.agentId);
          const prev = this.agentConnections.get(reg.agentId);
          const nextActiveTurns =
            activeTurnIds !== undefined
              ? new Set(activeTurnIds)
              : prev?.connectionId === ws.data.connectionId && prev.activeTurnIds
                ? prev.activeTurnIds
                : new Set<string>();
          if (nextActiveTurns.size > 0) activeTurnIdsByAgent[reg.agentId] = [...nextActiveTurns];
          const reportsActiveTurnIds =
            activeTurnIds !== undefined
              ? true
              : prev?.connectionId === ws.data.connectionId && Boolean(prev.reportsActiveTurnIds);
          const supportsTurnAck =
            protocolFeatures !== undefined
              ? protocolFeatures.has('turn_ack')
              : prev?.connectionId === ws.data.connectionId && Boolean(prev.supportsTurnAck);
          this.agentConnections.set(reg.agentId, {
            ws, connectionId: ws.data.connectionId, externalId: reg.externalId,
            capabilities: reg.capabilities ?? ['progress_steps', 'interactive_ask'],
            cliId: reg.cliId, workingDir: reg.workingDir, defaultName: reg.defaultName,
            runtime: reported?.runtime, runtimeSchema: reported?.runtimeSchema,
            staticServe: reported?.staticServe, online: true, lastHeartbeatAt: now,
            activeTurnIds: nextActiveTurns, reportsActiveTurnIds, supportsTurnAck,
          });
          this.staticServeTracker.setAgentHello(reg.agentId, reported?.staticServe);
        }
      }

      ws.send(JSON.stringify({ type: 'bot.welcome', payload: { connectionId: ws.data.connectionId, agentIds: boundIds } }));
      for (const id of boundIds) {
        if (ws.readyState === WebSocket.OPEN) this.disconnectGrace.resolveReconnected(id);
        else this.disconnectGrace.cancel(id);
        const state = this.agentConnections.get(id);
        if (state && state.connectionId === ws.data.connectionId) {
          this.turnDeliveryTracker.onAgentConnected(id, state, state.activeTurnIds);
        }
      }
      if (boundIds.length > 0) {
        await this.events.emitAsync(EventNames.PresenceChanged, new PresenceChangedEvent());
        const hasTurns = Object.keys(activeTurnIdsByAgent).length > 0;
        void this.events.emitAsync(
          EventNames.BotGatewayAgentsConnected,
          new BotGatewayAgentsConnectedEvent(boundIds, hasTurns ? activeTurnIdsByAgent : undefined),
        );
      }
      return;
    }

    if (type === 'bot.presence') {
      const agentId =
        typeof payload.agentId === 'string' ? payload.agentId.trim() : ws.data.botUserId || '';
      if (!agentId || !ws.data.boundAgentIds.has(agentId)) return;
      const state = this.agentConnections.get(agentId);
      if (state && state.connectionId === ws.data.connectionId) {
        state.online = payload.status !== 'offline';
        if (!state.online) this.disconnectGrace.cancel(agentId);
        if (Array.isArray(payload.capabilities)) {
          state.capabilities = payload.capabilities.filter((c): c is string => typeof c === 'string');
        }
        state.lastHeartbeatAt = Date.now();
        await this.events.emitAsync(EventNames.PresenceChanged, new PresenceChangedEvent());
      }
      return;
    }

    if (type === 'bot.turn.ack') {
      const acked = this.turnDeliveryTracker.handleAck(ws.data.connectionId, ws.data.boundAgentIds, payload);
      const state = acked ? this.agentConnections.get(acked.botId) : undefined;
      if (acked && state?.reportsActiveTurnIds) state.activeTurnIds?.add(acked.turnId);
      return;
    }

    if (type === 'bot.turn.progress' && this.hooks) {
      const messageId = typeof payload.messageId === 'string' ? payload.messageId.trim() : '';
      const botId = typeof payload.botId === 'string' ? payload.botId.trim() : ws.data.botUserId || '';
      if (messageId && botId && ws.data.boundAgentIds.has(botId) && payload.progress) {
        const state = this.agentConnections.get(botId);
        if (state?.reportsActiveTurnIds) state.activeTurnIds?.add(messageId);
        this.turnDeliveryTracker.confirmTurn(botId, messageId, ws.data.connectionId);
        await this.hooks.onTurnProgress(botId, messageId, payload.progress);
      }
      return;
    }

    if (type === 'bot.turn.complete' && this.hooks) {
      const parsed = BotGatewayProtocol.parseTurnCompletePayload(payload, ws.data.botUserId || '');
      if (parsed.attachments === null) {
        ws.send(JSON.stringify({ type: 'bot.error', payload: { error: 'Invalid attachments' } }));
        return;
      }
      if (parsed.messageId && parsed.botId && ws.data.boundAgentIds.has(parsed.botId)) {
        this.agentConnections.get(parsed.botId)?.activeTurnIds?.delete(parsed.messageId);
        this.turnDeliveryTracker.confirmTurn(parsed.botId, parsed.messageId, ws.data.connectionId);
        await this.hooks.onTurnComplete({
          botId: parsed.botId, messageId: parsed.messageId, content: parsed.content,
          status: parsed.status, adapterMeta: parsed.adapterMeta,
          ...(parsed.attachments !== undefined ? { attachments: parsed.attachments } : {}),
        });
      }
      return;
    }

    if (type === 'bot.ask.create') {
      const agentId = typeof payload.agentId === 'string' ? payload.agentId.trim() : ws.data.botUserId || '';
      if (!agentId || !ws.data.boundAgentIds.has(agentId)) return;
      if (typeof payload.askId === 'string' && this.hasPermissionAsk(payload.askId)) return;
      const expiresAt = typeof payload.expiresAt === 'number' && Number.isFinite(payload.expiresAt) ? payload.expiresAt : undefined;
      await this.createNativeAsk({
        askId: typeof payload.askId === 'string' ? payload.askId : undefined,
        larkAppId: agentId,
        sessionId: typeof payload.sessionId === 'string' ? payload.sessionId : undefined,
        botName: typeof payload.botName === 'string' ? payload.botName : undefined,
        title: typeof payload.title === 'string' ? payload.title : undefined,
        prompt: typeof payload.prompt === 'string' ? payload.prompt : undefined,
        questions: Array.isArray(payload.questions) ? (payload.questions as BotmuxPendingAsk['questions']) : undefined,
      }, expiresAt);
      return;
    }

    if (type === 'bot.runtime.ack') {
      this.runtimeTracker.handleAck(ws.data.connectionId, payload, (agentId, nextRuntime) => {
        const state = this.agentConnections.get(agentId);
        if (state && state.connectionId === ws.data.connectionId) state.runtime = nextRuntime;
      });
      return;
    }

    if (type === 'bot.thread.export.chunk') { this.threadExportTracker.handleChunk(ws.data.connectionId, payload); return; }
    if (type === 'bot.thread.export.ack') { this.threadExportTracker.handleAck(ws.data.connectionId, payload); return; }
    if (typeof type === 'string' && type.startsWith('bot.static.')) { this.staticServeTracker.handleIncomingFrame(ws.data.connectionId, type, payload); return; }
    if (typeof type === 'string' && type.startsWith('bot.delegate.')) {
      this.delegationTracker.handleIncomingFrame(ws.data.connectionId, type, payload, (id) => this.agentConnections.get(id));
    }
  }

  async handleClose(ws: GatewaySocket<BotGatewayWsData>): Promise<void> {
    this.connections.delete(ws.data.connectionId);
    this.socketQueues.delete(ws.data.connectionId);
    this.runtimeTracker.rejectConnection(ws.data.connectionId);
    this.threadExportTracker.rejectConnection(ws.data.connectionId);
    this.staticServeTracker.rejectConnection(ws.data.connectionId);
    this.delegationTracker.rejectConnection(ws.data.connectionId, (id) => this.agentConnections.get(id));
    this.turnDeliveryTracker.onConnectionClosed(ws.data.connectionId);
    const immediateDisconnectedIds: string[] = [];
    let asksRemoved = false;
    for (const agentId of ws.data.boundAgentIds) {
      const state = this.agentConnections.get(agentId);
      if (state && state.connectionId === ws.data.connectionId) {
        for (const [id, ask] of this.nativeAsks) {
          if (ask.permissionOwnerId && ask.larkAppId === agentId) { this.nativeAsks.delete(id); asksRemoved = true; }
        }
        this.agentConnections.delete(agentId);
        if (!this.disconnectGrace.schedule(agentId, state, (expiredId) => this.finalizeAgentDisconnect(expiredId))) {
          immediateDisconnectedIds.push(agentId);
        }
      }
    }
    if (asksRemoved) await this.events.emitAsync(EventNames.AsksChanged, new AsksChangedEvent());
    if (immediateDisconnectedIds.length > 0) {
      await this.events.emitAsync(EventNames.AgentsDisconnected, new AgentsDisconnectedEvent(immediateDisconnectedIds));
      await this.events.emitAsync(EventNames.PresenceChanged, new PresenceChangedEvent());
    }
  }

  private async finalizeAgentDisconnect(agentId: string): Promise<void> {
    if (this.isAgentOnline(agentId)) return;
    await this.events.emitAsync(EventNames.AgentsDisconnected, new AgentsDisconnectedEvent([agentId]));
    await this.events.emitAsync(EventNames.PresenceChanged, new PresenceChangedEvent());
  }

  private terminateStaleSocket(agentId: string, connectionId: string): void {
    const current = this.agentConnections.get(agentId);
    if (!current || current.connectionId !== connectionId) return;
    try {
      if (current.ws.terminate) current.ws.terminate();
      else current.ws.close(1011, 'Turn ACK timeout');
    } catch { /* ignore */ }
    void this.handleClose(current.ws);
  }

  async dispatchTurn(req: TurnDispatchRequest): Promise<TurnDispatchResult> {
    const state = this.agentConnections.get(req.agent.id);
    if (!state || !state.online || state.ws.readyState !== WebSocket.OPEN) {
      return { ok: false, adapterType: 'gateway', error: `Agent ${req.agent.name} is offline (not connected to /ws/bot)` };
    }
    const event = this.webhookAdapter.buildStandardTurnEvent(req);
    return this.turnDeliveryTracker.dispatch({
      agentId: req.agent.id, eventId: event.eventId, turnId: event.turnId,
      eventJson: JSON.stringify(event), state,
      onStaleSocket: (botId, staleConnId) => this.terminateStaleSocket(botId, staleConnId),
    });
  }

  sendTurnCancel(agentId: string, payload: { messageId: string; reason?: string; requestedBy?: string }): boolean {
    const cancelledPending = this.turnDeliveryTracker.cancelTurn(payload.messageId);
    const state = this.agentConnections.get(agentId);
    if (!state || !state.online || state.ws.readyState !== WebSocket.OPEN) return cancelledPending;
    try {
      state.ws.send(JSON.stringify({ type: 'bot.turn.cancel', payload: { botId: agentId, ...payload } }));
      return true;
    } catch { return cancelledPending; }
  }

  requestRuntimeUpdate(params: { agentId: string; externalId?: string | null; runtime: AgentRuntimePatch; timeoutMs?: number }): Promise<AgentRuntimeConfig> {
    return this.runtimeTracker.dispatchUpdate(this.agentConnections.get(params.agentId), params);
  }

  requestThreadExport(params: ThreadExportRequestParams): Promise<ThreadExportResult> {
    return this.threadExportTracker.dispatchExport(this.agentConnections.get(params.agentId), params);
  }
}
