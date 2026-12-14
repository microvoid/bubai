import {
  GCP_SPAN_ID_FIELD,
  GCP_TRACE_FIELD,
  GCP_TRACE_SAMPLED_FIELD,
  type GcpTelemetryLogRecord,
} from '@bubai/telemetry';
import {
  extractNormalizedEvent,
  resolveD1PosthogMode,
  writeRecordsToAnalyticsEngine,
  writeRecordsToPipeline,
} from './cf-sinks.js';
import {
  createGcpAccessToken,
  createGcpWifAccessToken,
  invalidateGcpTokenCache,
} from './crypto-utils.js';
import { writeRecordsToD1 } from './d1-sink.js';
import {
  type D1PosthogMode,
  DEFAULT_GCP_LOG_NAME,
  type TelemetryWorkerEnv,
  isR2ArchiveOnPruneEnabled,
} from './types.js';

export const CLOUD_LOGGING_WRITE_URL = 'https://logging.googleapis.com/v2/entries:write';

export type TelemetrySinkMode = 'cf' | 'd1' | 'gcp-api' | 'd1+gcp-api' | 'console';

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
  sink: TelemetrySinkMode;
  healthy: boolean;
  d1Configured: boolean;
  analyticsEngineConfigured: boolean;
  analyticsSqlConfigured: boolean;
  pipelineConfigured: boolean;
  d1PosthogMode: D1PosthogMode;
  r2ArchiveOnPrune: boolean;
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
  if (record.stream === 'server') {
    const svc = (record as Record<string, unknown>).service;
    if (typeof svc === 'string' && svc.trim()) {
      return svc.trim();
    }
    return 'bubai-api';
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

function formatErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export class WorkerLogSink {
  private readonly fetchFn: typeof fetch;
  private lastGcpError: string | null = null;
  private lastD1Error: string | null = null;
  private lastAeError: string | null = null;
  private lastPipelineError: string | null = null;
  private totalWritten = 0;

  constructor(fetchFn?: typeof fetch) {
    this.fetchFn = fetchFn ?? ((input, init) => globalThis.fetch(input, init));
  }

  resolveSinkMode(env: TelemetryWorkerEnv): TelemetrySinkMode {
    const mode = (env.TELEMETRY_SINK ?? 'cf').trim().toLowerCase();
    if (mode === 'console') return 'console';
    if (mode === 'd1') return 'd1';
    if (mode === 'gcp-api') return 'gcp-api';
    if (mode === 'd1+gcp-api' || mode === 'gcp-api+d1') return 'd1+gcp-api';
    return 'cf';
  }

  private getD1Error(env: TelemetryWorkerEnv): string | null {
    if (!env.TELEMETRY_DB) {
      return 'TELEMETRY_DB D1 binding is not configured';
    }
    return this.lastD1Error;
  }

  private getGcpError(env: TelemetryWorkerEnv): string | null {
    const hasProject = Boolean(env.GCP_PROJECT_ID?.trim());
    if (!hasProject) {
      return 'GCP_PROJECT_ID is not configured';
    }
    const hasAuth = Boolean(
      env.GCP_ACCESS_TOKEN?.trim() ||
        hasGcpWifConfig(env) ||
        env.GCP_SERVICE_ACCOUNT_JSON?.trim(),
    );
    if (!hasAuth) {
      return 'Neither GCP WIF (GCP_WIF_*), GCP_SERVICE_ACCOUNT_JSON, nor GCP_ACCESS_TOKEN is configured';
    }
    return this.lastGcpError;
  }

  getHealth(env: TelemetryWorkerEnv): WorkerSinkHealth {
    const sink = this.resolveSinkMode(env);
    const d1Configured = Boolean(env.TELEMETRY_DB);
    const analyticsEngineConfigured = Boolean(env.TELEMETRY_AE);
    const analyticsSqlConfigured = Boolean(env.ANALYTICS_SQL);
    const pipelineConfigured = Boolean(env.TELEMETRY_PIPELINE);
    const d1PosthogMode = resolveD1PosthogMode(env, sink);
    const r2ArchiveOnPrune = isR2ArchiveOnPruneEnabled(env);

    const base = {
      sink,
      d1Configured,
      analyticsEngineConfigured,
      analyticsSqlConfigured,
      pipelineConfigured,
      d1PosthogMode,
      r2ArchiveOnPrune,
    };

    if (sink === 'console') {
      return { ...base, healthy: true };
    }

    if (sink === 'cf') {
      if (!d1Configured && !analyticsEngineConfigured && !pipelineConfigured) {
        return {
          ...base,
          healthy: false,
          lastError:
            'No Cloudflare telemetry sink configured (bind TELEMETRY_DB, TELEMETRY_AE, or TELEMETRY_PIPELINE)',
        };
      }
      const errors: string[] = [];
      if (analyticsEngineConfigured && this.lastAeError) {
        errors.push(`ae: ${this.lastAeError}`);
      }
      if (pipelineConfigured && this.lastPipelineError) {
        errors.push(`pipeline: ${this.lastPipelineError}`);
      }
      if (d1Configured && this.lastD1Error) {
        errors.push(`d1: ${this.lastD1Error}`);
      }
      const combined = errors.length > 0 ? errors.join('; ') : null;
      return {
        ...base,
        healthy: combined === null,
        ...(combined ? { lastError: combined } : {}),
      };
    }

    if (sink === 'd1') {
      const err = this.getD1Error(env);
      return {
        ...base,
        healthy: err === null,
        ...(err ? { lastError: err } : {}),
      };
    }

    if (sink === 'gcp-api') {
      const err = this.getGcpError(env);
      return {
        ...base,
        healthy: err === null,
        ...(err ? { lastError: err } : {}),
      };
    }

    // d1+gcp-api dual-write mode
    const errors: string[] = [];
    const d1Err = this.getD1Error(env);
    if (d1Err) errors.push(`d1: ${d1Err}`);
    const gcpErr = this.getGcpError(env);
    if (gcpErr) errors.push(`gcp-api: ${gcpErr}`);
    const combined = errors.length > 0 ? errors.join('; ') : null;

    return {
      ...base,
      healthy: combined === null,
      ...(combined ? { lastError: combined } : {}),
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
      this.lastD1Error = null;
      this.lastGcpError = null;
      this.lastAeError = null;
      this.lastPipelineError = null;
      return;
    }

    if (sink === 'cf') {
      await this.writeToCfSinks(records, env);
      return;
    }

    if (sink === 'd1') {
      try {
        await this.writeToD1Strict(records, env, sink);
        this.lastD1Error = null;
        this.totalWritten += records.length;
      } catch (err) {
        this.lastD1Error = formatErrorMessage(err);
      }
      return;
    }

    if (sink === 'gcp-api') {
      try {
        await this.writeToGcpStrict(records, env);
        this.lastGcpError = null;
        this.totalWritten += records.length;
      } catch (err) {
        this.lastGcpError = formatErrorMessage(err);
      }
      return;
    }

    // Dual-write: d1 + gcp-api in parallel, isolated via Promise.allSettled
    const [d1Result, gcpResult] = await Promise.allSettled([
      this.writeToD1Strict(records, env, sink),
      this.writeToGcpStrict(records, env),
    ]);

    if (d1Result.status === 'fulfilled') {
      this.lastD1Error = null;
    } else {
      this.lastD1Error = formatErrorMessage(d1Result.reason);
    }

    if (gcpResult.status === 'fulfilled') {
      this.lastGcpError = null;
    } else {
      this.lastGcpError = formatErrorMessage(gcpResult.reason);
    }

    if (d1Result.status === 'fulfilled' || gcpResult.status === 'fulfilled') {
      this.totalWritten += records.length;
    }
  }

  private async writeToCfSinks(
    records: GcpTelemetryLogRecord[],
    env: TelemetryWorkerEnv,
  ): Promise<void> {
    const hasAe = Boolean(env.TELEMETRY_AE);
    const hasPipeline = Boolean(env.TELEMETRY_PIPELINE);
    const hasD1 = Boolean(env.TELEMETRY_DB);

    if (!hasAe && !hasPipeline && !hasD1) {
      this.lastD1Error =
        'No Cloudflare telemetry sink configured (bind TELEMETRY_DB, TELEMETRY_AE, or TELEMETRY_PIPELINE)';
      return;
    }

    // Normalize records once (incl. deterministic SHA-256 error fingerprints) and fan out in parallel.
    const normalizedEvents = await Promise.all(records.map((r) => extractNormalizedEvent(r)));
    const posthogMode = resolveD1PosthogMode(env, 'cf');

    type SinkTag = 'ae' | 'pipeline' | 'd1';
    const tasks: Array<{ tag: SinkTag; promise: Promise<unknown> }> = [];

    if (env.TELEMETRY_AE) {
      tasks.push({
        tag: 'ae',
        promise: writeRecordsToAnalyticsEngine(records, env.TELEMETRY_AE, normalizedEvents),
      });
    } else {
      this.lastAeError = null;
    }

    if (env.TELEMETRY_PIPELINE) {
      tasks.push({
        tag: 'pipeline',
        promise: writeRecordsToPipeline(records, env.TELEMETRY_PIPELINE, normalizedEvents),
      });
    } else {
      this.lastPipelineError = null;
    }

    if (env.TELEMETRY_DB) {
      tasks.push({
        tag: 'd1',
        promise: writeRecordsToD1(records, env.TELEMETRY_DB, {
          posthogMode,
          normalizedEvents,
        }),
      });
    } else {
      this.lastD1Error = null;
    }

    const settled = await Promise.allSettled(tasks.map((t) => t.promise));
    let anySucceeded = false;

    for (let i = 0; i < tasks.length; i += 1) {
      const tag = tasks[i]!.tag;
      const result = settled[i]!;
      if (result.status === 'fulfilled') {
        anySucceeded = true;
        if (tag === 'ae') this.lastAeError = null;
        if (tag === 'pipeline') this.lastPipelineError = null;
        if (tag === 'd1') this.lastD1Error = null;
      } else {
        const msg = formatErrorMessage(result.reason);
        if (tag === 'ae') this.lastAeError = msg;
        if (tag === 'pipeline') this.lastPipelineError = msg;
        if (tag === 'd1') this.lastD1Error = msg;
      }
    }

    if (anySucceeded) {
      this.totalWritten += records.length;
    }
  }

  private async writeToD1Strict(
    records: GcpTelemetryLogRecord[],
    env: TelemetryWorkerEnv,
    sinkMode: TelemetrySinkMode,
  ): Promise<void> {
    if (!env.TELEMETRY_DB) {
      throw new Error('TELEMETRY_DB D1 binding is required for D1 sink');
    }
    const posthogMode = resolveD1PosthogMode(env, sinkMode);
    await writeRecordsToD1(records, env.TELEMETRY_DB, { posthogMode });
  }

  private async writeToGcpStrict(
    records: GcpTelemetryLogRecord[],
    env: TelemetryWorkerEnv,
  ): Promise<void> {
    const projectId = env.GCP_PROJECT_ID?.trim();
    if (!projectId) {
      throw new Error('GCP_PROJECT_ID is required when TELEMETRY_SINK includes gcp-api');
    }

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
      throw new Error(
        `Cloud Logging API entries:write failed (${res.status}): ${errText.slice(0, 400)}`,
      );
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
