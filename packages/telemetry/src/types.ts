export type TelemetryClientApp = 'web' | 'mobile' | 'desktop' | 'cli';

export type TelemetryApp = TelemetryClientApp | 'api';

export type TelemetryProjectId = 1 | 2 | 3 | 4;

export type TelemetryStream =
  | 'server'
  | 'client_error'
  | 'posthog_event'
  | 'diagnostic_index';

export type GcpLogSeverity =
  | 'DEFAULT'
  | 'DEBUG'
  | 'INFO'
  | 'NOTICE'
  | 'WARNING'
  | 'ERROR'
  | 'CRITICAL'
  | 'ALERT'
  | 'EMERGENCY';

export const TELEMETRY_PROJECT_ID_TO_APP: Readonly<Record<TelemetryProjectId, TelemetryClientApp>> = {
  1: 'web',
  2: 'mobile',
  3: 'desktop',
  4: 'cli',
};

export const TELEMETRY_APP_TO_PROJECT_ID: Readonly<Record<TelemetryClientApp, TelemetryProjectId>> = {
  web: 1,
  mobile: 2,
  desktop: 3,
  cli: 4,
};

export const TELEMETRY_PROJECT_ID_TO_SERVICE: Readonly<Record<TelemetryProjectId, string>> = {
  1: 'bubai-web',
  2: 'bubai-mobile',
  3: 'bubai-desktop',
  4: 'bubai-cli',
};

export function isValidTelemetryProjectId(value: unknown): value is TelemetryProjectId {
  return value === 1 || value === 2 || value === 3 || value === 4;
}

export function parseTelemetryProjectId(raw: string | number | null | undefined): TelemetryProjectId | null {
  if (typeof raw === 'number') {
    return isValidTelemetryProjectId(raw) ? raw : null;
  }
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  if (!/^[1-4]$/.test(trimmed)) {
    return null;
  }
  const num = Number(trimmed);
  return isValidTelemetryProjectId(num) ? num : null;
}

export interface SentryStackFrame {
  filename?: string;
  abs_path?: string;
  function?: string;
  module?: string;
  lineno?: number;
  colno?: number;
  in_app?: boolean;
  context_line?: string;
  pre_context?: string[];
  post_context?: string[];
  vars?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface SentryStacktrace {
  frames?: SentryStackFrame[];
  [key: string]: unknown;
}

export interface SentryExceptionValue {
  type?: string;
  value?: string;
  module?: string;
  stacktrace?: SentryStacktrace;
  mechanism?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface SentryBreadcrumb {
  type?: string;
  category?: string;
  message?: string;
  level?: string;
  timestamp?: number | string;
  data?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface SentryRequestData {
  url?: string;
  method?: string;
  query_string?: string | Record<string, unknown> | Array<[string, string]>;
  headers?: Record<string, unknown> | Array<[string, unknown]>;
  cookies?: string | Record<string, unknown>;
  data?: unknown;
  env?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface SentryEventLike {
  event_id?: string;
  timestamp?: number | string;
  platform?: string;
  level?: string;
  logger?: string;
  release?: string;
  dist?: string;
  environment?: string;
  message?: string | { formatted?: string; message?: string; params?: unknown[] };
  logentry?: { formatted?: string; message?: string; params?: unknown[] };
  exception?: { values?: SentryExceptionValue[] };
  stacktrace?: SentryStacktrace;
  threads?: { values?: Array<{ id?: string | number; name?: string; stacktrace?: SentryStacktrace }> };
  request?: SentryRequestData;
  user?: Record<string, unknown>;
  tags?: Record<string, unknown>;
  extra?: Record<string, unknown>;
  contexts?: Record<string, unknown>;
  breadcrumbs?: SentryBreadcrumb[] | { values?: SentryBreadcrumb[] };
  fingerprint?: string[];
  [key: string]: unknown;
}

export interface PosthogEventLike {
  event: string;
  distinct_id?: string;
  timestamp?: string;
  uuid?: string;
  properties?: Record<string, unknown>;
  $set?: Record<string, unknown>;
  $set_once?: Record<string, unknown>;
  [key: string]: unknown;
}
