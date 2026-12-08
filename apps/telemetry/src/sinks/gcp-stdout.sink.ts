import { Injectable } from '@nestjs/common';
import type { GcpTelemetryLogRecord } from '@bubai/telemetry';
import type { TelemetrySink, TelemetrySinkHealth } from './sink.interface.js';

@Injectable()
export class GcpStdoutSink implements TelemetrySink {
  readonly name = 'gcp-stdout' as const;
  private lastError: string | null = null;

  write(entry: GcpTelemetryLogRecord): void {
    const payload = {
      timestamp: entry.timestamp ?? new Date().toISOString(),
      ...entry,
    };
    try {
      process.stdout.write(`${JSON.stringify(payload)}\n`);
      this.lastError = null;
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
    }
  }

  async flush(): Promise<void> {
    // Synchronous stdout writes have no internal buffer to drain.
  }

  getHealth(): TelemetrySinkHealth {
    return {
      name: this.name,
      healthy: this.lastError === null,
      lastError: this.lastError,
      detail: 'structured-json-stdout',
    };
  }
}
