import { Injectable, type OnModuleDestroy } from '@nestjs/common';
import {
  GCP_SPAN_ID_FIELD,
  GCP_TRACE_FIELD,
  GCP_TRACE_SAMPLED_FIELD,
  type GcpReportedErrorEvent,
  type GcpServerLogRecord,
} from '@bubai/telemetry/gcp-schema';
import { AppConfigService } from '../config/app-config.service.js';

export const TELEMETRY_FLUSH_INTERVAL_MS = 2_000;
export const TELEMETRY_MAX_QUEUE_SIZE = 1_000;
export const TELEMETRY_MAX_BATCH_SIZE = 50;
export const TELEMETRY_MAX_BATCH_BYTES = 200 * 1024;
export const TELEMETRY_REQUEST_TIMEOUT_MS = 5_000;
export const TELEMETRY_BASE_BACKOFF_MS = 2_000;
export const TELEMETRY_MAX_BACKOFF_MS = 60_000;
export const TELEMETRY_AUTH_COOLDOWN_MS = 30_000;
export const TELEMETRY_MAX_RETRIES = 3;

const ENVELOPE_OVERHEAD_BYTES = Buffer.byteLength('{"records":[]}', 'utf8');
const MAX_SINGLE_RECORD_BYTES = TELEMETRY_MAX_BATCH_BYTES - ENVELOPE_OVERHEAD_BYTES;
const MAX_FALLBACK_MESSAGE_CHARS = 4_096;

const ALWAYS_FORWARD_SEVERITIES: ReadonlySet<string> = new Set([
  'WARNING',
  'ERROR',
  'CRITICAL',
  'ALERT',
  'EMERGENCY',
]);

export type TelemetryServerLogEntry = GcpServerLogRecord | GcpReportedErrorEvent;

export interface TelemetryForwarderTransportOverrides {
  fetchFn?: typeof fetch;
  nowFn?: () => number;
}

interface QueuedRecord {
  serialized: string;
  bytes: number;
  retries: number;
}

type SendBatchOutcome =
  | { kind: 'ok' }
  | { kind: 'drop'; error: string; cooldownMs?: number }
  | { kind: 'retry'; error: string; retryAfterMs?: number };

function sliceOptionalString(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
}

function truncateFallbackMessage(value: unknown): string {
  if (typeof value !== 'string' || !value) {
    return '[TRUNCATED oversized log record]';
  }
  if (value.length <= MAX_FALLBACK_MESSAGE_CHARS) {
    return value;
  }
  const suffix = '...[TRUNCATED]';
  return `${value.slice(0, MAX_FALLBACK_MESSAGE_CHARS - suffix.length)}${suffix}`;
}

@Injectable()
export class TelemetryServerLogForwarderService implements OnModuleDestroy {
  private readonly queue: QueuedRecord[] = [];
  private flushTimer: NodeJS.Timeout | null = null;
  private flushingPromise: Promise<void> | null = null;
  private fetchFn: typeof fetch = globalThis.fetch.bind(globalThis);
  private nowFn: () => number = () => Date.now();
  private lastError: string | null = null;
  private consecutiveFailures = 0;
  private backoffUntilMs = 0;
  private droppedCount = 0;

  constructor(private readonly config: AppConfigService) {
    if (this.isEnabled()) {
      this.flushTimer = setInterval(() => {
        if (this.queue.length > 0 && this.nowFn() >= this.backoffUntilMs) {
          void this.flush();
        }
      }, TELEMETRY_FLUSH_INTERVAL_MS);
      this.flushTimer.unref();
    }
  }

  isEnabled(): boolean {
    return this.config.telemetryServerLogs.enabled;
  }

  shouldForward(record: TelemetryServerLogEntry): boolean {
    const severity =
      typeof record.severity === 'string' ? record.severity.trim().toUpperCase() : '';
    if (ALWAYS_FORWARD_SEVERITIES.has(severity)) {
      return true;
    }

    const allowedEvents = this.config.telemetryServerLogs.allowedInfoEvents;
    if (allowedEvents.includes('*')) {
      return true;
    }

    const rawEvent = (record as Record<string, unknown>).event;
    if (typeof rawEvent === 'string') {
      const eventName = rawEvent.trim();
      if (eventName && allowedEvents.includes(eventName)) {
        return true;
      }
    }

    return false;
  }

