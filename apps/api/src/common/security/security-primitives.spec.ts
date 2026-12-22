import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { RateLimitMiddleware } from '../middleware/rate-limit.middleware.js';
import { AttachmentUrlPolicy, isSafeAttachmentUrl } from './attachment-url.policy.js';
import { safeTokenEquals } from './crypto.util.js';
import {
  DEFAULT_MAX_RESPONSE_BYTES,
  isBlockedOutboundHost,
  readBoundedResponseText,
  safeOutboundRequest,
  validateOutboundUrl,
} from './outbound-safe-http.js';
import {
  applySecurityHeaders,
  buildSpaCsp,
  DEFAULT_SPA_CSP,
  extractAssetOriginsFromHtml,
} from './security-headers.js';

describe('safeTokenEquals', () => {
  it('matches identical non-empty strings and rejects mismatched, empty, or different-length strings', () => {
    expect(safeTokenEquals('secret-token-123', 'secret-token-123')).toBe(true);
    expect(safeTokenEquals('secret-token-123', 'secret-token-124')).toBe(false);
    expect(safeTokenEquals('short', 'much-longer-token')).toBe(false);
    expect(safeTokenEquals('', '')).toBe(false);
    expect(safeTokenEquals(null, 'a')).toBe(false);
    expect(safeTokenEquals('a', undefined)).toBe(false);
  });
});

describe('outbound-safe-http unified SSRF & TOCTOU protection', () => {
  let server: Server;
  let port = 0;

  beforeAll(async () => {
    server = createServer((req, res) => {
      if (req.url === '/redirect') {
        res.statusCode = 302;
        res.setHeader('Location', 'http://169.254.169.254/latest/meta-data/');
        res.end();
        return;
      }
      if (req.url === '/huge') {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'text/plain');
        res.end('A'.repeat(200_000));
        return;
      }
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        port = (server.address() as AddressInfo).port;
        resolve();
      });
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('blocks private IPv4, CGNAT, 198.18/15, reserved, cloud metadata, IPv6 ULA/link-local/IMDSv2, and hex IPv6-mapped IPv4', () => {
    const alwaysBlocked = [
      '169.254.169.254',
      '100.100.100.200',
      'fd00:ec2::254',
      'fd00:0ec2:0000:0000:0000:0000:0000:0254',
      'fe80::1',
      'fe80::1%eth0',
      '::ffff:169.254.169.254',
      '::ffff:a9fe:a9fe',
      '::ffff:100.100.100.200',
      'metadata.google.internal',
      'foo.metadata.google.internal',
      'metadata.goog',
      'metadata',
    ];
    for (const host of alwaysBlocked) {
      expect(isBlockedOutboundHost(host, false), `${host} (strict)`).toBe(true);
      expect(isBlockedOutboundHost(host, true), `${host} (allowPrivate)`).toBe(true);
    }

    const privateBlocked = [
      '0.0.0.0',
      '10.0.0.1',
      '100.64.0.1',
      '100.127.255.254',
      '127.0.0.1',
      '172.16.0.1',
      '192.168.1.1',
      '198.18.0.1',
      '198.19.255.254',
      '224.0.0.1',
      '240.0.0.1',
      '::1',
      '::',
      'fc00::1',
      'fd12:3456::1',
      '::ffff:127.0.0.1',
      '::ffff:7f00:0001',
      '0:0:0:0:0:ffff:7f00:0001',
      '64:ff9b::127.0.0.1',
      'localhost',
      'sub.localhost',
      'printer.local',
      'api.internal',
      'router.home.arpa',
    ];
    for (const host of privateBlocked) {
      expect(isBlockedOutboundHost(host, false), `${host} should be blocked`).toBe(true);
    }

    expect(isBlockedOutboundHost('93.184.216.34', false)).toBe(false);
    expect(isBlockedOutboundHost('2606:2800:220:1:248:1893:25c8:1946', false)).toBe(false);
    expect(isBlockedOutboundHost('hooks.example.com', false)).toBe(false);
  });

  it('prevents DNS rebinding TOCTOU by validating resolved IPs at socket connect time', async () => {
    const rebindingLookup = vi.fn(async () => [{ address: '127.0.0.1', family: 4 }]);
    await expect(
      safeOutboundRequest(`http://rebind.example.test:${port}/`, {
        method: 'GET',
        allowPrivate: false,
        requireHttpsWhenNotPrivate: false,
        lookupFn: rebindingLookup,
      }),
    ).rejects.toThrow('resolved to blocked IP');
    expect(rebindingLookup).toHaveBeenCalledTimes(1);

    const validated = await validateOutboundUrl('https://rebind.example.test/hook', {
      allowPrivate: false,
      requireHttpsWhenNotPrivate: true,
      lookupFn: async () => [{ address: '::ffff:7f00:0001', family: 6 }],
    });
    expect(validated.ok).toBe(false);
  });

  it('does not follow HTTP redirects and bounds response body size to 64KB', async () => {
    const redirectRes = await safeOutboundRequest(`http://127.0.0.1:${port}/redirect`, {
      method: 'GET',
      allowPrivate: true,
      requireHttpsWhenNotPrivate: false,
    });
    expect(redirectRes.status).toBe(302);
    expect(redirectRes.ok).toBe(false);

    const hugeRes = await safeOutboundRequest(`http://127.0.0.1:${port}/huge`, {
      method: 'GET',
      allowPrivate: true,
      requireHttpsWhenNotPrivate: false,
    });
    expect(hugeRes.status).toBe(200);
    expect(Buffer.byteLength(hugeRes.bodyText, 'utf8')).toBe(DEFAULT_MAX_RESPONSE_BYTES);
    expect(hugeRes.truncated).toBe(true);
  });

  it('readBoundedResponseText cancels oversized Web Response streams at maxBytes', async () => {
    let cancelled = false;
    let produced = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        produced += 1;
        controller.enqueue(new Uint8Array(16_384).fill(65));
        if (produced >= 20) controller.close();
      },
      cancel() {
        cancelled = true;
      },
    });
    const text = await readBoundedResponseText(new Response(stream), 32_768);
    expect(text.length).toBe(32_768);
    expect(cancelled).toBe(true);
    expect(produced).toBeLessThan(10);
  });
});

