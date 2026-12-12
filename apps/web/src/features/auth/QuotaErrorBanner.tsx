import { useTranslation } from 'react-i18next';
import { parseWorkspaceQuotaErrorPayload } from '@bubai/chat-client';
import { XIcon } from '../../design-system/icons';
import { IconButton } from '../../design-system/ui/IconButton';
import styles from './IdentitySetup.module.css';

export interface QuotaErrorState {
  message: string;
  resource?: string;
}

export function extractQuotaErrorFromUnknown(err: unknown): QuotaErrorState | null {
  if (!err || typeof err !== 'object') return null;
  const parsed = parseWorkspaceQuotaErrorPayload(err);
  if (parsed) {
    return { message: parsed.message, resource: parsed.resource };
  }
  const rec = err as Record<string, unknown>;
  if (rec.status === 402 || rec.statusCode === 402 || rec.code === 'WORKSPACE_QUOTA_EXCEEDED') {
    const msg =
      (typeof rec.message === 'string' && rec.message.trim()) ||
      (typeof rec.error === 'string' && rec.error.trim()) ||
      'Workspace plan limit reached.';
    return {
      message: msg,
      ...(typeof rec.resource === 'string' ? { resource: rec.resource } : {}),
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

  if (res.status === 402) {
    const parsed = parseWorkspaceQuotaErrorPayload(body);
    if (parsed) {
      return { isQuota: true, message: parsed.message, resource: parsed.resource };
    }
    const rec = body && typeof body === 'object' ? (body as Record<string, unknown>) : null;
    const msg =
      (rec && typeof rec.message === 'string' && rec.message.trim()) ||
      (rec && typeof rec.error === 'string' && rec.error.trim()) ||
      fallbackMessage;
    return {
      isQuota: true,
      message: msg,
      ...(rec && typeof rec.resource === 'string' ? { resource: rec.resource } : {}),
    };
  }

  const rec = body && typeof body === 'object' ? (body as Record<string, unknown>) : null;
  if (rec?.code === 'WORKSPACE_QUOTA_EXCEEDED') {
    const parsed = parseWorkspaceQuotaErrorPayload(rec);
    if (parsed) {
      return { isQuota: true, message: parsed.message, resource: parsed.resource };
    }
  }
  const msg =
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
  return (
    <div
      role="alert"
      className={styles.quotaBanner}
      data-quota-error-banner=""
      data-quota-resource={resource || undefined}
    >
      <span className={styles.quotaBannerText}>{message}</span>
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
