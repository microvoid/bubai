import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Injectable, type OnModuleDestroy } from '@nestjs/common';
import {
  GCP_SPAN_ID_FIELD,
  GCP_TRACE_FIELD,
  GCP_TRACE_SAMPLED_FIELD,
  type GcpTelemetryLogRecord,
} from '@bubai/telemetry';
import { GoogleAuth } from 'google-auth-library';
import { TelemetryConfigService } from '../config/telemetry-config.service.js';
import type { TelemetrySink, TelemetrySinkHealth } from './sink.interface.js';

const execFileAsync = promisify(execFile);

const CLOUD_LOGGING_WRITE_URL = 'https://logging.googleapis.com/v2/entries:write';
const CLOUD_LOGGING_SCOPE = 'https://www.googleapis.com/auth/logging.write';
const FLUSH_INTERVAL_MS = 2_000;
const MAX_BATCH_SIZE = 50;
const MAX_QUEUE_SIZE = 2_000;
const GCLOUD_TOKEN_TTL_MS = 45 * 60 * 1000;

export interface CloudLoggingApiEntry {
  severity: string;
  timestamp: string;
  trace?: string;
  spanId?: string;
  traceSampled?: boolean;
  labels: Record<string, string>;
  jsonPayload: Record<string, unknown>;
}

export interface GcpApiSinkOptions {
  fetchFn?: typeof fetch;
  tokenProvider?: () => Promise<string>;
  flushIntervalMs?: number;
  maxBatchSize?: number;
}

export function parseServiceAccountJson(raw: string): Record<string, unknown> {
  const trimmed = raw.trim();
  if (trimmed.startsWith('{')) {
    return JSON.parse(trimmed) as Record<string, unknown>;
  }
  const decoded = Buffer.from(trimmed, 'base64').toString('utf8').trim();
  return JSON.parse(decoded) as Record<string, unknown>;
}

function inferServiceLabel(record: GcpTelemetryLogRecord): string {
  if ('serviceContext' in record && record.serviceContext?.service) {
    return String(record.serviceContext.service);
  }
  if (record.stream === 'posthog_event') {
    const lib = record.properties?.$lib;
    if (typeof lib === 'string' && lib.trim()) {
      return lib.trim();
    }
  }
  if (record.stream === 'diagnostic_index' && record.app) {
    return `bubai-${record.app}`;
  }
  return 'bubai-telemetry';
}

export function toCloudLoggingApiEntry(record: GcpTelemetryLogRecord): CloudLoggingApiEntry {
  const timestamp = record.timestamp ?? new Date().toISOString();
  const trace = record[GCP_TRACE_FIELD];
  const spanId = record[GCP_SPAN_ID_FIELD];
  const traceSampled = record[GCP_TRACE_SAMPLED_FIELD];

  // Preserve full payload fields including @type, serviceContext, message, context, stream, properties
  const jsonPayload: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(record)) {
    if (
      v === undefined ||
      k === GCP_TRACE_FIELD ||
      k === GCP_SPAN_ID_FIELD ||
      k === GCP_TRACE_SAMPLED_FIELD
    ) {
      continue;
    }
    jsonPayload[k] = v;
  }

  return {
    severity: record.severity || 'INFO',
    timestamp,
    ...(trace ? { trace } : {}),
    ...(spanId ? { spanId } : {}),
    ...(typeof traceSampled === 'boolean' ? { traceSampled } : {}),
    labels: {
      stream: record.stream,
      service: inferServiceLabel(record),
    },
    jsonPayload,
  };
}

@Injectable()
export class GcpApiSink implements TelemetrySink, OnModuleDestroy {
  readonly name = 'gcp-api' as const;

  private readonly queue: GcpTelemetryLogRecord[] = [];
  private readonly fetchFn: typeof fetch;
  private readonly customTokenProvider?: () => Promise<string>;
  private readonly maxBatchSize: number;
  private flushTimer: NodeJS.Timeout | null = null;
  private flushingPromise: Promise<void> | null = null;

  private googleAuth: GoogleAuth | null = null;
  private cachedGcloudToken: { token: string; expiresAtMs: number } | null = null;
  private authSource = 'uninitialized';
  private lastError: string | null = null;
  private totalWritten = 0;

  constructor(
    private readonly config: TelemetryConfigService,
    options?: GcpApiSinkOptions,
  ) {
    this.fetchFn = options?.fetchFn ?? globalThis.fetch.bind(globalThis);
    this.customTokenProvider = options?.tokenProvider;
    this.maxBatchSize = options?.maxBatchSize ?? MAX_BATCH_SIZE;

    const intervalMs = options?.flushIntervalMs ?? FLUSH_INTERVAL_MS;
    if (intervalMs > 0) {
      this.flushTimer = setInterval(() => {
        if (this.queue.length > 0) {
          void this.flush();
        }
      }, intervalMs);
      this.flushTimer.unref();
    }
  }

  write(entry: GcpTelemetryLogRecord): void {
    if (this.queue.length >= MAX_QUEUE_SIZE) {
      // Keep client_error / diagnostic_index by evicting oldest posthog_event if full
      const dropIdx = this.queue.findIndex((item) => item.stream === 'posthog_event');
      if (dropIdx >= 0) {
        this.queue.splice(dropIdx, 1);
      } else {
        this.queue.shift();
      }
    }
    this.queue.push(entry);

    if (this.queue.length >= this.maxBatchSize) {
      void this.flush();
    }
  }

