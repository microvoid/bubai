import { translateServer, type SupportedLocale } from '@bubai/i18n';

export type WorkspaceQuotaResource =
  | 'free_workspaces'
  | 'members'
  | 'schedules'
  | 'schedule_interval_sec'
  | 'storage_bytes'
  | 'upload_bytes'
  | 'llm_tokens_hourly'
  | 'llm_tokens_monthly'
  | 'llm_concurrent_streams';

export interface WorkspaceQuotaErrorInput {
  resource: WorkspaceQuotaResource | string;
  plan: string;
  used: number;
  limit: number;
  required?: number;
  resetAt?: string;
  fallbackMessage?: string;
}

export interface WorkspaceQuotaErrorResponse {
  statusCode: 402;
  code: 'WORKSPACE_QUOTA_EXCEEDED';
  resource: string;
  plan: string;
  used: number;
  limit: number;
  required?: number;
  resetAt?: string;
  message: string;
  error: string;
}

const RESOURCE_ERROR_KEYS: Record<string, string> = {
  free_workspaces: 'server:errors.WORKSPACE_QUOTA_EXCEEDED_FREE_WORKSPACES',
  members: 'server:errors.WORKSPACE_QUOTA_EXCEEDED_MEMBERS',
  schedules: 'server:errors.WORKSPACE_QUOTA_EXCEEDED_SCHEDULES',
  schedule_interval_sec: 'server:errors.WORKSPACE_QUOTA_EXCEEDED_SCHEDULE_INTERVAL_SEC',
  storage_bytes: 'server:errors.WORKSPACE_QUOTA_EXCEEDED_STORAGE_BYTES',
  upload_bytes: 'server:errors.WORKSPACE_QUOTA_EXCEEDED_UPLOAD_BYTES',
  llm_tokens_hourly: 'server:errors.WORKSPACE_QUOTA_EXCEEDED_LLM_TOKENS_HOURLY',
  llm_tokens_monthly: 'server:errors.WORKSPACE_QUOTA_EXCEEDED_LLM_TOKENS_MONTHLY',
  llm_concurrent_streams: 'server:errors.WORKSPACE_QUOTA_EXCEEDED_LLM_CONCURRENT_STREAMS',
};

export class QuotaErrorFormatter {
  static formatBytes(bytes: number): string {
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

  static formatPlanLabel(plan: string): string {
    switch (plan.toLowerCase()) {
      case 'pro':
        return 'Pro';
      case 'ultra':
        return 'Ultra';
      default:
        return 'Free';
    }
  }

  static localizeMessage(locale: SupportedLocale, input: WorkspaceQuotaErrorInput): string {
    const planLabel = QuotaErrorFormatter.formatPlanLabel(input.plan);
    const isByteResource = input.resource === 'storage_bytes' || input.resource === 'upload_bytes';
    const params: Record<string, unknown> = {
      plan: planLabel,
      used: isByteResource ? QuotaErrorFormatter.formatBytes(input.used) : input.used,
      limit: isByteResource ? QuotaErrorFormatter.formatBytes(input.limit) : input.limit,
      required:
        input.required !== undefined
          ? isByteResource
            ? QuotaErrorFormatter.formatBytes(input.required)
            : input.required
          : isByteResource
            ? QuotaErrorFormatter.formatBytes(input.used)
            : input.used,
    };

    const specificKey = RESOURCE_ERROR_KEYS[input.resource];
    if (specificKey) {
      const translated = translateServer(locale, specificKey, params);
      if (translated && translated !== specificKey && !translated.startsWith('errors.WORKSPACE_QUOTA')) {
        return translated;
      }
    }
    const genericKey = 'server:errors.WORKSPACE_QUOTA_EXCEEDED';
    const generic = translateServer(locale, genericKey, params);
    if (generic && generic !== genericKey && !generic.startsWith('errors.WORKSPACE_QUOTA')) {
      return generic;
    }
    return input.fallbackMessage || `Workspace quota exceeded (${input.resource}: ${input.used}/${input.limit})`;
  }

  static localizeQuotaPayload(
    locale: SupportedLocale,
    input: WorkspaceQuotaErrorInput,
  ): WorkspaceQuotaErrorResponse {
    const message = QuotaErrorFormatter.localizeMessage(locale, input);
    return {
      statusCode: 402,
      code: 'WORKSPACE_QUOTA_EXCEEDED',
      resource: input.resource,
      plan: input.plan,
      used: input.used,
      limit: input.limit,
      ...(input.required !== undefined ? { required: input.required } : {}),
      ...(input.resetAt !== undefined ? { resetAt: input.resetAt } : {}),
      message,
      error: message,
    };
  }
}
