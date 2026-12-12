import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Optional,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { translateServer, type SupportedLocale } from '@bubai/i18n';
import { ZodValidationException } from 'nestjs-zod';
import { GcpErrorReporterService } from '../../logging/gcp-error-reporter.service.js';
import { RequestLocaleContext } from '../i18n/locale.util.js';
import { QuotaErrorFormatter } from '../i18n/quota-error.util.js';

const GENERIC_HTTP_MESSAGES = new Set([
  'Bad Request',
  'Unauthorized',
  'Forbidden',
  'Not Found',
  'Conflict',
  'Payload Too Large',
  'Too Many Requests',
  'Internal Server Error',
  'Http Exception',
]);

function statusToErrorCode(status: number): string {
  switch (status) {
    case HttpStatus.BAD_REQUEST:
      return 'BAD_REQUEST';
    case HttpStatus.UNAUTHORIZED:
      return 'UNAUTHORIZED';
    case HttpStatus.PAYMENT_REQUIRED:
      return 'WORKSPACE_QUOTA_EXCEEDED';
    case HttpStatus.FORBIDDEN:
      return 'FORBIDDEN';
    case HttpStatus.NOT_FOUND:
      return 'NOT_FOUND';
    case HttpStatus.CONFLICT:
      return 'CONFLICT';
    case HttpStatus.PAYLOAD_TOO_LARGE:
      return 'PAYLOAD_TOO_LARGE';
    case HttpStatus.TOO_MANY_REQUESTS:
      return 'RATE_LIMITED';
    default:
      return status >= 500 ? 'INTERNAL_SERVER_ERROR' : 'BAD_REQUEST';
  }
}

function translateErrorCode(
  locale: SupportedLocale,
  code: string,
  params?: Record<string, unknown>,
): string | null {
  const key = `server:errors.${code}`;
  const translated = translateServer(locale, key, params);
  if (translated === key || translated === `errors.${code}`) {
    return null;
  }
  return translated;
}

@Catch()
export class GlobalHttpExceptionFilter implements ExceptionFilter {
  constructor(
    @Optional() private readonly errorReporter?: GcpErrorReporterService,
  ) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const req = ctx.getRequest<Request>();
    const res = ctx.getResponse<Response>();

    if (res.headersSent) {
      return;
    }

    const locale = RequestLocaleContext.extractRequestLocale(req);

    if (exception instanceof ZodValidationException) {
      const zodError = exception.getZodError();
      const firstIssue = zodError.issues[0];
      const code = 'VALIDATION_FAILED';
      const translated = translateErrorCode(locale, code);
      const message = translated || firstIssue?.message || 'Invalid request payload';
      res.status(HttpStatus.BAD_REQUEST).json({ error: message, code });
      return;
    }

    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      if (status >= HttpStatus.INTERNAL_SERVER_ERROR) {
        this.errorReporter?.reportHttpError(exception, req, status);
      }
      const body = exception.getResponse();
      const defaultCode = statusToErrorCode(status);

      if (typeof body === 'string') {
        const trimmed = body.trim();
        const error =
          !trimmed || GENERIC_HTTP_MESSAGES.has(trimmed)
            ? (translateErrorCode(locale, defaultCode) ?? (trimmed || 'Request failed'))
            : trimmed;
        res.status(status).json({ error, code: defaultCode });
        return;
      }

      if (body && typeof body === 'object') {
        const record = body as Record<string, unknown>;
        const explicitCode =
          typeof record.code === 'string' && record.code.trim() ? record.code.trim() : null;
        const params =
          record.params && typeof record.params === 'object' && !Array.isArray(record.params)
            ? (record.params as Record<string, unknown>)
            : undefined;
        const code = explicitCode ?? defaultCode;

        if (status === HttpStatus.PAYMENT_REQUIRED && explicitCode === 'WORKSPACE_QUOTA_EXCEEDED') {
          const payload = QuotaErrorFormatter.localizeQuotaPayload(locale, {
            resource: typeof record.resource === 'string' ? record.resource : 'unknown',
            plan: typeof record.plan === 'string' ? record.plan : 'free',
            used: typeof record.used === 'number' ? record.used : 0,
            limit: typeof record.limit === 'number' ? record.limit : 0,
            ...(typeof record.required === 'number' ? { required: record.required } : {}),
            ...(typeof record.message === 'string' ? { fallbackMessage: record.message } : {}),
          });
          res.status(status).json(payload);
          return;
        }

        if (status === HttpStatus.NOT_FOUND && explicitCode === 'WAITLIST_DISABLED') {
          const localized =
            translateErrorCode(locale, explicitCode) ??
            (typeof record.message === 'string' && record.message.trim()
              ? record.message.trim()
              : 'Waitlist is not enabled on this instance.');
          res.status(status).json({
            statusCode: 404,
            code: 'WAITLIST_DISABLED',
            error: localized,
            message: localized,
          });
          return;
        }

        if (status === HttpStatus.TOO_MANY_REQUESTS && explicitCode === 'WAITLIST_RATE_LIMITED') {
          const localized =
            translateErrorCode(locale, explicitCode) ??
            (typeof record.message === 'string' && record.message.trim()
              ? record.message.trim()
              : 'Too many waitlist submissions. Please try again later.');
          res.status(status).json({
            statusCode: 429,
            code: 'WAITLIST_RATE_LIMITED',
            error: localized,
            message: localized,
          });
          return;
        }

        if (explicitCode) {
          const translated = translateErrorCode(locale, explicitCode, params);
          const fallbackMsg =
            (typeof record.error === 'string' && record.error.trim()) ||
            (typeof record.message === 'string' && record.message.trim()) ||
            translateErrorCode(locale, defaultCode) ||
            exception.message ||
            'Request failed';
          const extraFields = !('statusCode' in record)
            ? Object.fromEntries(
                Object.entries(record).filter(([k]) => k !== 'message' && k !== 'error'),
              )
            : {};
          const payload: Record<string, unknown> = {
            ...extraFields,
            error: translated ?? fallbackMsg,
            code,
            ...(params ? { params } : {}),
          };
          res.status(status).json(payload);
          return;
        }

        if (typeof record.error === 'string' && !('statusCode' in record)) {
          res.status(status).json({ ...record, code });
          return;
        }

        const msg = record.message;
        let rawMsg: string | null = null;
        if (Array.isArray(msg) && msg.length > 0 && typeof msg[0] === 'string') {
          rawMsg = msg[0];
        } else if (typeof msg === 'string' && msg.trim().length > 0) {
          rawMsg = msg.trim();
        } else if (typeof record.error === 'string' && record.error.trim().length > 0) {
          rawMsg = record.error.trim();
        }

        const error =
          !rawMsg || GENERIC_HTTP_MESSAGES.has(rawMsg)
            ? (translateErrorCode(locale, code) ?? rawMsg ?? exception.message ?? 'Request failed')
            : rawMsg;
        res.status(status).json({ error, code });
        return;
      }

      const fallbackError =
        translateErrorCode(locale, defaultCode) ?? exception.message ?? 'Request failed';
      res.status(status).json({ error: fallbackError, code: defaultCode });
      return;
    }

    if (this.errorReporter) {
      this.errorReporter.reportHttpError(exception, req, HttpStatus.INTERNAL_SERVER_ERROR);
    } else {
      console.error('[Api] Unhandled exception:', exception);
    }
    const code = 'INTERNAL_SERVER_ERROR';
    const error = translateErrorCode(locale, code) ?? 'Internal server error';
    res.status(HttpStatus.INTERNAL_SERVER_ERROR).json({ error, code });
  }
}
