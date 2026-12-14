export interface R2HttpMetadata {
  contentType?: string;
  contentEncoding?: string;
  cacheControl?: string;
}

export interface R2PutOptions {
  httpMetadata?: R2HttpMetadata;
  customMetadata?: Record<string, string>;
}

export interface R2ObjectLike {
  size: number;
  httpEtag?: string;
  body?: ReadableStream<Uint8Array> | Uint8Array | string | null;
  text(): Promise<string>;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export interface R2BucketLike {
  get(key: string): Promise<R2ObjectLike | null>;
  put(
    key: string,
    value: ReadableStream<Uint8Array> | ArrayBuffer | ArrayBufferView | string | null,
    options?: R2PutOptions,
  ): Promise<R2ObjectLike | null>;
  head(key: string): Promise<R2ObjectLike | null>;
}

export interface D1ResultMetaLike {
  changed_db?: boolean;
  changes?: number;
  duration?: number;
  last_row_id?: number;
  rows_read?: number;
  rows_written?: number;
  size_after?: number;
}

export interface D1ResultLike<T = Record<string, unknown>> {
  results: T[];
  success: boolean;
  error?: string;
  meta?: D1ResultMetaLike;
}

export interface D1ExecResultLike {
  count: number;
  duration: number;
}

export interface D1PreparedStatementLike {
  bind(...values: unknown[]): D1PreparedStatementLike;
  first<T = Record<string, unknown>>(colName?: string): Promise<T | null>;
  run<T = Record<string, unknown>>(): Promise<D1ResultLike<T>>;
  all<T = Record<string, unknown>>(): Promise<D1ResultLike<T>>;
  raw?<T = unknown[]>(options?: { columnNames?: boolean }): Promise<T[]>;
}

export interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatementLike;
  batch<T = Record<string, unknown>>(
    statements: D1PreparedStatementLike[],
  ): Promise<Array<D1ResultLike<T>>>;
  exec(query: string): Promise<D1ExecResultLike>;
}

export interface AnalyticsEngineDataPoint {
  indexes?: string[];
  blobs?: Array<string | ArrayBuffer | null>;
  doubles?: number[];
}

export interface AnalyticsEngineDatasetLike {
  writeDataPoint(event?: AnalyticsEngineDataPoint): void;
}

export interface AnalyticsSqlQueryOptions {
  query: string;
  params?: unknown[] | Record<string, unknown>;
}

export interface AnalyticsSqlQueryResult<T = Record<string, unknown>> {
  data?: T[];
  rows?: number | T[];
  results?: T[];
  statistics?: Record<string, unknown>;
}

export interface AnalyticsSqlBindingLike {
  query<T = Record<string, unknown>>(
    options: AnalyticsSqlQueryOptions | string,
  ): Promise<AnalyticsSqlQueryResult<T>>;
}

export interface PipelineBindingLike {
  send(records: Record<string, unknown>[]): Promise<void>;
}

export type D1PosthogMode = 'all' | 'correlated' | 'off';

export interface ExecutionContextLike {
  waitUntil?: (promise: Promise<unknown>) => void;
  passThroughOnException?: () => void;
}

export interface ScheduledEventLike {
  scheduledTime: number;
  cron: string;
  noRetry?: () => void;
}

