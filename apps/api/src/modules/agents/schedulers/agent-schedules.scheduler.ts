import { Injectable, Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { AgentSchedulesService } from '../services/agent-schedules.service.js';

@Injectable()
export class AgentSchedulesScheduler {
  private readonly logger = new Logger(AgentSchedulesScheduler.name);
  private polling = false;

  constructor(private readonly schedules: AgentSchedulesService) {}

  @Interval(1000)
  async tick(): Promise<void> {
    if (this.polling) return;
    this.polling = true;
    try {
      await this.schedules.pollDueSchedules();
    } catch (err) {
      this.logger.warn(`Agent schedule tick failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.polling = false;
    }
  }
}