describe('AttachmentUrlPolicy & isSafeAttachmentUrl', () => {
  it('allows /api/uploads/, trusted https origins, and dev loopback uploads while rejecting untrusted third-party https and dangerous schemes', () => {
    const trusted = ['https://cdn.marktion.cn', 'https://chat.example.com'];
    expect(isSafeAttachmentUrl('/api/uploads/abc-photo.png', { allowLocalHttp: false, trustedOrigins: trusted })).toBe(true);
    expect(isSafeAttachmentUrl('https://cdn.marktion.cn/org/file.png', { allowLocalHttp: false, trustedOrigins: trusted })).toBe(true);
    expect(isSafeAttachmentUrl('https://chat.example.com/api/uploads/a.png', { allowLocalHttp: false, trustedOrigins: trusted })).toBe(true);
    expect(isSafeAttachmentUrl('https://evil.example.com/file.png', { allowLocalHttp: false, trustedOrigins: trusted })).toBe(false);
    expect(isSafeAttachmentUrl('https://cdn.example.com/file.png', false)).toBe(false);

    // Local http only in non-prod for /api/uploads/ or trusted loopback origin
    expect(isSafeAttachmentUrl('http://127.0.0.1:4000/api/uploads/file.png', { allowLocalHttp: true })).toBe(true);
    expect(isSafeAttachmentUrl('http://localhost:4000/api/uploads/file.png', { allowLocalHttp: true })).toBe(true);
    expect(isSafeAttachmentUrl('http://127.0.0.1:4000/other.png', { allowLocalHttp: true })).toBe(false);
    expect(isSafeAttachmentUrl('http://127.0.0.1:4000/other.png', { allowLocalHttp: true, trustedOrigins: ['http://127.0.0.1:4000'] })).toBe(true);
    expect(isSafeAttachmentUrl('http://127.0.0.1:4000/api/uploads/file.png', { allowLocalHttp: false })).toBe(false);
    expect(isSafeAttachmentUrl('http://example.com/api/uploads/file.png', { allowLocalHttp: true })).toBe(false);
    // Explicitly trusted LAN HTTP origins work in non-prod and are rejected in prod or when untrusted
    expect(
      isSafeAttachmentUrl('http://10.37.112.91:4000/api/static/open/inst-1/out/index.html', {
        allowLocalHttp: true,
        trustedOrigins: ['http://10.37.112.91:4000', 'http://10.37.112.91:4001'],
      }),
    ).toBe(true);
    expect(
      isSafeAttachmentUrl('http://10.37.112.91:4000/api/static/open/inst-1/out/index.html', {
        allowLocalHttp: false,
        trustedOrigins: ['http://10.37.112.91:4000'],
      }),
    ).toBe(false);
    expect(
      isSafeAttachmentUrl('http://10.37.112.91:4000/api/static/open/inst-1/out/index.html', {
        allowLocalHttp: true,
        trustedOrigins: [],
      }),
    ).toBe(false);

    const policy = new AttachmentUrlPolicy({
      isProduction: true,
      trustedAttachmentOrigins: ['https://cdn.marktion.cn', 'https://chat.example.com'],
    } as never);
    expect(policy.isSafe('/api/uploads/abc-photo.png')).toBe(true);
    expect(policy.isSafe('https://cdn.marktion.cn/organization/org-1/a.png')).toBe(true);
    expect(() =>
      policy.assertAllSafe([{ url: 'https://untrusted-third-party.example.net/x.png' }]),
    ).toThrow(/Invalid attachment URL/);

    for (const bad of [
      'https://untrusted.example.com/tracker.png',
      'data:image/svg+xml,<svg onload=alert(1)>',
      'javascript:alert(1)',
      'vbscript:msgbox(1)',
      'file:///etc/passwd',
      '//evil.example.com/x.png',
      '/api/uploads/../secrets.txt',
      '/other/path.png',
      'http://127.0.0.1:4000/api/uploads/file.png',
    ]) {
      expect(policy.isSafe(bad), `Expected ${bad} to be rejected`).toBe(false);
    }
  });
});