export interface TelemetryWorkerEnv {
  R2_BUCKET?: R2BucketLike;
  R2_PREFIX?: string;
  TELEMETRY_DB?: D1DatabaseLike;
  TELEMETRY_AE?: AnalyticsEngineDatasetLike;
  TELEMETRY_AE_DATASET?: string;
  ANALYTICS_SQL?: AnalyticsSqlBindingLike;
  TELEMETRY_PIPELINE?: PipelineBindingLike;
  TELEMETRY_D1_POSTHOG_MODE?: string;
  TELEMETRY_D1_RETENTION_DAYS?: string;
  TELEMETRY_D1_ERROR_RETENTION_DAYS?: string;
  TELEMETRY_D1_PRUNE_BATCH_SIZE?: string;
  TELEMETRY_D1_PRUNE_MAX_BATCHES?: string;
  TELEMETRY_R2_ARCHIVE_ON_PRUNE?: string;
  TELEMETRY_SINK?: string;
  GCP_PROJECT_ID?: string;
  GCP_LOG_NAME?: string;
  GCP_SERVICE_ACCOUNT_JSON?: string;
  GCP_ACCESS_TOKEN?: string;
  GCP_WIF_AUDIENCE?: string;
  GCP_WIF_ISSUER?: string;
  GCP_WIF_SUBJECT?: string;
  GCP_WIF_KEY_ID?: string;
  GCP_WIF_SERVICE_ACCOUNT_EMAIL?: string;
  GCP_WIF_SIGNING_KEY?: string;
  GCP_STS_TOKEN_URI?: string;
  GCP_IAM_CREDENTIALS_BASE_URL?: string;
  SENTRY_WEB_KEY?: string;
  SENTRY_MOBILE_KEY?: string;
  SENTRY_DESKTOP_KEY?: string;
  SENTRY_CLI_KEY?: string;
  POSTHOG_API_KEYS?: string;
  TELEMETRY_CI_TOKEN?: string;
  TELEMETRY_DIAGNOSTICS_TOKEN?: string;
  TELEMETRY_SERVER_TOKEN?: string;
  TELEMETRY_ADMIN_TOKEN?: string;
  ORIGIN_SECRET?: string;
  CORS_ORIGINS?: string;
  TELEMETRY_DAILY_BYTE_BUDGET?: string;
  TELEMETRY_RATE_LIMIT_PER_MIN?: string;
  SOURCEMAP_MAX_PARSE_BYTES?: string;
  TELEMETRY_ENV?: string;
}

export const DEFAULT_R2_PREFIX = 'bubai/telemetry';
export const DEFAULT_GCP_LOG_NAME = 'bubai-telemetry';
export const DEFAULT_AE_DATASET = 'bubai_telemetry';
export const DEFAULT_D1_RETENTION_DAYS = 30;
export const DEFAULT_D1_ERROR_RETENTION_DAYS = 90;
export const DEFAULT_D1_PRUNE_BATCH_SIZE = 5000;
export const DEFAULT_D1_PRUNE_MAX_BATCHES = 10;
export const DEFAULT_DAILY_BYTE_BUDGET = 1_288_490_188; // 1.2 GiB
export const DEFAULT_RATE_LIMIT_PER_MIN = 120;
export const DEFAULT_SOURCEMAP_MAX_PARSE_BYTES = 16 * 1024 * 1024; // 16 MiB
export const DEFAULT_CORS_ORIGINS =
  'https://bubai.app,tauri://localhost,http://tauri.localhost,https://tauri.localhost';

export const INGEST_MAX_BODY_BYTES = 256 * 1024; // 256 KiB
export const DIAGNOSTICS_MAX_BODY_BYTES = 5 * 1024 * 1024; // 5 MiB
export const SOURCEMAPS_MAX_BODY_BYTES = 20 * 1024 * 1024; // 20 MiB

const recordTraceIdMap = new WeakMap<object, string>();

export function attachRecordTraceId(record: object, traceId: string | undefined): void {
  if (!traceId) return;
  const trimmed = traceId.trim().toLowerCase();
  if (trimmed) {
    recordTraceIdMap.set(record, trimmed);
  }
}

export function getRecordTraceId(record: object): string | undefined {
  return recordTraceIdMap.get(record);
}

export function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return parsed;
}

export function isR2ArchiveOnPruneEnabled(env: TelemetryWorkerEnv): boolean {
  return Boolean(env.R2_BUCKET) && env.TELEMETRY_R2_ARCHIVE_ON_PRUNE?.trim() !== '0';
}
