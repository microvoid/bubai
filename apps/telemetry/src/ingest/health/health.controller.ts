import { Controller, Get, Inject } from '@nestjs/common';
import { BudgetGuardService } from '../../pipeline/budget-guard.service.js';
import { TELEMETRY_SINK, type TelemetrySink } from '../../sinks/sink.interface.js';
import { R2ArtifactService } from '../../storage/r2-artifact.service.js';

@Controller()
export class HealthController {
  private readonly startedAtMs = Date.now();

  constructor(
    @Inject(TELEMETRY_SINK) private readonly sink: TelemetrySink,
    private readonly storage: R2ArtifactService,
    private readonly budgetGuard: BudgetGuardService,
  ) {}

  @Get('healthz')
  getHealth() {
    const sinkHealth = this.sink.getHealth();
    const storageInfo = this.storage.getStatus();
    const budget = this.budgetGuard.getMetrics();

    return {
      ok: true,
      service: 'bubai-telemetry',
      sink: sinkHealth.name,
      sinkHealthy: sinkHealth.healthy,
      ...(sinkHealth.lastError ? { sinkLastError: sinkHealth.lastError } : {}),
      storage: storageInfo.mode,
      storageConfigured: storageInfo.configured,
      dailyBytesUsed: budget.dailyBytesUsed,
      dailyByteBudget: budget.dailyByteBudget,
      circuitOpen: budget.circuitOpen,
      droppedEventsCount: budget.droppedEventsCount,
      uptimeSec: Math.floor((Date.now() - this.startedAtMs) / 1000),
    };
  }
}