  getLastError(): string | null {
    return this.lastError;
  }

  getQueueLength(): number {
    return this.queue.length;
  }

  getDroppedCount(): number {
    return this.droppedCount;
  }

  getBackoffUntilMs(): number {
    return this.backoffUntilMs;
  }

  configureTransportForTest(overrides: TelemetryForwarderTransportOverrides): void {
    if (overrides.fetchFn) this.fetchFn = overrides.fetchFn;
    if (overrides.nowFn) this.nowFn = overrides.nowFn;
  }

  enqueue(record: TelemetryServerLogEntry): void {
    if (!this.isEnabled()) return;
    if (!this.shouldForward(record)) return;

    const queued = this.serializeRecordBounded(record);
    if (!queued) {
      this.droppedCount += 1;
      return;
    }

    if (this.queue.length >= TELEMETRY_MAX_QUEUE_SIZE) {
      this.queue.shift();
      this.droppedCount += 1;
    }
    this.queue.push(queued);

    if (
      this.queue.length >= TELEMETRY_MAX_BATCH_SIZE &&
      !this.flushingPromise &&
      this.nowFn() >= this.backoffUntilMs
    ) {
      void this.flush();
    }
  }

  async flush(): Promise<void> {
    if (!this.isEnabled() || this.queue.length === 0) return;

    if (this.flushingPromise) {
      await this.flushingPromise;
      if (this.queue.length === 0) return;
    }

    if (this.nowFn() < this.backoffUntilMs) return;

    const run = async () => {
      while (this.queue.length > 0) {
        if (this.nowFn() < this.backoffUntilMs) {
          break;
        }
        const batch = this.takeNextBatch();
        if (batch.length === 0) {
          break;
        }

        const outcome = await this.sendBatch(batch);
        if (outcome.kind === 'ok') {
          this.lastError = null;
          this.consecutiveFailures = 0;
          this.backoffUntilMs = 0;
          continue;
        }

        if (outcome.kind === 'drop') {
          this.lastError = outcome.error;
          this.droppedCount += batch.length;
          if (outcome.cooldownMs && outcome.cooldownMs > 0) {
            this.backoffUntilMs = Math.max(
              this.backoffUntilMs,
              this.nowFn() + outcome.cooldownMs,
            );
            break;
          }
          continue;
        }

        this.lastError = outcome.error;
        this.consecutiveFailures += 1;
        const expBackoffMs = Math.min(
          TELEMETRY_MAX_BACKOFF_MS,
          TELEMETRY_BASE_BACKOFF_MS * 2 ** (this.consecutiveFailures - 1),
        );
        const backoffMs =
          outcome.retryAfterMs !== undefined
            ? Math.min(TELEMETRY_MAX_BACKOFF_MS, Math.max(expBackoffMs, outcome.retryAfterMs))
            : expBackoffMs;
        this.backoffUntilMs = this.nowFn() + backoffMs;

        this.requeueRetryableBatch(batch);
        break;
      }
    };

    this.flushingPromise = run().finally(() => {
      this.flushingPromise = null;
    });
    await this.flushingPromise;
  }

  async onModuleDestroy(): Promise<void> {
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
    await this.flush();
  }

  private takeNextBatch(): QueuedRecord[] {
    const batch: QueuedRecord[] = [];
    let totalBytes = ENVELOPE_OVERHEAD_BYTES;

    while (this.queue.length > 0 && batch.length < TELEMETRY_MAX_BATCH_SIZE) {
      const next = this.queue[0]!;
      const commaBytes = batch.length > 0 ? 1 : 0;
      if (batch.length > 0 && totalBytes + commaBytes + next.bytes > TELEMETRY_MAX_BATCH_BYTES) {
        break;
      }
      this.queue.shift();
      batch.push(next);
      totalBytes += commaBytes + next.bytes;
    }

    return batch;
  }

