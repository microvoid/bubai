import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Response } from 'express';
import { Observable } from 'rxjs';
import { NO_STORE_CACHE_KEY } from '../decorators/no-store.decorator.js';

@Injectable()
export class NoStoreCacheInterceptor implements NestInterceptor {
  constructor(private readonly reflector: Reflector) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() === 'http') {
      const noStore = this.reflector.getAllAndOverride<boolean>(NO_STORE_CACHE_KEY, [
        context.getHandler(),
        context.getClass(),
      ]);
      if (noStore) {
        const res = context.switchToHttp().getResponse<Response>();
        res.setHeader('Cache-Control', 'private, no-store');
      }
    }
    return next.handle();
  }
}
