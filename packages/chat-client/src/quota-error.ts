import type {
  WorkspacePlanTier,
  WorkspaceQuotaErrorPayload,
  WorkspaceQuotaResource,
} from './types.js';

export class WorkspaceQuotaError extends Error {
  readonly status = 402;
  readonly statusCode = 402 as const;
  readonly code = 'WORKSPACE_QUOTA_EXCEEDED' as const;
  readonly resource: WorkspaceQuotaResource | string;
  readonly plan: WorkspacePlanTier | string;
  readonly used: number;
  readonly limit: number;
  readonly required?: number;

  constructor(payload: WorkspaceQuotaErrorPayload) {
    super(payload.message);
    this.name = 'WorkspaceQuotaError';
    this.resource = payload.resource;
    this.plan = payload.plan;
    this.used = payload.used;
    this.limit = payload.limit;
    this.required = payload.required;
  }
}

export function parseWorkspaceQuotaErrorPayload(input: unknown): WorkspaceQuotaErrorPayload | null {
  if (!input) return null;

  if (typeof input === 'string') {
    const trimmed = input.trim();
    const jsonStart = trimmed.indexOf('{');
    if (jsonStart === -1) return null;
    try {
      const parsed = JSON.parse(trimmed.slice(jsonStart)) as unknown;
      return parseWorkspaceQuotaErrorPayload(parsed);
    } catch {
      return null;
    }
  }

  if (typeof input !== 'object') return null;
  const rec = input as Record<string, unknown>;

  if (rec.code !== 'WORKSPACE_QUOTA_EXCEEDED') {
    if (rec.error && typeof rec.error === 'object') {
      return parseWorkspaceQuotaErrorPayload(rec.error);
    }
    if (rec.data && typeof rec.data === 'object') {
      return parseWorkspaceQuotaErrorPayload(rec.data);
    }
    if (typeof rec.message === 'string' && rec.message.includes('WORKSPACE_QUOTA_EXCEEDED')) {
      return parseWorkspaceQuotaErrorPayload(rec.message);
    }
    return null;
  }

  const resource = typeof rec.resource === 'string' && rec.resource.trim() ? rec.resource.trim() : 'unknown';
  const plan = typeof rec.plan === 'string' && rec.plan.trim() ? rec.plan.trim() : 'free';
  const used = typeof rec.used === 'number' && Number.isFinite(rec.used) ? rec.used : 0;
  const limit = typeof rec.limit === 'number' && Number.isFinite(rec.limit) ? rec.limit : 0;
  const required =
    typeof rec.required === 'number' && Number.isFinite(rec.required) ? rec.required : undefined;
  const rawMessage =
    (typeof rec.message === 'string' && rec.message.trim()) ||
    (typeof rec.error === 'string' && rec.error.trim()) ||
    `Workspace quota exceeded (${resource}: ${used}/${limit})`;

  return {
    statusCode: 402,
    code: 'WORKSPACE_QUOTA_EXCEEDED',
    resource,
    plan,
    used,
    limit,
    ...(required !== undefined ? { required } : {}),
    message: rawMessage,
  };
}

export function isWorkspaceQuotaError(err: unknown): err is WorkspaceQuotaError {
  if (err instanceof WorkspaceQuotaError) return true;
  if (!err || typeof err !== 'object') return false;
  const rec = err as Record<string, unknown>;
  return (
    rec.code === 'WORKSPACE_QUOTA_EXCEEDED' &&
    (rec.status === 402 || rec.statusCode === 402)
  );
}

export function formatWorkspaceQuotaBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  const GiB = 1024 * 1024 * 1024;
  const MiB = 1024 * 1024;
  const KiB = 1024;
  if (bytes >= GiB) {
    const val = bytes / GiB;
    return `${Number.isInteger(val) ? val : val.toFixed(1)} GiB`;
  }
  if (bytes >= MiB) {
    const val = bytes / MiB;
    return `${Number.isInteger(val) ? val : val.toFixed(1)} MiB`;
  }
  if (bytes >= KiB) {
    const val = bytes / KiB;
    return `${Number.isInteger(val) ? val : val.toFixed(1)} KiB`;
  }
  return `${Math.round(bytes)} B`;
}
