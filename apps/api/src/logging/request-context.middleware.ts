import { Injectable, type NestMiddleware } from '@nestjs/common';
import {
  REQUEST_ID_HEADER,
  TRACEPARENT_HEADER,
  TURN_ID_HEADER,
  generateRequestId,
  generateSpanId,
  generateTraceparent,
  parseTraceparent,
} from '@bubai/telemetry/trace';
import type { NextFunction, Request, Response } from 'express';
import {
  RequestContextService,
  type RequestLogContext,
} from './request-context.service.js';

function readHeaderValue(req: Request, name: string): string | undefined {
  const raw = req.headers[name.toLowerCase()];
  const candidate = Array.isArray(raw) ? raw[0] : raw;
  if (typeof candidate !== 'string') return undefined;
  const cleaned = candidate.replace(/[\r\n\0]/g, '').trim();
  return cleaned.length > 0 && cleaned.length <= 256 ? cleaned : undefined;
}

@Injectable()
export class RequestContextMiddleware implements NestMiddleware {
  constructor(private readonly requestContext: RequestContextService) {}

  use(req: Request, res: Response, next: NextFunction): void {
    const existingId = (req as Request & { id?: string }).id;
    const reqId =
      readHeaderValue(req, REQUEST_ID_HEADER) ??
      (typeof existingId === 'string' && existingId.trim() ? existingId.trim() : undefined) ??
      generateRequestId();

    const incomingTraceparent = readHeaderValue(req, TRACEPARENT_HEADER);
    const parsedIncoming = parseTraceparent(incomingTraceparent);

    let traceId: string;
    let spanId: string;
    let sampled: boolean;
    let traceparent: string;

    if (parsedIncoming) {
      traceId = parsedIncoming.traceId;
      spanId = generateSpanId();
      sampled = parsedIncoming.sampled;
      traceparent = generateTraceparent({
        traceId,
        parentSpanId: spanId,
        sampled,
      });
    } else {
      traceparent = generateTraceparent();
      const generated = parseTraceparent(traceparent);
      traceId = generated!.traceId;
      spanId = generated!.parentSpanId;
      sampled = generated!.sampled;
    }

    const turnId = readHeaderValue(req, TURN_ID_HEADER);

    (req as Request & { id?: string }).id = reqId;
    if (!res.headersSent) {
      res.setHeader('X-Request-Id', reqId);
      res.setHeader('traceparent', traceparent);
    }

    const ctx: RequestLogContext = {
      reqId,
      traceparent,
      traceId,
      spanId,
      sampled,
      ...(turnId ? { turnId } : {}),
    };

    this.requestContext.run(ctx, () => next());
  }
}
