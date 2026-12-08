import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Logging, type Log } from '@google-cloud/logging';
import { Injectable, type OnModuleDestroy } from '@nestjs/common';
import {
  GCP_SPAN_ID_FIELD,
  GCP_TRACE_FIELD,
  GCP_TRACE_SAMPLED_FIELD,
  type GcpReportedErrorEvent,
  type GcpServerLogRecord,
} from '@bubai/telemetry/gcp-schema';
import { AppConfigService } from '../config/app-config.service.js';

const execFileAsync = promisify(execFile);

const CLOUD_LOGGING_WRITE_URL = 'https://logging.googleapis.com/v2/entries:write';
const FLUSH_INTERVAL_MS = 2_000;
const MAX_BATCH_SIZE = 50;
const MAX_QUEUE_SIZE = 1_000;
const GCLOUD_TOKEN_TTL_MS = 45 * 60 * 1000;

export type ApiGcpLogEntry = GcpServerLogRecord | GcpReportedErrorEvent;

export interface GcpForwarderTransportOverrides {
  fetchFn?: typeof fetch;
  tokenProvider?: () => Promise<string>;
  adcBatchWriter?: (batch: ApiGcpLogEntry[]) => Promise<void>;
}

interface CloudLoggingRestEntry {
  severity: string;
  timestamp: string;
  trace?: string;
  spanId?: string;
  traceSampled?: boolean;
  labels: Record<string, string>;
  jsonPayload: Record<string, unknown>;
}

function stripGcpEnvelopeFields(record: ApiGcpLogEntry): Record<string, unknown> {
  const payload: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(record)) {
    if (
      v === undefined ||
      k === GCP_TRACE_FIELD ||
      k === GCP_SPAN_ID_FIELD ||
      k === GCP_TRACE_SAMPLED_FIELD
    ) {
      continue;
    }
    payload[k] = v;
  }
  return payload;
}

function toRestEntry(record: ApiGcpLogEntry): CloudLoggingRestEntry {
  const trace = record[GCP_TRACE_FIELD];
  const spanId = record[GCP_SPAN_ID_FIELD];
  const traceSampled = record[GCP_TRACE_SAMPLED_FIELD];
  return {
    severity: record.severity || 'INFO',
    timestamp: record.timestamp ?? new Date().toISOString(),
    ...(trace ? { trace } : {}),
    ...(spanId ? { spanId } : {}),
    ...(typeof traceSampled === 'boolean' ? { traceSampled } : {}),
    labels: {
      stream: record.stream,
      service: record.serviceContext?.service || 'bubai-api',
    },
    jsonPayload: stripGcpEnvelopeFields(record),
  };
}

@Injectable()
export class GcpApiLogForwarderService implements OnModuleDestroy {
  private readonly queue: ApiGcpLogEntry[] = [];
  private flushTimer: NodeJS.Timeout | null = null;
  private flushingPromise: Promise<void> | null = null;
  private cachedGcloudToken: { token: string; expiresAtMs: number } | null = null;
  private gcpLogClient: Log | null = null;
  private fetchFn: typeof fetch = globalThis.fetch.bind(globalThis);
  private customTokenProvider?: () => Promise<string>;
  private customAdcBatchWriter?: (batch: ApiGcpLogEntry[]) => Promise<void>;
  private lastError: string | null = null;

  constructor(private readonly config: AppConfigService) {
    if (this.isEnabled()) {
      this.flushTimer = setInterval(() => {
        if (this.queue.length > 0) {
          void this.flush();
        }
      }, FLUSH_INTERVAL_MS);
      this.flushTimer.unref();
    }
  }

  isEnabled(): boolean {
    return this.config.apiGcpLogSink === 'gcp-api' && Boolean(this.config.gcpProjectId);
  }

  getLastError(): string | null {
    return this.lastError;
  }

