import { useTranslation } from 'react-i18next';
import { parseWorkspaceQuotaErrorPayload } from '@bubai/chat-client';
import { XIcon } from '../../design-system/icons';
import { IconButton } from '../../design-system/ui/IconButton';
import styles from './IdentitySetup.module.css';

export interface QuotaErrorState {
  message: string;
  resource?: string;
}

function unwrapNestedError(input: unknown): Record<string, unknown> | null {
  if (!input || typeof input !== 'object') return null;
  const rec = input as Record<string, unknown>;
  if (rec.error && typeof rec.error === 'object') {
    return rec.error as Record<string, unknown>;
  }
  return rec;
}

function looksLikeRawJson(text: string): boolean {
  const trimmed = text.trim();
  return (
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']'))
  );
}

export function extractQuotaErrorFromUnknown(err: unknown): QuotaErrorState | null {
  if (!err || typeof err !== 'object') return null;
  const parsed = parseWorkspaceQuotaErrorPayload(err);
  if (parsed) {
    return { message: parsed.message, resource: parsed.resource };
  }
  const rec = err as Record<string, unknown>;
  const nested = unwrapNestedError(rec);
  const code =
    (typeof rec.code === 'string' ? rec.code : undefined) ??
    (nested && typeof nested.code === 'string' ? nested.code : undefined);
  const status =
    typeof rec.status === 'number'
      ? rec.status
      : typeof rec.statusCode === 'number'
        ? rec.statusCode
        : undefined;
  if (
    status === 402 ||
    code === 'WORKSPACE_QUOTA_EXCEEDED' ||
    code === 'LLM_CONCURRENCY_LIMIT'
  ) {
    const rawMsg =
      (nested && typeof nested.message === 'string' && nested.message.trim()) ||
      (typeof rec.message === 'string' && rec.message.trim()) ||
      (typeof rec.error === 'string' && rec.error.trim()) ||
      '';
    const resource =
      (nested && typeof nested.resource === 'string' && nested.resource.trim()) ||
      (typeof rec.resource === 'string' && rec.resource.trim()) ||
      (code === 'LLM_CONCURRENCY_LIMIT' ? 'llm_concurrent_streams' : undefined);
    return {
      message: rawMsg || 'Workspace plan limit reached.',
      ...(resource ? { resource } : {}),
    };
  }
  return null;
}

export async function parseQuotaErrorResponse(
  res: Response,
  fallbackMessage: string,
): Promise<{ isQuota: boolean; message: string; resource?: string }> {
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }

  const parsed = parseWorkspaceQuotaErrorPayload(body);
  if (parsed) {
    return { isQuota: true, message: parsed.message, resource: parsed.resource };
  }

  const rec = body && typeof body === 'object' ? (body as Record<string, unknown>) : null;
  const nested = unwrapNestedError(rec);
  const code =
    (rec && typeof rec.code === 'string' ? rec.code : undefined) ??
    (nested && typeof nested.code === 'string' ? nested.code : undefined);

  if (
    res.status === 402 ||
    (res.status === 429 &&
      (code === 'WORKSPACE_QUOTA_EXCEEDED' || code === 'LLM_CONCURRENCY_LIMIT')) ||
    code === 'WORKSPACE_QUOTA_EXCEEDED' ||
    code === 'LLM_CONCURRENCY_LIMIT'
  ) {
    const msg =
      (nested && typeof nested.message === 'string' && nested.message.trim()) ||
      (rec && typeof rec.message === 'string' && rec.message.trim()) ||
      (rec && typeof rec.error === 'string' && rec.error.trim()) ||
      fallbackMessage;
    const resource =
      (nested && typeof nested.resource === 'string' && nested.resource.trim()) ||
      (rec && typeof rec.resource === 'string' && rec.resource.trim()) ||
      (code === 'LLM_CONCURRENCY_LIMIT' ? 'llm_concurrent_streams' : undefined);
    return {
      isQuota: true,
      message: msg,
      ...(resource ? { resource } : {}),
    };
  }

  const msg =
    (nested && typeof nested.message === 'string' && nested.message.trim()) ||
    (rec && typeof rec.message === 'string' && rec.message.trim()) ||
    (rec && typeof rec.error === 'string' && rec.error.trim()) ||
    fallbackMessage;
  return { isQuota: false, message: msg };
}

export function QuotaErrorBanner({
  message,
  resource,
  onDismiss,
}: {
  message: string;
  resource?: string;
  onDismiss?: () => void;
}) {
  const { t } = useTranslation(['auth']);
  const trimmed = message.trim();
  const displayMessage =
    trimmed && !looksLikeRawJson(trimmed)
      ? trimmed
      : resource === 'llm_tokens_hourly'
        ? t(
            'auth:quota.llmHourlyExceededFallback',
            'Hourly official AI token limit reached. Wait for reset, switch to your own API key, or upgrade your plan.',
          )
        : resource === 'llm_tokens_monthly'
          ? t(
              'auth:quota.llmMonthlyExceededFallback',
              'Monthly official AI token limit reached. Wait for reset, switch to your own API key, or upgrade your plan.',
            )
          : resource === 'llm_concurrent_streams'
            ? t(
                'auth:quota.llmConcurrencyFallback',
                'Too many concurrent official AI requests right now. Please wait a moment and try again.',
              )
            : trimmed;

  return (
    <div
      role="alert"
      className={styles.quotaBanner}
      data-quota-error-banner=""
      data-quota-resource={resource || undefined}
    >
      <span className={styles.quotaBannerText}>{displayMessage}</span>
      {onDismiss && (
        <IconButton
          size="xs"
          aria-label={t('auth:quota.dismissError', 'Dismiss quota notice')}
          title={t('auth:quota.dismissError', 'Dismiss quota notice')}
          icon={<XIcon size={14} aria-hidden="true" />}
          onClick={onDismiss}
        />
      )}
    </div>
  );
}
