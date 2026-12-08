import { AsyncLocalStorage } from 'node:async_hooks';
import { Injectable } from '@nestjs/common';

export interface RequestLogContext {
  reqId: string;
  traceparent: string;
  traceId: string;
  spanId: string;
  sampled: boolean;
  userId?: string;
  orgId?: string;
  turnId?: string;
}

@Injectable()
export class RequestContextService {
  private readonly storage = new AsyncLocalStorage<RequestLogContext>();

  run<T>(ctx: RequestLogContext, fn: () => T): T {
    return this.storage.run({ ...ctx }, fn);
  }

  get(): RequestLogContext | undefined {
    return this.storage.getStore();
  }

  patch(partial: Partial<RequestLogContext>): void {
    const store = this.storage.getStore();
    if (!store) return;
    if (partial.reqId !== undefined && partial.reqId.trim()) {
      store.reqId = partial.reqId.trim();
    }
    if (partial.traceparent !== undefined && partial.traceparent.trim()) {
      store.traceparent = partial.traceparent.trim();
    }
    if (partial.traceId !== undefined && partial.traceId.trim()) {
      store.traceId = partial.traceId.trim();
    }
    if (partial.spanId !== undefined && partial.spanId.trim()) {
      store.spanId = partial.spanId.trim();
    }
    if (typeof partial.sampled === 'boolean') {
      store.sampled = partial.sampled;
    }
    if (partial.userId !== undefined) {
      store.userId = partial.userId.trim() || undefined;
    }
    if (partial.orgId !== undefined) {
      store.orgId = partial.orgId.trim() || undefined;
    }
    if (partial.turnId !== undefined) {
      store.turnId = partial.turnId.trim() || undefined;
    }
  }
}