  private requeueRetryableBatch(batch: QueuedRecord[]): void {
    const retryable: QueuedRecord[] = [];
    for (const item of batch) {
      if (item.retries < TELEMETRY_MAX_RETRIES) {
        item.retries += 1;
        retryable.push(item);
      } else {
        this.droppedCount += 1;
      }
    }

    if (retryable.length === 0) return;

    const remainingCapacity = Math.max(0, TELEMETRY_MAX_QUEUE_SIZE - this.queue.length);
    if (remainingCapacity === 0) {
      this.droppedCount += retryable.length;
      return;
    }

    const kept =
      retryable.length > remainingCapacity
        ? retryable.slice(retryable.length - remainingCapacity)
        : retryable;
    this.droppedCount += retryable.length - kept.length;
    this.queue.unshift(...kept);
  }

  private serializeRecordBounded(record: TelemetryServerLogEntry): QueuedRecord | null {
    let serialized: string | undefined;
    try {
      serialized = JSON.stringify(record);
    } catch {
      return this.buildFallbackQueuedRecord(record, 'unserializable');
    }

    if (serialized === undefined) {
      return this.buildFallbackQueuedRecord(record, 'unserializable');
    }

    const bytes = Buffer.byteLength(serialized, 'utf8');
    if (bytes <= MAX_SINGLE_RECORD_BYTES) {
      return { serialized, bytes, retries: 0 };
    }

    return this.buildFallbackQueuedRecord(record, 'oversized', bytes);
  }

  private buildFallbackQueuedRecord(
    record: TelemetryServerLogEntry,
    reason: 'oversized' | 'unserializable',
    originalBytes?: number,
  ): QueuedRecord | null {
    const raw = record as Record<string, unknown>;
    const service = sliceOptionalString(record.serviceContext?.service, 128);
    const version = sliceOptionalString(record.serviceContext?.version, 128);
    const event = sliceOptionalString(raw.event, 128);
    const atType = sliceOptionalString(raw['@type'], 256);
    const httpRoute = sliceOptionalString(raw.http_route, 512);
    const statusCode =
      typeof raw.status_code === 'number' && Number.isFinite(raw.status_code)
        ? Math.trunc(raw.status_code)
        : undefined;
    const durationMs =
      typeof raw.duration_ms === 'number' && Number.isFinite(raw.duration_ms)
        ? raw.duration_ms
        : undefined;

    const ctxObj =
      raw.context && typeof raw.context === 'object'
        ? (raw.context as Record<string, unknown>)
        : undefined;
    const ctxHttp =
      ctxObj?.httpRequest && typeof ctxObj.httpRequest === 'object'
        ? (ctxObj.httpRequest as Record<string, unknown>)
        : undefined;
    const ctxHttpMethod = sliceOptionalString(ctxHttp?.method, 32);
    const ctxHttpUrl = sliceOptionalString(ctxHttp?.url, 1_024);
    const ctxHttpStatus =
      typeof ctxHttp?.responseStatusCode === 'number' && Number.isFinite(ctxHttp.responseStatusCode)
        ? Math.trunc(ctxHttp.responseStatusCode)
        : undefined;

    const summary: Record<string, unknown> = {
      severity: sliceOptionalString(record.severity, 32) ?? 'INFO',
      stream: 'server',
      timestamp:
        sliceOptionalString(record.timestamp, 64) ?? new Date(this.nowFn()).toISOString(),
      message: truncateFallbackMessage(raw.message),
      _truncated: true,
      _truncate_reason: reason,
      ...(originalBytes !== undefined ? { _original_bytes: originalBytes } : {}),
      ...(atType ? { '@type': atType } : {}),
      ...(service ? { serviceContext: { service, ...(version ? { version } : {}) } } : {}),
      ...(event ? { event } : {}),
      ...(durationMs !== undefined ? { duration_ms: durationMs } : {}),
      ...(httpRoute ? { http_route: httpRoute } : {}),
      ...(statusCode !== undefined ? { status_code: statusCode } : {}),
      ...(sliceOptionalString(record.req_id, 256) ? { req_id: sliceOptionalString(record.req_id, 256) } : {}),
      ...(sliceOptionalString(record.user_id, 256) ? { user_id: sliceOptionalString(record.user_id, 256) } : {}),
      ...(sliceOptionalString(record.org_id, 256) ? { org_id: sliceOptionalString(record.org_id, 256) } : {}),
      ...(sliceOptionalString(record['bubai.turn_id'], 256)
        ? { 'bubai.turn_id': sliceOptionalString(record['bubai.turn_id'], 256) }
        : {}),
      ...(sliceOptionalString(record.trace_id, 128)
        ? { trace_id: sliceOptionalString(record.trace_id, 128) }
        : {}),
      ...(sliceOptionalString(record[GCP_TRACE_FIELD], 256)
        ? { [GCP_TRACE_FIELD]: sliceOptionalString(record[GCP_TRACE_FIELD], 256) }
        : {}),
      ...(sliceOptionalString(record[GCP_SPAN_ID_FIELD], 64)
        ? { [GCP_SPAN_ID_FIELD]: sliceOptionalString(record[GCP_SPAN_ID_FIELD], 64) }
        : {}),
      ...(typeof record[GCP_TRACE_SAMPLED_FIELD] === 'boolean'
        ? { [GCP_TRACE_SAMPLED_FIELD]: record[GCP_TRACE_SAMPLED_FIELD] }
        : {}),
      ...(ctxHttpMethod || ctxHttpUrl || ctxHttpStatus !== undefined
        ? {
            context: {
              httpRequest: {
                ...(ctxHttpMethod ? { method: ctxHttpMethod } : {}),
                ...(ctxHttpUrl ? { url: ctxHttpUrl } : {}),
                ...(ctxHttpStatus !== undefined ? { responseStatusCode: ctxHttpStatus } : {}),
              },
            },
          }
        : {}),
    };

    try {
      const serialized = JSON.stringify(summary);
      const bytes = Buffer.byteLength(serialized, 'utf8');
      if (bytes <= MAX_SINGLE_RECORD_BYTES) {
        return { serialized, bytes, retries: 0 };
      }
    } catch {
      // Fall through to drop
    }
    return null;
  }