describe('applySecurityHeaders', () => {
  it('sets security headers + HSTS on HTTPS and skips SPA CSP on /api/uploads/*', () => {
    const headers = new Map<string, string>();
    const res = {
      setHeader: (k: string, v: string) => headers.set(k.toLowerCase(), String(v)),
      getHeader: (k: string) => headers.get(k.toLowerCase()),
    };

    applySecurityHeaders(
      {
        path: '/api/bootstrap',
        originalUrl: '/api/bootstrap',
        url: '/api/bootstrap',
        secure: false,
        headers: { 'x-forwarded-proto': 'https' },
      },
      res as never,
    );

    expect(headers.get('x-content-type-options')).toBe('nosniff');
    expect(headers.get('x-frame-options')).toBe('DENY');
    expect(headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin');
    expect(headers.get('permissions-policy')).toBe('camera=(), microphone=(), geolocation=()');
    expect(headers.get('strict-transport-security')).toBe('max-age=31536000; includeSubDomains');
    expect(headers.get('content-security-policy')).toBe(DEFAULT_SPA_CSP);

    const uploadHeaders = new Map<string, string>();
    applySecurityHeaders(
      {
        path: '/api/uploads/test.svg',
        originalUrl: '/api/uploads/test.svg',
        url: '/api/uploads/test.svg',
        secure: false,
        headers: {},
      },
      {
        setHeader: (k: string, v: string) => uploadHeaders.set(k.toLowerCase(), String(v)),
        getHeader: (k: string) => uploadHeaders.get(k.toLowerCase()),
      } as never,
    );
    expect(uploadHeaders.get('content-security-policy')).toBeUndefined();
  });

  it('extractAssetOriginsFromHtml extracts deduplicated https CDN origins and ignores non-https URLs', () => {
    const html = `<!doctype html>
      <html>
        <head>
          <link rel="icon" href="/favicon.svg" />
          <link rel="stylesheet" crossorigin href="https://cdn.marktion.cn/bubai/public/web/assets/index-abc.css">
          <link rel="modulepreload" href='https://cdn.marktion.cn/bubai/public/web/assets/vendor-123.js'>
          <link rel="stylesheet" href="https://fonts.example.com/css2?family=Inter">
          <link rel="stylesheet" href="http://insecure.example.com/app.css">
          <link rel="icon" href="data:image/svg+xml,<svg></svg>">
          <script src="//protocol-relative.example.com/evil.js"></script>
          <script src="javascript:alert(1)"></script>
        </head>
        <body>
          <script type="module" crossorigin src="https://cdn.marktion.cn/bubai/public/web/assets/index-abc.js"></script>
          <script src="/assets/local.js"></script>
        </body>
      </html>`;

    expect(extractAssetOriginsFromHtml(html)).toEqual([
      'https://cdn.marktion.cn',
      'https://fonts.example.com',
    ]);
  });

  it('buildSpaCsp allows https CDN origins and tightens connect-src in production while keeping dev origins in non-production', () => {
    const prodCsp = buildSpaCsp({
      isProduction: true,
      extraAssetOrigins: [
        'https://cdn.marktion.cn/bubai/public/web/',
        'https://cdn.marktion.cn/other/path',
        'http://insecure.example.com/assets/',
        'javascript:alert(1)',
        '',
        null,
      ],
    });
    expect(prodCsp).toContain("script-src 'self' https://cdn.marktion.cn;");
    expect(prodCsp).toContain("style-src 'self' 'unsafe-inline' https://cdn.marktion.cn;");
    expect(prodCsp).toContain("font-src 'self' data: https://cdn.marktion.cn;");
    expect(prodCsp).toContain("connect-src 'self' https: wss:;");
    expect(prodCsp).not.toContain(' ws:');
    expect(prodCsp).not.toContain('http://localhost');
    expect(prodCsp).not.toContain('http://127.0.0.1');
    expect(prodCsp).not.toContain('insecure.example.com');

    const devCsp = buildSpaCsp({
      isProduction: false,
      extraAssetOrigins: ['https://cdn.marktion.cn/bubai/public/web/'],
      extraFrameOrigins: ['http://10.37.112.91:4001', 'http://127.0.0.1:4001', 'https://static.bubai.app'],
    });
    expect(devCsp).toContain("script-src 'self' https://cdn.marktion.cn;");
    expect(devCsp).toContain("style-src 'self' 'unsafe-inline' https://cdn.marktion.cn;");
    expect(devCsp).toContain("font-src 'self' data: https://cdn.marktion.cn;");
    expect(devCsp).toContain(
      "connect-src 'self' https: wss: ws: http://127.0.0.1:* http://localhost:*;",
    );
    expect(devCsp).toContain(
      "frame-src 'self' http://10.37.112.91:4001 http://127.0.0.1:4001 https://static.bubai.app;",
    );

    const prodFrameCsp = buildSpaCsp({
      isProduction: true,
      extraFrameOrigins: ['http://10.37.112.91:4001', 'http://127.0.0.1:4001', 'https://static.bubai.app'],
    });
    expect(prodFrameCsp).toContain("frame-src 'self' https://static.bubai.app;");
    expect(prodFrameCsp).not.toContain('http://10.37.112.91:4001');
    expect(prodFrameCsp).not.toContain('http://127.0.0.1:4001');

    const prodHeaders = new Map<string, string>();
    applySecurityHeaders(
      {
        path: '/',
        originalUrl: '/',
        url: '/',
        secure: false,
        headers: {},
      },
      {
        setHeader: (k: string, v: string) => prodHeaders.set(k.toLowerCase(), String(v)),
        getHeader: (k: string) => prodHeaders.get(k.toLowerCase()),
      } as never,
      { isProduction: true, extraAssetOrigins: ['https://cdn.marktion.cn/bubai/public/web/'] },
    );
    expect(prodHeaders.get('strict-transport-security')).toBe(
      'max-age=31536000; includeSubDomains',
    );
    expect(prodHeaders.get('content-security-policy')).toBe(prodCsp);
  });
});

describe('RateLimitMiddleware', () => {
  it('enforces auth POST rate limit and general API rate limit with Retry-After and X-RateLimit headers', () => {
    let now = 1_000_000;
    const limiter = new RateLimitMiddleware(undefined, {
      windowMs: 60_000,
      authMax: 2,
      apiMax: 3,
      now: () => now,
    });

    const invoke = (
      method: string,
      url: string,
      ip = '203.0.113.10',
      reqHeaders: Record<string, string> = {},
    ) => {
      const headers: Record<string, string> = {};
      let statusCode = 200;
      let body: unknown;
      let nextCalled = false;
      limiter.use(
        {
          method,
          originalUrl: url,
          url,
          path: url,
          ip,
          headers: reqHeaders,
          socket: { remoteAddress: ip },
        } as never,
        {
          setHeader: (k: string, v: string) => {
            headers[k] = String(v);
          },
          status: (code: number) => {
            statusCode = code;
            return {
              json: (payload: unknown) => {
                body = payload;
              },
            };
          },
        } as never,
        () => {
          nextCalled = true;
        },
      );
      return { headers, statusCode, body, nextCalled };
    };

    try {
      const a1 = invoke('POST', '/api/auth/sign-in/email');
      expect(a1.nextCalled).toBe(true);
      expect(a1.headers['X-RateLimit-Limit']).toBe('2');
      expect(a1.headers['X-RateLimit-Remaining']).toBe('1');

      const a2 = invoke('POST', '/api/auth/email-otp/send-verification-otp');
      expect(a2.nextCalled).toBe(true);
      expect(a2.headers['X-RateLimit-Remaining']).toBe('0');

      const a3 = invoke('POST', '/api/auth/forget-password', '203.0.113.10', {
        'x-bubai-locale': 'zh-CN',
      });
      expect(a3.nextCalled).toBe(false);
      expect(a3.statusCode).toBe(429);
      expect(Number(a3.headers['Retry-After'])).toBeGreaterThanOrEqual(1);
      expect(a3.body).toEqual({
        statusCode: 429,
        code: 'AUTH_RATE_LIMITED',
        error: '登录或验证尝试过于频繁，请稍后再试。',
        message: '登录或验证尝试过于频繁，请稍后再试。',
      });

      // General API bucket is independent of auth bucket
      expect(invoke('GET', '/api/channels').nextCalled).toBe(true);
      expect(invoke('GET', '/api/channels').nextCalled).toBe(true);
      expect(invoke('GET', '/api/channels').nextCalled).toBe(true);
      const apiLimited = invoke('GET', '/api/channels', '203.0.113.10', {
        'accept-language': 'ja,en;q=0.8',
      });
      expect(apiLimited.nextCalled).toBe(false);
      expect(apiLimited.statusCode).toBe(429);
      expect(apiLimited.headers['X-RateLimit-Limit']).toBe('3');
      expect(apiLimited.body).toEqual({
        statusCode: 429,
        code: 'RATE_LIMITED',
        error: 'リクエストが多すぎます。しばらく待ってからもう一度お試しください。',
        message: 'リクエストが多すぎます。しばらく待ってからもう一度お試しください。',
      });

      // Account-dimension bucket on /api/* catches token/cookie reuse across rotating IPs
      expect(
        invoke('GET', '/api/channels', '198.51.100.1', { authorization: 'Bearer tok-acct-1' }).nextCalled,
      ).toBe(true);
      expect(
        invoke('GET', '/api/channels', '198.51.100.2', { authorization: 'Bearer tok-acct-1' }).nextCalled,
      ).toBe(true);
      expect(
        invoke('GET', '/api/channels', '198.51.100.3', { authorization: 'Bearer tok-acct-1' }).nextCalled,
      ).toBe(true);
      const acctLimited = invoke('GET', '/api/channels', '198.51.100.4', {
        authorization: 'Bearer tok-acct-1',
      });
      expect(acctLimited.nextCalled).toBe(false);
      expect(acctLimited.statusCode).toBe(429);

      // Session cookie account bucket also catches rotating IPs
      expect(
        invoke('GET', '/api/channels', '198.51.100.11', { cookie: 'better-auth.session_token=sess-xyz' }).nextCalled,
      ).toBe(true);
      expect(
        invoke('GET', '/api/channels', '198.51.100.12', { cookie: 'better-auth.session_token=sess-xyz' }).nextCalled,
      ).toBe(true);
      expect(
        invoke('GET', '/api/channels', '198.51.100.13', { cookie: 'better-auth.session_token=sess-xyz' }).nextCalled,
      ).toBe(true);
      expect(
        invoke('GET', '/api/channels', '198.51.100.14', { cookie: 'better-auth.session_token=sess-xyz' }).statusCode,
      ).toBe(429);

      // Account-dimension auth email bucket normalizes email case & whitespace
      expect(limiter.consumeAccountAuth('Alice@Example.com').allowed).toBe(true);
      expect(limiter.consumeAccountAuth(' alice@example.com ').allowed).toBe(true);
      expect(limiter.consumeAccountAuth('ALICE@EXAMPLE.COM').allowed).toBe(false);

      // Window slides forward and allows again
      now += 61_000;
      expect(invoke('POST', '/api/auth/sign-in/email').nextCalled).toBe(true);
      expect(limiter.consumeAccountAuth('alice@example.com').allowed).toBe(true);

      // Web password-reset & verification-email routes also hit the auth IP bucket
      for (const [idx, route] of [
        '/api/auth/request-password-reset',
        '/api/auth/reset-password',
        '/api/auth/send-verification-email',
      ].entries()) {
        const ip = `203.0.113.${50 + idx}`;
        expect(RateLimitMiddleware.isAuthSensitivePostPath(route)).toBe(true);
        expect(invoke('POST', route, ip).nextCalled).toBe(true);
        expect(invoke('POST', route, ip).nextCalled).toBe(true);
        const throttled = invoke('POST', route, ip, { 'x-bubai-locale': 'en' });
        expect(throttled.nextCalled).toBe(false);
        expect(throttled.statusCode).toBe(429);
        expect(throttled.body).toMatchObject({ statusCode: 429, code: 'AUTH_RATE_LIMITED' });
      }
    } finally {
      limiter.onModuleDestroy();
    }
  });

  it('isolates authBuckets from apiBuckets and fails closed without evicting unexpired active auth buckets when capacity is reached', () => {
    let now = 2_000_000;
    const limiter = new RateLimitMiddleware(undefined, {
      windowMs: 60_000,
      authMax: 2,
      apiMax: 3,
      maxTrackedKeys: 3,
      now: () => now,
    });

    const invoke = (method: string, url: string, ip: string) => {
      const headers: Record<string, string> = {};
      let statusCode = 200;
      let body: unknown;
      let nextCalled = false;
      limiter.use(
        { method, originalUrl: url, url, path: url, ip, headers: { 'x-bubai-locale': 'en' }, socket: { remoteAddress: ip } } as never,
        {
          setHeader: (k: string, v: string) => { headers[k] = String(v); },
          status: (code: number) => {
            statusCode = code;
            return { json: (payload: unknown) => { body = payload; } };
          },
        } as never,
        () => { nextCalled = true; },
      );
      return { headers, statusCode, body, nextCalled };
    };

    try {
      // 1. Fill apiBuckets completely with general API traffic -> MUST NOT affect authBuckets
      expect(invoke('GET', '/api/channels', '198.51.100.1').nextCalled).toBe(true);
      expect(invoke('GET', '/api/channels', '198.51.100.2').nextCalled).toBe(true);
      expect(invoke('GET', '/api/channels', '198.51.100.3').nextCalled).toBe(true);
      const apiOverflow = invoke('GET', '/api/channels', '198.51.100.4');
      expect(apiOverflow.nextCalled).toBe(false);
      expect(apiOverflow.statusCode).toBe(429);
      expect(apiOverflow.body).toMatchObject({ statusCode: 429, code: 'RATE_LIMITED' });

      // 2. authBuckets is physically isolated and starts with full capacity: exhaust victim@example.com
      expect(limiter.consumeAccountAuth('victim@example.com').allowed).toBe(true);
      expect(limiter.consumeAccountAuth('victim@example.com').allowed).toBe(true);
      expect(limiter.consumeAccountAuth('victim@example.com').allowed).toBe(false);

      // 3. Fill remaining 2 authBuckets slots with random emails/IPs, then spray more random keys
      expect(limiter.consumeAccountAuth('rand-1@example.com').allowed).toBe(true);
      expect(invoke('POST', '/api/auth/sign-in/email', '203.0.113.1').nextCalled).toBe(true);

      // Now authBuckets has 3 unexpired active keys (at maxTrackedKeys=3)
      // New random email and new IP MUST fail-closed (429), never evicting victim@example.com
      const overflowEmail = limiter.consumeAccountAuth('rand-overflow@example.com');
      expect(overflowEmail.allowed).toBe(false);
      expect(overflowEmail.remaining).toBe(0);
      expect(overflowEmail.retryAfterSec).toBeGreaterThanOrEqual(1);

      const overflowIp = invoke('POST', '/api/auth/sign-in/email', '203.0.113.99');
      expect(overflowIp.nextCalled).toBe(false);
      expect(overflowIp.statusCode).toBe(429);
      expect(overflowIp.body).toMatchObject({ statusCode: 429, code: 'AUTH_RATE_LIMITED' });

      // victim@example.com was NOT evicted and remains rate-limited
      expect(limiter.consumeAccountAuth('victim@example.com').allowed).toBe(false);

      // 4. After window expires, pruning frees capacity and new keys succeed again
      now += 61_000;
      expect(limiter.consumeAccountAuth('rand-overflow@example.com').allowed).toBe(true);
      expect(limiter.consumeAccountAuth('victim@example.com').allowed).toBe(true);
    } finally {
      limiter.onModuleDestroy();
    }
  });
});
