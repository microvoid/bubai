import { Injectable, OnModuleDestroy, Optional } from '@nestjs/common';
import { AppConfigService } from '../../../config/app-config.service.js';
import type { AgentRuntimePresence } from './agent-adapter.interface.js';
import type { ConnectedAgentState } from './bot-gateway-protocol.interface.js';

interface DisconnectGraceEntry {
  timer: ReturnType<typeof setTimeout>;
  presence: AgentRuntimePresence;
  activeTurnIds: Set<string>;
  expiresAt: number;
  waiters: Array<(reconnected: boolean) => void>;
}

@Injectable()
export class BotGatewayDisconnectGraceTracker implements OnModuleDestroy {
  static readonly DEFAULT_GRACE_MS = 5_000;
  static readonly MAX_GRACE_MS = 60_000;

  private readonly entries = new Map<string, DisconnectGraceEntry>();
  private readonly graceMs: number;

  constructor(@Optional() config?: AppConfigService) {
    const raw = config?.botDisconnectGraceMs ?? BotGatewayDisconnectGraceTracker.DEFAULT_GRACE_MS;
    this.graceMs =
      Number.isFinite(raw) && raw >= 0
        ? Math.min(Math.floor(raw), BotGatewayDisconnectGraceTracker.MAX_GRACE_MS)
        : BotGatewayDisconnectGraceTracker.DEFAULT_GRACE_MS;
  }

  onModuleDestroy(): void {
    this.clearAll();
  }

  schedule(
    agentId: string,
    state: ConnectedAgentState,
    onExpire: (expiredAgentId: string) => void | Promise<void>,
  ): boolean {
    if (this.graceMs <= 0 || !state.online) {
      this.cancel(agentId);
      return false;
    }
    this.cancel(agentId);
    const presence: AgentRuntimePresence = {
      online: true,
      reconnecting: true,
      adapterType: 'gateway',
      capabilities: [...state.capabilities],
      cliId: state.cliId,
      workingDir: state.workingDir,
      defaultName: state.defaultName,
      runtime: state.runtime,
      runtimeSchema: state.runtimeSchema,
      staticServe: state.staticServe,
    };
    const entry: DisconnectGraceEntry = {
      presence,
      activeTurnIds: new Set(state.activeTurnIds ?? []),
      expiresAt: Date.now() + this.graceMs,
      waiters: [],
      timer: setTimeout(() => {
        if (this.entries.get(agentId) !== entry) return;
        this.entries.delete(agentId);
        this.settleEntry(entry, false);
        void Promise.resolve(onExpire(agentId)).catch(() => {});
      }, this.graceMs),
    };
    entry.timer.unref?.();
    this.entries.set(agentId, entry);
    return true;
  }

  private settleEntry(entry: DisconnectGraceEntry, reconnected: boolean): void {
    const waiters = entry.waiters.splice(0);
    for (const resolve of waiters) {
      resolve(reconnected);
    }
  }

  resolveReconnected(agentId: string): boolean {
    const existing = this.entries.get(agentId);
    if (!existing) return false;
    clearTimeout(existing.timer);
    this.entries.delete(agentId);
    this.settleEntry(existing, true);
    return true;
  }

  cancel(agentId: string): boolean {
    const existing = this.entries.get(agentId);
    if (!existing) return false;
    clearTimeout(existing.timer);
    this.entries.delete(agentId);
    this.settleEntry(existing, false);
    return true;
  }

  waitForReconnect(agentId: string): Promise<boolean> {
    const entry = this.entries.get(agentId);
    if (!entry) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      entry.waiters.push(resolve);
    });
  }

  getPresence(agentId: string): AgentRuntimePresence | null {
    return this.entries.get(agentId)?.presence ?? null;
  }

  hasActiveTurn(agentId: string, turnId: string): boolean {
    return Boolean(this.entries.get(agentId)?.activeTurnIds.has(turnId));
  }

  clearActiveTurn(agentId: string, turnId: string): void {
    this.entries.get(agentId)?.activeTurnIds.delete(turnId);
  }

  clearAll(): void {
    const entries = [...this.entries.values()];
    this.entries.clear();
    for (const entry of entries) {
      clearTimeout(entry.timer);
      this.settleEntry(entry, false);
    }
  }
}
