import { Injectable } from '@nestjs/common';
import type { GcpTelemetryLogRecord } from '@bubai/telemetry';
import type { TelemetrySink, TelemetrySinkHealth } from './sink.interface.js';

@Injectable()
export class ConsoleSink implements TelemetrySink {
  readonly name = 'console' as const;
  private count = 0;

  write(entry: GcpTelemetryLogRecord): void {
    this.count += 1;
    // Console sink is strictly for offline local dev debugging
    console.log(`[Telemetry:console] ${JSON.stringify(entry)}`);
  }

  async flush(): Promise<void> {
    // No buffered state
  }

  getHealth(): TelemetrySinkHealth {
    return {
      name: this.name,
      healthy: true,
      detail: `offline-console-dev (written=${this.count})`,
    };
  }
}
