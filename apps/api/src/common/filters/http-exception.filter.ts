import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import type { Response } from 'express';
import { ZodValidationException } from 'nestjs-zod';

@Catch()
export class GlobalHttpExceptionFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const res = ctx.getResponse<Response>();

    if (res.headersSent) {
      return;
    }

    if (exception instanceof ZodValidationException) {
      const zodError = exception.getZodError();
      const firstIssue = zodError.issues[0];
      const message = firstIssue?.message || 'Invalid request payload';
      res.status(HttpStatus.BAD_REQUEST).json({ error: message });
      return;
    }

    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const body = exception.getResponse();

      if (typeof body === 'string') {
        res.status(status).json({ error: body });
        return;
      }

      if (body && typeof body === 'object') {
        const record = body as Record<string, unknown>;
        if (typeof record.error === 'string' && !('statusCode' in record)) {
          res.status(status).json(record);
          return;
        }
        const msg = record.message;
        if (Array.isArray(msg) && msg.length > 0 && typeof msg[0] === 'string') {
          res.status(status).json({ error: msg[0] });
          return;
        }
        if (typeof msg === 'string' && msg.trim().length > 0) {
          res.status(status).json({ error: msg });
          return;
        }
        if (typeof record.error === 'string') {
          res.status(status).json({ error: record.error });
          return;
        }
      }

      res.status(status).json({ error: exception.message || 'Request failed' });
      return;
    }

    console.error('[Api] Unhandled exception:', exception);
    res.status(HttpStatus.INTERNAL_SERVER_ERROR).json({ error: 'Internal server error' });
  }
}
