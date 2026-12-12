import type {
  GcpLogSeverity,
  SentryBreadcrumb,
  SentryStackFrame,
  TelemetryApp,
  TelemetryProjectId,
  TelemetryStream,
} from './types.js';

export const GCP_REPORTED_ERROR_EVENT_TYPE =
  'type.googleapis.com/google.devtools.clouderrorreporting.v1beta1.ReportedErrorEvent' as const;

export const GCP_TRACE_FIELD = 'logging.googleapis.com/trace' as const;
export const GCP_SPAN_ID_FIELD = 'logging.googleapis.com/spanId' as const;
export const GCP_TRACE_SAMPLED_FIELD = 'logging.googleapis.com/trace_sampled' as const;
export const GCP_LABELS_FIELD = 'logging.googleapis.com/labels' as const;

export interface GcpServiceContext {
  service: string;
  version?: string;
  resourceType?: string;
}

export interface GcpSourceLocation {
  filePath?: string;
  lineNumber?: number;
  functionName?: string;
}

export interface GcpHttpRequestContext {
  method?: string;
  url?: string;
  userAgent?: string;
  referrer?: string;
  responseStatusCode?: number;
  remoteIp?: string;
}

export interface GcpErrorContext {
  httpRequest?: GcpHttpRequestContext;
  user?: string;
  reportLocation?: GcpSourceLocation;
}

export interface GcpStructuredLogBase {
  severity: GcpLogSeverity;
  stream: TelemetryStream;
  timestamp?: string;
  trace_id?: string;
  [GCP_TRACE_FIELD]?: string;
  [GCP_SPAN_ID_FIELD]?: string;
  [GCP_TRACE_SAMPLED_FIELD]?: boolean;
  'bubai.turn_id'?: string;
  req_id?: string;
  user_id?: string;
  org_id?: string;
}

export interface GcpSentryMetadata {
  event_id?: string;
  project_id?: TelemetryProjectId;
  app?: TelemetryApp;
  platform?: string;
  release?: string;
  environment?: string;
  level?: string;
  tags?: Record<string, string>;
  breadcrumbs?: SentryBreadcrumb[];
  extra?: Record<string, unknown>;
  contexts?: Record<string, unknown>;
  symbolicated?: boolean;
  frames?: SentryStackFrame[];
}

export interface GcpReportedErrorEvent extends GcpStructuredLogBase {
  severity: 'ERROR' | 'CRITICAL';
  stream: 'client_error' | 'server';
  '@type': typeof GCP_REPORTED_ERROR_EVENT_TYPE;
  serviceContext: GcpServiceContext;
  message: string;
  context: GcpErrorContext;
  sentry?: GcpSentryMetadata;
}

export interface GcpPosthogEventRecord extends GcpStructuredLogBase {
  severity: 'INFO';
  stream: 'posthog_event';
  event: string;
  distinct_id: string;
  timestamp: string;
  uuid?: string;
  properties: Record<string, unknown>;
}

export interface GcpDiagnosticIndexRecord extends GcpStructuredLogBase {
  severity: 'INFO';
  stream: 'diagnostic_index';
  ticket_id: string;
  object_key: string;
  uploaded_bytes: number;
  uploaded_at: string;
  app?: TelemetryApp;
  release?: string;
  platform?: string;
  metadata?: Record<string, unknown>;
}

export interface GcpServerLogRecord extends GcpStructuredLogBase {
  stream: 'server';
  message: string;
  serviceContext?: GcpServiceContext;
  [key: string]: unknown;
}

export type GcpTelemetryLogRecord =
  | GcpReportedErrorEvent
  | GcpPosthogEventRecord
  | GcpDiagnosticIndexRecord
  | GcpServerLogRecord;
