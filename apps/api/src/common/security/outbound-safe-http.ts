import type { LookupAddress, LookupOptions } from 'node:dns';
import { lookup as dnsLookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { Injectable } from '@nestjs/common';

export const DEFAULT_MAX_RESPONSE_BYTES = 65_536;

export type OutboundLookupFn = (
  hostname: string,
  options: { all: true },
) => Promise<LookupAddress[]>;

export interface OutboundUrlValidationOptions {
  allowPrivate?: boolean;
  requireHttpsWhenNotPrivate?: boolean;
  lookupFn?: OutboundLookupFn;
}

export type OutboundUrlValidationResult =
  | { ok: true; url: URL }
  | { ok: false; reason: string };

export interface SafeOutboundRequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  allowPrivate?: boolean;
  requireHttpsWhenNotPrivate?: boolean;
  maxResponseBytes?: number;
  lookupFn?: OutboundLookupFn;
}

export interface SafeOutboundResponse {
  status: number;
  ok: boolean;
  bodyText: string;
  headers: http.IncomingHttpHeaders;
  latencyMs: number;
  truncated: boolean;
}

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    nums.push(n);
  }
  return nums as [number, number, number, number];
}

@Injectable()
export class OutboundSafeHttp {
  static isBlockedIpv4(ip: string, allowPrivate = false): boolean {
    const trimmed = ip.trim();
    const octets = parseIpv4Octets(trimmed);
    if (!octets) return true;
    const [a, b] = octets;
    // Cloud metadata & link-local are always blocked even when allowPrivate=true
    if ((a === 169 && b === 254) || trimmed === '100.100.100.200') return true;
    if (allowPrivate) return false;
    return (
      a === 0 ||
      a === 10 ||
      (a === 100 && b >= 64 && b <= 127) ||
      a === 127 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224
    );
  }

  static parseIpv6Hextets(raw: string): number[] | null {
    let host = raw.trim().toLowerCase().replace(/^\[|\]$/g, '');
    const zoneIdx = host.indexOf('%');
    if (zoneIdx !== -1) host = host.slice(0, zoneIdx);
    if (!host || !host.includes(':')) return null;
    const halves = host.split('::');
    if (halves.length > 2) return null;

    const parseSide = (side: string, allowTrailingIpv4: boolean): number[] | null => {
      if (!side) return [];
      const tokens = side.split(':');
      const words: number[] = [];
      for (let i = 0; i < tokens.length; i += 1) {
        const token = tokens[i]!;
        if (allowTrailingIpv4 && i === tokens.length - 1 && token.includes('.')) {
          const octets = parseIpv4Octets(token);
          if (!octets) return null;
          words.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
        } else {
          if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
          words.push(Number.parseInt(token, 16));
        }
      }
      return words;
    };

    if (halves.length === 1) {
      const words = parseSide(halves[0]!, true);
      return words && words.length === 8 ? words : null;
    }
    const left = parseSide(halves[0]!, false);
    const right = parseSide(halves[1]!, true);
    if (!left || !right) return null;
    const missing = 8 - (left.length + right.length);
    return missing >= 1 ? [...left, ...new Array<number>(missing).fill(0), ...right] : null;
  }

  static isBlockedIpv6(raw: string, allowPrivate = false): boolean {
    const h = OutboundSafeHttp.parseIpv6Hextets(raw);
    if (!h) return true;
    // AWS EC2 IMDSv2 IPv6 endpoint (fd00:ec2::254) and link-local fe80::/10 are always blocked
    if (
      h[0] === 0xfd00 && h[1] === 0x0ec2 &&
      h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0 && h[6] === 0 && h[7] === 0x0254
    ) {
      return true;
    }
    if ((h[0]! & 0xffc0) === 0xfe80) return true;

    const isIpv4Mapped = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0xffff;
    const isIpv4Translated = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0xffff && h[5] === 0;
    const isIpv4Compatible =
      h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0 && (h[6]! !== 0 || h[7]! > 1);
    const isNat64 = h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0;
    if (isIpv4Mapped || isIpv4Translated || isIpv4Compatible || isNat64) {
      const ipv4 = `${(h[6]! >> 8) & 0xff}.${h[6]! & 0xff}.${(h[7]! >> 8) & 0xff}.${h[7]! & 0xff}`;
      return OutboundSafeHttp.isBlockedIpv4(ipv4, allowPrivate);
    }
    if (allowPrivate) return false;
    return (
      h.every((w) => w === 0) ||
      (h.slice(0, 7).every((w) => w === 0) && h[7] === 1) ||
      (h[0]! & 0xfe00) === 0xfc00 ||
      (h[0]! & 0xff00) === 0xff00
    );
  }

