import {
  GCP_SPAN_ID_FIELD,
  GCP_TRACE_FIELD,
  GCP_TRACE_SAMPLED_FIELD,
  type GcpTelemetryLogRecord,
} from '@bubai/telemetry';
import {
  createGcpAccessToken,
  createGcpWifAccessToken,
  invalidateGcpTokenCache,
} from './crypto-utils.js';
import { DEFAULT_GCP_LOG_NAME, type TelemetryWorkerEnv } from './types.js';

export const CLOUD_LOGGING_WRITE_URL = 'https://logging.googleapis.com/v2/entries:write';

export interface CloudLoggingApiEntry {
  severity: string;
  timestamp: string;
  trace?: string;
  spanId?: string;
  traceSampled?: boolean;
  labels: Record<string, string>;
  jsonPayload: Record<string, unknown>;
}

export interface WorkerSinkHealth {
  sink: 'gcp-api' | 'console';
  healthy: boolean;
  lastError?: string;
}

export function hasGcpWifConfig(env: TelemetryWorkerEnv): boolean {
  return Boolean(
    env.GCP_WIF_AUDIENCE?.trim() &&
      env.GCP_WIF_ISSUER?.trim() &&
      env.GCP_WIF_SERVICE_ACCOUNT_EMAIL?.trim() &&
      env.GCP_WIF_SIGNING_KEY?.trim(),
  );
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

export class WorkerLogSink {
  private readonly fetchFn: typeof fetch;
  private lastError: string | null = null;
  private totalWritten = 0;

  constructor(fetchFn?: typeof fetch) {
    this.fetchFn = fetchFn ?? ((input, init) => globalThis.fetch(input, init));
  }

  resolveSinkMode(env: TelemetryWorkerEnv): 'gcp-api' | 'console' {
    const mode = (env.TELEMETRY_SINK ?? 'gcp-api').trim().toLowerCase();
    return mode === 'console' ? 'console' : 'gcp-api';
  }

  getHealth(env: TelemetryWorkerEnv): WorkerSinkHealth {
    const sink = this.resolveSinkMode(env);
    if (sink === 'console') {
      return { sink, healthy: true };
    }
    const hasProject = Boolean(env.GCP_PROJECT_ID?.trim());
    const hasAuth = Boolean(
      env.GCP_ACCESS_TOKEN?.trim() ||
        hasGcpWifConfig(env) ||
        env.GCP_SERVICE_ACCOUNT_JSON?.trim(),
    );
    if (!hasProject) {
      return { sink, healthy: false, lastError: 'GCP_PROJECT_ID is not configured' };
    }
    if (!hasAuth) {
      return {
        sink,
        healthy: false,
        lastError:
          'Neither GCP WIF (GCP_WIF_*), GCP_SERVICE_ACCOUNT_JSON, nor GCP_ACCESS_TOKEN is configured',
      };
    }
    return {
      sink,
      healthy: this.lastError === null,
      ...(this.lastError ? { lastError: this.lastError } : {}),
    };
  }

  getTotalWritten(): number {
    return this.totalWritten;
  }

  async writeRecords(records: GcpTelemetryLogRecord[], env: TelemetryWorkerEnv): Promise<void> {
    if (records.length === 0) return;

    const sink = this.resolveSinkMode(env);
    if (sink === 'console') {
      for (const record of records) {
        console.log(JSON.stringify(record));
      }
      this.totalWritten += records.length;
      this.lastError = null;
      return;
    }

    const projectId = env.GCP_PROJECT_ID?.trim();
    if (!projectId) {
      this.lastError = 'GCP_PROJECT_ID is required when TELEMETRY_SINK=gcp-api';
      return;
    }

    try {
      const token = await this.resolveAccessToken(env);
      const logName = `projects/${projectId}/logs/${encodeURIComponent(
        env.GCP_LOG_NAME?.trim() || DEFAULT_GCP_LOG_NAME,
      )}`;

      const body = {
        logName,
        resource: {
          type: 'global',
          labels: {
            project_id: projectId,
          },
        },
        entries: records.map((record) => toCloudLoggingApiEntry(record)),
        partialSuccess: true,
      };

      const res = await this.fetchFn(CLOUD_LOGGING_WRITE_URL, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      });

      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        if (res.status === 401) {
          invalidateGcpTokenCache();
        }
        this.lastError = `Cloud Logging API entries:write failed (${res.status}): ${errText.slice(0, 400)}`;
        return;
      }

      this.totalWritten += records.length;
      this.lastError = null;
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
    }
  }

  private async resolveAccessToken(env: TelemetryWorkerEnv): Promise<string> {
    const staticToken = env.GCP_ACCESS_TOKEN?.trim();
    if (staticToken) {
      return staticToken;
    }
    if (hasGcpWifConfig(env)) {
      return createGcpWifAccessToken(
        {
          audience: env.GCP_WIF_AUDIENCE!.trim(),
          issuer: env.GCP_WIF_ISSUER!.trim(),
          subject: env.GCP_WIF_SUBJECT?.trim() || undefined,
          keyId: env.GCP_WIF_KEY_ID?.trim() || undefined,
          serviceAccountEmail: env.GCP_WIF_SERVICE_ACCOUNT_EMAIL!.trim(),
          signingKey: env.GCP_WIF_SIGNING_KEY!.trim(),
          stsTokenUri: env.GCP_STS_TOKEN_URI?.trim() || undefined,
          iamCredentialsBaseUrl: env.GCP_IAM_CREDENTIALS_BASE_URL?.trim() || undefined,
        },
        this.fetchFn,
      );
    }
    const saJson = env.GCP_SERVICE_ACCOUNT_JSON?.trim();
    if (saJson) {
      return createGcpAccessToken(saJson, this.fetchFn);
    }
    throw new Error(
      'Neither GCP WIF (GCP_WIF_*), GCP_SERVICE_ACCOUNT_JSON, nor GCP_ACCESS_TOKEN is configured',
    );
  }
}
