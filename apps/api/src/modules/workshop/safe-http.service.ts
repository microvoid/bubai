import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { Injectable } from '@nestjs/common';
import { AppConfigService } from '../../config/app-config.service.js';

export interface SafeFetchOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  allowPrivate?: boolean;
}

export interface SafeFetchResult {
  status: number;
  ok: boolean;
  bodyText: string;
  latencyMs: number;
}

function isBlockedIpv4(ip: string): boolean {
  const parts = ip.split('.').map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a >= 224) return true; // multicast / reserved
  return false;
}

function isBlockedIp(rawIp: string): boolean {
  const ip = rawIp.trim().toLowerCase();
  if (!ip) return true;
  if (ip.startsWith('::ffff:')) {
    return isBlockedIpv4(ip.slice('::ffff:'.length));
  }
  const kind = isIP(ip);
  if (kind === 4) return isBlockedIpv4(ip);
  if (kind === 6) {
    if (ip === '::1' || ip === '::') return true;
    if (ip.startsWith('fc') || ip.startsWith('fd')) return true; // unique local fc00::/7
    if (ip.startsWith('fe8') || ip.startsWith('fe9') || ip.startsWith('fea') || ip.startsWith('feb')) {
      return true; // link-local fe80::/10
    }
    return false;
  }
  return true;
}

@Injectable()
export class SafeOutboundHttpService {
  constructor(private readonly config: AppConfigService) {}

  async validateUrl(
    rawUrl: string,
    allowPrivateOverride?: boolean,
  ): Promise<{ ok: true; url: URL } | { ok: false; reason: string }> {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return { ok: false, reason: 'Invalid URL format' };
    }

    const allowPrivate = allowPrivateOverride ?? this.config.workshopAllowPrivateWebhooks;
    const protocol = parsed.protocol.toLowerCase();
    if (protocol !== 'https:' && !(allowPrivate && protocol === 'http:')) {
      return {
        ok: false,
        reason: 'Only HTTPS webhook endpoints are allowed',
      };
    }

    const hostname = parsed.hostname.toLowerCase();
    if (!hostname) {
      return { ok: false, reason: 'URL hostname is required' };
    }

    if (!allowPrivate) {
      if (
        hostname === 'localhost' ||
        hostname.endsWith('.localhost') ||
        hostname.endsWith('.local') ||
        hostname.endsWith('.internal')
      ) {
        return { ok: false, reason: `Blocked private hostname: ${hostname}` };
      }

      if (isIP(hostname)) {
        if (isBlockedIp(hostname)) {
          return { ok: false, reason: `Blocked private IP address: ${hostname}` };
        }
      } else {
        try {
          const resolved = await lookup(hostname, { all: true });
          if (!resolved.length) {
            return { ok: false, reason: `Could not resolve hostname: ${hostname}` };
          }
          for (const entry of resolved) {
            if (isBlockedIp(entry.address)) {
              return {
                ok: false,
                reason: `Hostname ${hostname} resolved to blocked private IP ${entry.address}`,
              };
            }
          }
        } catch (err) {
          return {
            ok: false,
            reason: `DNS lookup failed for ${hostname}: ${err instanceof Error ? err.message : String(err)}`,
          };
        }
      }
    }

    return { ok: true, url: parsed };
  }

  async request(rawUrl: string, options: SafeFetchOptions = {}): Promise<SafeFetchResult> {
    const checked = await this.validateUrl(rawUrl, options.allowPrivate);
    if (!checked.ok) {
      throw new Error(checked.reason);
    }

    const timeoutMs = Math.max(1000, Math.min(options.timeoutMs ?? 10_000, 60_000));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const startedAt = Date.now();

    try {
      const response = await fetch(checked.url.toString(), {
        method: options.method ?? 'POST',
        headers: options.headers,
        body: options.body,
        redirect: 'manual',
        signal: controller.signal,
      });
      const bodyText = await response.text().catch(() => '');
      return {
        status: response.status,
        ok: response.ok,
        bodyText: bodyText.slice(0, 2000),
        latencyMs: Date.now() - startedAt,
      };
    } finally {
      clearTimeout(timer);
    }
  }
}
