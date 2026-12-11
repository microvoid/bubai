import * as Sentry from '@sentry/react';
import { createSentryClientPreset, TURN_ID_LOG_FIELD } from '@bubai/telemetry';
import type { SentryBreadcrumb, SentryEventLike } from '@bubai/telemetry';
import { desktopFetch, isTauriDesktop } from '../desktop-bridge';
import type { ResolvedWebTelemetryConfig } from './config';
import { getActiveTurnId, getLastRequestId } from './fetch-trace';

let sentryInitialized = false;

export function isSentryInitialized(): boolean {
  return sentryInitialized;
}

export function initSentry(config: ResolvedWebTelemetryConfig): boolean {
  if (sentryInitialized) return true;
  if (!config.enabled || !config.endpoint || !config.sentryKey) {
    return false;
  }

  const preset = createSentryClientPreset({
    endpoint: config.endpoint,
    key: config.sentryKey,
    app: config.app,
    projectId: config.projectId,
    release: config.release,
    environment: config.environment,
    enabled: true,
    beforeSend: <T extends SentryEventLike>(event: T): T | null => {
      const turnId = getActiveTurnId();
      const requestId = getLastRequestId();
      if (!turnId && !requestId) {
        return event;
      }

      const tags: Record<string, unknown> = { ...(event.tags ?? {}) };
      const extra: Record<string, unknown> = { ...(event.extra ?? {}) };
      if (turnId) {
        tags[TURN_ID_LOG_FIELD] = turnId;
        extra[TURN_ID_LOG_FIELD] = turnId;
      }
      if (requestId) {
        tags.request_id = requestId;
        extra.last_request_id = requestId;
      }

      return {
        ...event,
        tags,
        extra,
      };
    },
  });

  if (!preset.dsn) {
    return false;
  }

  Sentry.init({
    dsn: preset.dsn,
    enabled: preset.enabled,
    release: preset.release,
    environment: preset.environment,
    tracesSampleRate: 0,
    sendClientReports: false,
    attachStacktrace: preset.attachStacktrace,
    maxBreadcrumbs: preset.maxBreadcrumbs,
    initialScope: preset.initialScope,
    ...(isTauriDesktop()
      ? {
          transport: (options) => Sentry.makeFetchTransport(options, desktopFetch),
        }
      : {}),
    beforeSend: (event, hint) =>
      preset.beforeSend(event as unknown as SentryEventLike, hint) as unknown as Sentry.ErrorEvent | null,
    beforeBreadcrumb: (breadcrumb, hint) =>
      preset.beforeBreadcrumb(breadcrumb as unknown as SentryBreadcrumb, hint) as Sentry.Breadcrumb | null,
  });

  sentryInitialized = true;
  return true;
}

export function identifySentryUser(userId: string, orgId?: string | null): void {
  if (!sentryInitialized) return;
  Sentry.setUser({ id: userId });
  Sentry.setTag('org_id', orgId?.trim() || '');
}

export function resetSentryUser(): void {
  if (!sentryInitialized) return;
  Sentry.setUser(null);
  Sentry.setTag('org_id', '');
}

export function captureSentryException(
  error: unknown,
  extra?: Record<string, unknown>,
): string | null {
  if (!sentryInitialized) return null;
  return Sentry.captureException(error, extra ? { extra } : undefined) || null;
}

export { Sentry };