  private async sendBatch(batch: QueuedRecord[]): Promise<SendBatchOutcome> {
    const cfg = this.config.telemetryServerLogs;
    const endpoint = cfg.endpoint?.trim().replace(/\/+$/, '');
    const token = cfg.token?.trim();
    if (!endpoint || !token) {
      return {
        kind: 'drop',
        error: 'Telemetry server logs endpoint or token is not configured',
      };
    }

    const url = `${endpoint}/v1/server-logs`;
    const body = `{"records":[${batch.map((item) => item.serialized).join(',')}]}`;

    let response: Response;
    try {
      response = await this.fetchFn(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body,
        signal: AbortSignal.timeout(TELEMETRY_REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        kind: 'retry',
        error: `Telemetry server logs network error: ${message}`,
      };
    }

    if (response.ok) {
      return { kind: 'ok' };
    }

    const errText = await response.text().catch(() => '');
    const detail = errText.trim().slice(0, 300);
    const error = `Telemetry server logs HTTP ${response.status}${detail ? `: ${detail}` : ''}`;

    if (response.status === 429) {
      const retryAfterHeader = response.headers?.get?.('retry-after');
      const retryAfterSec = retryAfterHeader ? Number(retryAfterHeader) : Number.NaN;
      const retryAfterMs =
        Number.isFinite(retryAfterSec) && retryAfterSec > 0
          ? Math.round(retryAfterSec * 1_000)
          : undefined;
      return { kind: 'retry', error, retryAfterMs };
    }

    if (response.status >= 400 && response.status < 500) {
      const cooldownMs =
        response.status === 401 || response.status === 403
          ? TELEMETRY_AUTH_COOLDOWN_MS
          : undefined;
      return { kind: 'drop', error, cooldownMs };
    }

    return { kind: 'retry', error };
  }
}
