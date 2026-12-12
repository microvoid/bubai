import { HttpException, HttpStatus } from '@nestjs/common';
import { DEFAULT_LOCALE, type SupportedLocale } from '@bubai/i18n';
import {
  QuotaErrorFormatter,
  type WorkspaceQuotaErrorResponse,
  type WorkspaceQuotaResource,
} from '../../common/i18n/quota-error.util.js';
import type { WorkspacePlanTier } from './quota-plans.policy.js';

export interface WorkspaceQuotaViolation {
  resource: WorkspaceQuotaResource;
  plan: WorkspacePlanTier;
  used: number;
  limit: number;
  required?: number;
}

export class WorkspaceQuotaException extends HttpException {
  readonly code = 'WORKSPACE_QUOTA_EXCEEDED' as const;
  readonly resource: WorkspaceQuotaResource;
  readonly plan: WorkspacePlanTier;
  readonly used: number;
  readonly limit: number;
  readonly required?: number;

  constructor(violation: WorkspaceQuotaViolation, locale: SupportedLocale = DEFAULT_LOCALE) {
    const payload = QuotaErrorFormatter.localizeQuotaPayload(locale, violation);
    super(payload, HttpStatus.PAYMENT_REQUIRED);
    this.resource = violation.resource;
    this.plan = violation.plan;
    this.used = violation.used;
    this.limit = violation.limit;
    this.required = violation.required;
  }

  toLocalizedResponse(locale: SupportedLocale): WorkspaceQuotaErrorResponse {
    return QuotaErrorFormatter.localizeQuotaPayload(locale, {
      resource: this.resource,
      plan: this.plan,
      used: this.used,
      limit: this.limit,
      required: this.required,
    });
  }
}
