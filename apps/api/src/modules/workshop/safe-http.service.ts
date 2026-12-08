import { Injectable } from '@nestjs/common';
import {
  DEFAULT_MAX_RESPONSE_BYTES,
  safeOutboundRequest,
  validateOutboundUrl,
  type OutboundLookupFn,
} from '../../common/security/outbound-safe-http.js';
import { AppConfigService } from '../../config/app-config.service.js';

export interface SafeFetchOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  allowPrivate?: boolean;
  maxResponseBytes?: number;
  lookupFn?: OutboundLookupFn;
}

export interface SafeFetchResult {
  status: number;
  ok: boolean;
  bodyText: string;
  latencyMs: number;
}

@Injectable()
export class SafeOutboundHttpService {
  constructor(private readonly config: AppConfigService) {}

  async validateUrl(
    rawUrl: string,
    allowPrivateOverride?: boolean,
    lookupFn?: OutboundLookupFn,
  ): Promise<{ ok: true; url: URL } | { ok: false; reason: string }> {
    const allowPrivate = allowPrivateOverride ?? this.config.workshopAllowPrivateWebhooks;
    return validateOutboundUrl(rawUrl, {
      allowPrivate,
      requireHttpsWhenNotPrivate: true,
      lookupFn,
    });
  }

  async request(rawUrl: string, options: SafeFetchOptions = {}): Promise<SafeFetchResult> {
    const allowPrivate = options.allowPrivate ?? this.config.workshopAllowPrivateWebhooks;
    const res = await safeOutboundRequest(rawUrl, {
      method: options.method ?? 'POST',
      headers: options.headers,
      body: options.body,
      timeoutMs: options.timeoutMs ?? 10_000,
      allowPrivate,
      requireHttpsWhenNotPrivate: true,
      maxResponseBytes: options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES,
      lookupFn: options.lookupFn,
    });
    return {
      status: res.status,
      ok: res.ok,
      bodyText: res.bodyText.slice(0, 2000),
      latencyMs: res.latencyMs,
    };
  }
}
