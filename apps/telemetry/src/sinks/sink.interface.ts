import type { GcpTelemetryLogRecord } from '@bubai/telemetry';
import type { TelemetrySinkMode } from '../config/env.schema.js';

export const TELEMETRY_SINK = Symbol('TELEMETRY_SINK');

export interface TelemetrySinkHealth {
  name: TelemetrySinkMode;
  healthy: boolean;
  pendingCount?: number;
  lastError?: string | null;
  detail?: string;
}

export interface TelemetrySink {
  readonly name: TelemetrySinkMode;
  write(entry: GcpTelemetryLogRecord): Promise<void> | void;
  flush(): Promise<void>;
  getHealth(): TelemetrySinkHealth;
}
