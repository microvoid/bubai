import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  BOTMUX_RESULT_POLL_MS,
  UNTRACKED_TURN_EXPIRATION_POLL_MS,
} from '../../../common/constants/patterns.js';
import { AsksChangedEvent, SessionsChangedEvent } from '../../../common/events/domain-events.js';
import { EventNames } from '../../../common/events/event-names.js';
import { AgentDispatcherService } from '../adapters/agent-dispatcher.service.js';
import { BotmuxAgentAdapter } from '../adapters/botmux-agent.adapter.js';
import { AgentsService } from '../services/agents.service.js';
import { BotmuxReconciliationService } from '../services/botmux-reconciliation.service.js';

@Injectable()
export class BotmuxTurnPollScheduler implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(BotmuxTurnPollScheduler.name);
  private pollRunning = false;
  private pollQueued = false;
  private expirationRunning = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private expirationTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;

  constructor(
    private readonly events: EventEmitter2,
    private readonly dispatcher: AgentDispatcherService,
    private readonly botmuxAdapter: BotmuxAgentAdapter,
    private readonly agentsService: AgentsService,
    private readonly reconciliation: BotmuxReconciliationService,
  ) {}

  async onModuleInit(): Promise<void> {
    try {
      await this.agentsService.syncBotmuxAndSeedDefaults();
    } catch (err) {
      this.logger.error(`Initial Botmux sync failed: ${String(err)}`);
    }

    this.botmuxAdapter.subscribeEvents((eventName) => {
      if (eventName === 'sessions' || eventName === 'session' || eventName === 'message') {
        void this.dispatcher.getSessions().then((sessions) => {
          this.events.emit(EventNames.SessionsChanged, new SessionsChangedEvent(sessions));
        });
        void this.dispatcher.getPendingAsks().then((asks) => {
          this.events.emit(EventNames.AsksChanged, new AsksChangedEvent(asks));
        });
        void this.runBotmuxTurnPoll();
      }
    });

    this.scheduleNextPoll();
    this.scheduleNextExpiration();
  }

  onModuleDestroy(): void {
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.expirationTimer) {
      clearTimeout(this.expirationTimer);
      this.expirationTimer = null;
    }
  }

  async runBotmuxTurnPoll(): Promise<void> {
    if (this.pollRunning) {
      this.pollQueued = true;
      return;
    }
    this.pollRunning = true;
    try {
      do {
        this.pollQueued = false;
        await this.reconciliation.pollBotmuxTurns();
      } while (this.pollQueued && !this.stopped);
    } catch (err) {
      this.logger.error(`Botmux reply poll failed: ${String(err)}`);
    } finally {
      this.pollRunning = false;
    }
  }

  private async runUntrackedTurnExpiration(): Promise<void> {
    if (this.expirationRunning) return;
    this.expirationRunning = true;
    try {
      await this.reconciliation.expireUntrackedBotTurns();
    } catch (error) {
      this.logger.error(`Bot turn expiration failed: ${String(error)}`);
    } finally {
      this.expirationRunning = false;
    }
  }

  private scheduleNextPoll(): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      void this.runBotmuxTurnPoll().finally(() => this.scheduleNextPoll());
    }, BOTMUX_RESULT_POLL_MS);
    this.timer.unref();
  }

  private scheduleNextExpiration(): void {
    if (this.stopped) return;
    this.expirationTimer = setTimeout(() => {
      void this.runUntrackedTurnExpiration().finally(() => this.scheduleNextExpiration());
    }, UNTRACKED_TURN_EXPIRATION_POLL_MS);
    this.expirationTimer.unref();
  }
}