  async flush(): Promise<void> {
    if (this.flushingPromise) {
      await this.flushingPromise;
      if (this.queue.length === 0) return;
    }

    const run = async () => {
      while (this.queue.length > 0) {
        const batch = this.queue.splice(0, this.maxBatchSize);
        try {
          await this.sendBatch(batch);
          this.totalWritten += batch.length;
          this.lastError = null;
        } catch (err) {
          this.lastError = err instanceof Error ? err.message : String(err);
          // Re-queue failed batch up to queue cap, then break to avoid tight retry loop
          const remainingCapacity = Math.max(0, MAX_QUEUE_SIZE - this.queue.length);
          if (remainingCapacity > 0) {
            this.queue.unshift(...batch.slice(0, remainingCapacity));
          }
          break;
        }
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

  getHealth(): TelemetrySinkHealth {
    const projectId = this.config.gcpProjectId;
    const configured = Boolean(projectId);
    return {
      name: this.name,
      healthy: configured && this.lastError === null,
      pendingCount: this.queue.length,
      lastError: configured ? this.lastError : 'GCP_PROJECT_ID is not configured',
      detail: `project=${projectId ?? 'unset'}, log=${this.config.gcpLogName}, auth=${this.authSource}, written=${this.totalWritten}`,
    };
  }

  private async sendBatch(batch: GcpTelemetryLogRecord[]): Promise<void> {
    const projectId = this.config.gcpProjectId;
    if (!projectId) {
      throw new Error('GCP_PROJECT_ID is required when TELEMETRY_SINK=gcp-api');
    }

    const token = await this.getAccessToken();
    const logName = `projects/${projectId}/logs/${encodeURIComponent(this.config.gcpLogName)}`;
    const body = {
      logName,
      resource: {
        type: 'global',
        labels: {
          project_id: projectId,
        },
      },
      entries: batch.map((entry) => toCloudLoggingApiEntry(entry)),
      partialSuccess: true,
    };

    const response = await this.fetchFn(CLOUD_LOGGING_WRITE_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });

    if (!response.ok) {
      const errorText = await response.text().catch(() => '');
      // Invalidate cached gcloud token on 401 so next flush refreshes it
      if (response.status === 401) {
        this.cachedGcloudToken = null;
      }
      throw new Error(
        `Cloud Logging API entries:write failed (${response.status}): ${errorText.slice(0, 500)}`,
      );
    }
  }

  private async getAccessToken(): Promise<string> {
    if (this.customTokenProvider) {
      this.authSource = 'custom';
      return this.customTokenProvider();
    }

    // 1) Explicit GCP_SERVICE_ACCOUNT_JSON (plain JSON or base64)
    const saJson = this.config.gcpServiceAccountJson;
    if (saJson) {
      if (!this.googleAuth) {
        const credentials = parseServiceAccountJson(saJson);
        this.googleAuth = new GoogleAuth({
          credentials,
          scopes: [CLOUD_LOGGING_SCOPE],
        });
      }
      const token = await this.googleAuth.getAccessToken();
      if (!token) {
        throw new Error('Failed to obtain access token from GCP_SERVICE_ACCOUNT_JSON');
      }
      this.authSource = 'service-account-json';
      return token;
    }

    const authMode = this.config.gcpAuthMode;

    // 2) Explicit gcloud mode
    if (authMode === 'gcloud') {
      return this.getGcloudAccessToken();
    }

    // 3) GoogleAuth ADC / GCE Metadata server
    try {
      if (!this.googleAuth) {
        this.googleAuth = new GoogleAuth({
          scopes: [CLOUD_LOGGING_SCOPE],
        });
      }
      const token = await this.googleAuth.getAccessToken();
      if (token) {
        this.authSource = 'adc';
        return token;
      }
    } catch (adcError) {
      // 4) In auto mode on non-production local Preview, fall back to `gcloud auth print-access-token`
      if (authMode === 'auto' && !this.config.isProduction) {
        return this.getGcloudAccessToken();
      }
      throw adcError;
    }

    if (authMode === 'auto' && !this.config.isProduction) {
      return this.getGcloudAccessToken();
    }
    throw new Error('Unable to acquire GCP access token via ADC');
  }

  private async getGcloudAccessToken(): Promise<string> {
    const now = Date.now();
    if (this.cachedGcloudToken && this.cachedGcloudToken.expiresAtMs > now + 30_000) {
      this.authSource = 'gcloud';
      return this.cachedGcloudToken.token;
    }

    const { stdout } = await execFileAsync('gcloud', ['auth', 'print-access-token'], {
      timeout: 10_000,
    });
    const token = stdout.trim();
    if (!token) {
      throw new Error('gcloud auth print-access-token returned empty output');
    }
    this.cachedGcloudToken = {
      token,
      expiresAtMs: now + GCLOUD_TOKEN_TTL_MS,
    };
    this.authSource = 'gcloud';
    return token;
  }
}