  configureTransportForTest(overrides: GcpForwarderTransportOverrides): void {
    if (overrides.fetchFn) this.fetchFn = overrides.fetchFn;
    if (overrides.tokenProvider) this.customTokenProvider = overrides.tokenProvider;
    if (overrides.adcBatchWriter) this.customAdcBatchWriter = overrides.adcBatchWriter;
  }

  enqueue(record: ApiGcpLogEntry): void {
    if (!this.isEnabled()) return;
    if (this.queue.length >= MAX_QUEUE_SIZE) {
      this.queue.shift();
    }
    this.queue.push(record);
    if (this.queue.length >= MAX_BATCH_SIZE) {
      void this.flush();
    }
  }

  async flush(): Promise<void> {
    if (!this.isEnabled() || this.queue.length === 0) return;
    if (this.flushingPromise) {
      await this.flushingPromise;
      if (this.queue.length === 0) return;
    }

    const run = async () => {
      while (this.queue.length > 0) {
        const batch = this.queue.splice(0, MAX_BATCH_SIZE);
        try {
          await this.sendBatch(batch);
          this.lastError = null;
        } catch (err) {
          this.lastError = err instanceof Error ? err.message : String(err);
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

  private async sendBatch(batch: ApiGcpLogEntry[]): Promise<void> {
    const projectId = this.config.gcpProjectId;
    if (!projectId) {
      throw new Error('GCP_PROJECT_ID is required when API_GCP_LOG_SINK=gcp-api');
    }

    if (this.config.gcpAuthMode === 'gcloud') {
      await this.sendBatchViaGcloudRest(projectId, batch);
      return;
    }

    if (this.customAdcBatchWriter) {
      await this.customAdcBatchWriter(batch);
      return;
    }

    await this.sendBatchViaAdcSdk(projectId, batch);
  }

  private async sendBatchViaAdcSdk(projectId: string, batch: ApiGcpLogEntry[]): Promise<void> {
    if (!this.gcpLogClient) {
      const logging = new Logging({ projectId });
      this.gcpLogClient = logging.log(this.config.gcpLogName);
    }

    const entries = batch.map((record) => {
      const trace = record[GCP_TRACE_FIELD];
      const spanId = record[GCP_SPAN_ID_FIELD];
      const traceSampled = record[GCP_TRACE_SAMPLED_FIELD];
      return this.gcpLogClient!.entry(
        {
          resource: {
            type: 'global',
            labels: { project_id: projectId },
          },
          severity: record.severity || 'INFO',
          timestamp: record.timestamp ? new Date(record.timestamp) : new Date(),
          ...(trace ? { trace } : {}),
          ...(spanId ? { spanId } : {}),
          ...(typeof traceSampled === 'boolean' ? { traceSampled } : {}),
          labels: {
            stream: record.stream,
            service: record.serviceContext?.service || 'bubai-api',
          },
        },
        stripGcpEnvelopeFields(record),
      );
    });

    await this.gcpLogClient.write(entries);
  }

  private async sendBatchViaGcloudRest(projectId: string, batch: ApiGcpLogEntry[]): Promise<void> {
    const token = await this.getGcloudAccessToken();
    const logName = `projects/${projectId}/logs/${encodeURIComponent(this.config.gcpLogName)}`;
    const body = {
      logName,
      resource: {
        type: 'global',
        labels: { project_id: projectId },
      },
      entries: batch.map(toRestEntry),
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
      const errText = await response.text().catch(() => '');
      if (response.status === 401) {
        this.cachedGcloudToken = null;
      }
      throw new Error(
        `Cloud Logging API write failed (${response.status}): ${errText.slice(0, 300)}`,
      );
    }
  }

  private async getGcloudAccessToken(): Promise<string> {
    if (this.customTokenProvider) {
      return this.customTokenProvider();
    }
    const now = Date.now();
    if (this.cachedGcloudToken && this.cachedGcloudToken.expiresAtMs > now + 30_000) {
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
    return token;
  }
}
