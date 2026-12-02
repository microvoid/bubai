import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { Observable, lastValueFrom } from 'rxjs';
import { runWithDbMetrics } from '@buzz-botmux/db';
import { AppConfigService } from '../../config/app-config.service.js';

@Injectable()
export class DbMetricsInterceptor implements NestInterceptor {
  constructor(private readonly config: AppConfigService) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (!this.config.dbMetricsEnabled || context.getType() !== 'http') {
      return next.handle();
    }

    const req = context.switchToHttp().getRequest<Request>();
    const res = context.switchToHttp().getResponse<Response>();
    if (!req.path.startsWith('/api/')) {
      return next.handle();
    }

    return new Observable((subscriber) => {
      const startedAt = performance.now();
      runWithDbMetrics(async () => {
        return lastValueFrom(next.handle(), { defaultValue: undefined });
      })
        .then(({ result, queries }) => {
          if (!res.headersSent) {
            res.setHeader('X-Bubai-Db-Queries', String(queries));
            res.setHeader('X-Bubai-Duration-Ms', (performance.now() - startedAt).toFixed(1));
          }
          if (result !== undefined) {
            subscriber.next(result);
          }
          subscriber.complete();
        })
        .catch((err) => {
          subscriber.error(err);
        });
    });
  }
}