  static isBlockedOutboundHost(rawHostname: string, allowPrivate = false): boolean {
    const host = rawHostname.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
    if (!host) return true;
    if (
      host === 'metadata.google.internal' ||
      host.endsWith('.metadata.google.internal') ||
      host === 'metadata.goog' ||
      host === 'metadata'
    ) {
      return true;
    }
    if (isIP(host) === 4) return OutboundSafeHttp.isBlockedIpv4(host, allowPrivate);
    if (host.includes(':')) return OutboundSafeHttp.isBlockedIpv6(host, allowPrivate);
    if (allowPrivate) return false;
    return (
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      host.endsWith('.home.arpa')
    );
  }

  static validateOutboundUrlSync(
    rawUrl: string,
    options: OutboundUrlValidationOptions = {},
  ): OutboundUrlValidationResult {
    const trimmed = rawUrl.trim();
    if (!trimmed) return { ok: false, reason: 'URL is empty' };
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return { ok: false, reason: 'Invalid URL format' };
    }
    const allowPrivate = Boolean(options.allowPrivate);
    const protocol = parsed.protocol.toLowerCase();
    if (options.requireHttpsWhenNotPrivate) {
      if (protocol !== 'https:' && !(allowPrivate && protocol === 'http:')) {
        return { ok: false, reason: 'Only HTTPS webhook endpoints are allowed' };
      }
    } else if (protocol !== 'https:' && protocol !== 'http:') {
      return { ok: false, reason: 'URL must use http or https' };
    }
    const hostname = parsed.hostname.toLowerCase();
    if (!hostname) return { ok: false, reason: 'URL hostname is required' };
    if (OutboundSafeHttp.isBlockedOutboundHost(hostname, allowPrivate)) {
      return { ok: false, reason: `Blocked private or metadata host: ${hostname}` };
    }
    return { ok: true, url: parsed };
  }

  static async validateOutboundUrl(
    rawUrl: string,
    options: OutboundUrlValidationOptions = {},
  ): Promise<OutboundUrlValidationResult> {
    const sync = OutboundSafeHttp.validateOutboundUrlSync(rawUrl, options);
    if (!sync.ok) return sync;
    const allowPrivate = Boolean(options.allowPrivate);
    const host = sync.url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (isIP(host) || host.includes(':')) return sync;
    const resolveFn = options.lookupFn ?? ((h, opts) => dnsLookup(h, opts));
    try {
      const resolved = await resolveFn(host, { all: true });
      if (!resolved.length) return { ok: false, reason: `Could not resolve hostname: ${host}` };
      for (const entry of resolved) {
        if (OutboundSafeHttp.isBlockedOutboundHost(entry.address, allowPrivate)) {
          return { ok: false, reason: `Hostname ${host} resolved to blocked IP ${entry.address}` };
        }
      }
    } catch (err) {
      return { ok: false, reason: `DNS lookup failed for ${host}: ${err instanceof Error ? err.message : String(err)}` };
    }
    return sync;
  }

  static createPinnedSafeLookup(
    allowPrivate = false,
    lookupFn: OutboundLookupFn = (hostname, opts) => dnsLookup(hostname, opts),
  ) {
    return (
      hostname: string,
      options: LookupOptions | number | undefined,
      callback: (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void,
    ): void => {
      const wantsAll = typeof options === 'object' && options !== null && Boolean(options.all);
      const normalized = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
      if (OutboundSafeHttp.isBlockedOutboundHost(normalized, allowPrivate)) {
        callback(new Error(`Blocked private or metadata host: ${normalized}`), '');
        return;
      }
      const literalKind = isIP(normalized);
      if (literalKind === 4 || literalKind === 6) {
        if (wantsAll) callback(null, [{ address: normalized, family: literalKind }]);
        else callback(null, normalized, literalKind);
        return;
      }
      void lookupFn(normalized, { all: true })
        .then((entries) => {
          if (!entries.length) {
            callback(new Error(`Could not resolve hostname: ${normalized}`), '');
            return;
          }
          for (const entry of entries) {
            if (OutboundSafeHttp.isBlockedOutboundHost(entry.address, allowPrivate)) {
              callback(new Error(`Hostname ${normalized} resolved to blocked IP ${entry.address}`), '');
              return;
            }
          }
          if (wantsAll) callback(null, entries);
          else callback(null, entries[0]!.address, entries[0]!.family);
        })
        .catch((err: unknown) => callback(err instanceof Error ? err : new Error(String(err)), ''));
    };
  }

  static async readBoundedResponseText(
    response: Response,
    maxBytes = DEFAULT_MAX_RESPONSE_BYTES,
  ): Promise<string> {
    if (!response.body) return '';
    const limit = Math.max(0, maxBytes);
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        const remaining = limit - total;
        if (remaining <= 0) {
          await reader.cancel().catch(() => {});
          break;
        }
        if (value.byteLength >= remaining) {
          chunks.push(value.subarray(0, remaining));
          total += remaining;
          await reader.cancel().catch(() => {});
          break;
        }
        chunks.push(value);
        total += value.byteLength;
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks, total).toString('utf8');
  }

  static async safeOutboundRequest(
    rawUrl: string,
    options: SafeOutboundRequestOptions = {},
  ): Promise<SafeOutboundResponse> {
    const allowPrivate = Boolean(options.allowPrivate);
    const checked = OutboundSafeHttp.validateOutboundUrlSync(rawUrl, {
      allowPrivate,
      requireHttpsWhenNotPrivate: options.requireHttpsWhenNotPrivate,
    });
    if (!checked.ok) throw new Error(checked.reason);

    const parsed = checked.url;
    const timeoutMs = Math.max(1_000, Math.min(options.timeoutMs ?? 10_000, 60_000));
    const maxBytes = Math.max(1, options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES);
    const startedAt = Date.now();
    const pinnedLookup = OutboundSafeHttp.createPinnedSafeLookup(allowPrivate, options.lookupFn);
    const isHttps = parsed.protocol === 'https:';
    const transport = isHttps ? https : http;
    const rawHostname = parsed.hostname.replace(/^\[|\]$/g, '');

    const headers: Record<string, string> = { ...(options.headers ?? {}) };
    const bodyBuf = options.body !== undefined ? Buffer.from(options.body, 'utf8') : undefined;
    if (bodyBuf && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-length')) {
      headers['Content-Length'] = String(bodyBuf.byteLength);
    }

    return new Promise<SafeOutboundResponse>((resolve, reject) => {
      let settled = false;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn();
      };
      const req = transport.request(
        {
          protocol: parsed.protocol,
          hostname: rawHostname,
          port: parsed.port ? Number(parsed.port) : undefined,
          path: `${parsed.pathname}${parsed.search}`,
          method: options.method ?? 'POST',
          headers,
          agent: false,
          lookup: pinnedLookup as never,
          ...(isHttps ? { servername: rawHostname } : {}),
        },
        (res) => {
          const chunks: Buffer[] = [];
          let totalBytes = 0;
          res.on('data', (chunk: Buffer | string) => {
            if (settled) return;
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            const remaining = maxBytes - totalBytes;
            if (buf.byteLength >= remaining) {
              if (remaining > 0) {
                chunks.push(buf.subarray(0, remaining));
                totalBytes += remaining;
              }
              const truncated = buf.byteLength > remaining;
              res.destroy();
              finish(() =>
                resolve({
                  status: res.statusCode ?? 0,
                  ok: (res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300,
                  bodyText: Buffer.concat(chunks, totalBytes).toString('utf8'),
                  headers: res.headers,
                  latencyMs: Date.now() - startedAt,
                  truncated,
                }),
              );
              return;
            }
            chunks.push(buf);
            totalBytes += buf.byteLength;
          });
          res.on('end', () => {
            finish(() =>
              resolve({
                status: res.statusCode ?? 0,
                ok: (res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300,
                bodyText: Buffer.concat(chunks, totalBytes).toString('utf8'),
                headers: res.headers,
                latencyMs: Date.now() - startedAt,
                truncated: false,
              }),
            );
          });
          res.on('error', (err) => finish(() => reject(err)));
        },
      );
      const timer = setTimeout(() => req.destroy(new Error(`Request timed out after ${timeoutMs}ms`)), timeoutMs);
      req.on('error', (err) => finish(() => reject(err)));
      if (bodyBuf) req.write(bodyBuf);
      req.end();
    });
  }
}

export const isBlockedIpv4 = OutboundSafeHttp.isBlockedIpv4;
export const parseIpv6Hextets = OutboundSafeHttp.parseIpv6Hextets;
export const isBlockedIpv6 = OutboundSafeHttp.isBlockedIpv6;
export const isBlockedOutboundHost = OutboundSafeHttp.isBlockedOutboundHost;
export const validateOutboundUrlSync = OutboundSafeHttp.validateOutboundUrlSync;
export const validateOutboundUrl = OutboundSafeHttp.validateOutboundUrl;
export const createPinnedSafeLookup = OutboundSafeHttp.createPinnedSafeLookup;
export const readBoundedResponseText = OutboundSafeHttp.readBoundedResponseText;
export const safeOutboundRequest = OutboundSafeHttp.safeOutboundRequest;
