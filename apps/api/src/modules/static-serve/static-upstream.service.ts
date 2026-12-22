import { createHmac } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { Injectable } from '@nestjs/common';
import type { Request, Response } from 'express';
import { OutboundSafeHttp } from '../../common/security/outbound-safe-http.js';
import { AppConfigService } from '../../config/app-config.service.js';
import type { NormalizedStaticServeConfig } from '../agents/policies/static-serve-config.policy.js';
import { SafeOutboundHttpService } from '../workshop/safe-http.service.js';
import { SecretVaultService } from '../workshop/secret-vault.service.js';
import { StaticEmbedEscapePolicy } from './static-embed-escape.policy.js';

export interface UpstreamProxyResult {
  status: number;
  bytes: number;
  code?: string;
}

@Injectable()
export class StaticUpstreamService {
  constructor(
    private readonly config: AppConfigService,
    private readonly safeHttp: SafeOutboundHttpService,
    private readonly vault: SecretVaultService,
  ) {}

  async proxyRequest(params: {
    req: Request;
    res: Response;
    installationId: string;
    relPath: string;
    normalizedConfig: NormalizedStaticServeConfig;
    applySecurityHeaders: (contentType?: string) => void;
  }): Promise<UpstreamProxyResult> {
    const { req, res, installationId, relPath, normalizedConfig, applySecurityHeaders } = params;
    const baseUrl = normalizedConfig.upstream?.baseUrl?.trim();
    if (!baseUrl) {
      res.status(502).json({ ok: false, code: 'UPSTREAM_NOT_CONFIGURED', error: 'Upstream URL is not configured' });
      return { status: 502, bytes: 0, code: 'UPSTREAM_NOT_CONFIGURED' };
    }

    const targetUrl = this.joinUpstreamPath(baseUrl, relPath);
    if (!targetUrl) {
      res.status(400).json({ ok: false, code: 'INVALID_PATH', error: 'Invalid upstream path' });
      return { status: 400, bytes: 0, code: 'INVALID_PATH' };
    }

    const allowPrivate = this.config.workshopAllowPrivateWebhooks;
    const checked = await this.safeHttp.validateUrl(targetUrl, allowPrivate);
    if (!checked.ok) {
      res.status(502).json({ ok: false, code: 'UPSTREAM_URL_BLOCKED', error: checked.reason });
      return { status: 502, bytes: 0, code: 'UPSTREAM_URL_BLOCKED' };
    }

    const parsed = checked.url;
    const method = req.method === 'HEAD' ? 'HEAD' : 'GET';
    const embed = StaticEmbedEscapePolicy.isEmbedRequested(req.query?.embed);
    const hasRange = typeof req.headers.range === 'string' && req.headers.range.trim().length > 0;
    const headers: Record<string, string> = {};
    if (hasRange && typeof req.headers.range === 'string') {
      headers.Range = req.headers.range.trim();
    }
    if (typeof req.headers['if-none-match'] === 'string' && req.headers['if-none-match'].trim()) {
      const normalizedEtag = StaticEmbedEscapePolicy.normalizeIfNoneMatchForEmbed(
        req.headers['if-none-match'].trim(),
        embed,
      );
      if (normalizedEtag) headers['If-None-Match'] = normalizedEtag;
    }

    const authType = normalizedConfig.upstream?.authType ?? 'none';
    if (authType === 'bearer') {
      const token = await this.vault.getSecret(installationId, 'upstreamToken');
      if (token) headers.Authorization = `Bearer ${token}`;
    } else if (authType === 'hmac') {
      const secret = await this.vault.getSecret(installationId, 'upstreamSigningSecret');
      if (secret) {
        const ts = String(Math.floor(Date.now() / 1000));
        const sig = createHmac('sha256', secret)
          .update(`${ts}.${method}.${parsed.pathname}`)
          .digest('hex');
        headers['X-Bub-Timestamp'] = ts;
        headers['X-Bub-Signature-256'] = `sha256=${sig}`;
      }
    }

    const maxBytes = normalizedConfig.limits.maxFileSizeBytes;
    const isHttps = parsed.protocol === 'https:';
    const transport = isHttps ? https : http;
    const rawHostname = parsed.hostname.replace(/^\[|\]$/g, '');
    const pinnedLookup = OutboundSafeHttp.createPinnedSafeLookup(allowPrivate);

    return await new Promise<UpstreamProxyResult>((resolve) => {
      let settled = false;
      let totalBytes = 0;
      const finish = (result: UpstreamProxyResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };

      const upstreamReq = transport.request(
        {
          protocol: parsed.protocol,
          hostname: rawHostname,
          port: parsed.port ? Number(parsed.port) : undefined,
          path: `${parsed.pathname}${parsed.search}`,
          method,
          headers,
          agent: false,
          lookup: pinnedLookup as never,
          ...(isHttps ? { servername: rawHostname } : {}),
        },
        (upstreamRes) => {
          const status = upstreamRes.statusCode ?? 502;
          if (status >= 300 && status < 400 && status !== 304) {
            upstreamRes.destroy();
            if (!res.headersSent) {
              res.status(502).json({
                ok: false,
                code: 'UPSTREAM_REDIRECT_FORBIDDEN',
                error: `Upstream returned disallowed redirect (${status})`,
              });
            }
            finish({ status: 502, bytes: 0, code: 'UPSTREAM_REDIRECT_FORBIDDEN' });
            return;
          }

          const declaredLength = Number(upstreamRes.headers['content-length']);
          if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
            upstreamRes.destroy();
            if (!res.headersSent) {
              res.status(413).json({
                ok: false,
                code: 'FILE_TOO_LARGE',
                error: 'Upstream file exceeds max file size limit',
              });
            }
            finish({ status: 413, bytes: 0, code: 'FILE_TOO_LARGE' });
            return;
          }

          const contentType =
            typeof upstreamRes.headers['content-type'] === 'string'
              ? upstreamRes.headers['content-type']
              : undefined;
          const injectEmbed = StaticEmbedEscapePolicy.shouldInject({
            embed,
            method,
            status,
            contentType,
            hasRange,
          });
          applySecurityHeaders(contentType);
          res.status(status);
          if (contentType) res.setHeader('Content-Type', contentType);
          for (const key of ['content-length', 'etag', 'last-modified', 'accept-ranges', 'content-range'] as const) {
            let val = upstreamRes.headers[key];
            if (typeof val !== 'string' || !val) continue;
            if (injectEmbed && key === 'content-length') {
              val = StaticEmbedEscapePolicy.adjustContentLength(val) ?? val;
            }
            if (injectEmbed && key === 'etag') {
              val = StaticEmbedEscapePolicy.adjustEtag(val) ?? val;
            }
            res.setHeader(key, val);
          }

          if (method === 'HEAD' || status === 304) {
            upstreamRes.resume();
            res.end();
            finish({ status, bytes: 0 });
            return;
          }

          upstreamRes.on('data', (chunk: Buffer) => {
            totalBytes += chunk.byteLength;
            if (totalBytes > maxBytes) {
              upstreamRes.destroy();
              res.destroy();
              finish({ status: 413, bytes: totalBytes, code: 'FILE_TOO_LARGE' });
              return;
            }
            if (!res.writableEnded) res.write(chunk);
          });
          upstreamRes.on('end', () => {
            if (injectEmbed && !res.writableEnded) {
              res.write(StaticEmbedEscapePolicy.SCRIPT_BUFFER);
              totalBytes += StaticEmbedEscapePolicy.SCRIPT_BUFFER.byteLength;
            }
            if (!res.writableEnded) res.end();
            finish({ status, bytes: totalBytes });
          });
          upstreamRes.on('error', () => {
            if (!res.writableEnded) res.destroy();
            finish({ status: 502, bytes: totalBytes, code: 'UPSTREAM_STREAM_ERROR' });
          });
        },
      );

      const timer = setTimeout(() => {
        upstreamReq.destroy(new Error('Upstream static request timed out'));
      }, 15_000);
      timer.unref?.();

      res.on('close', () => {
        if (!res.writableEnded) {
          upstreamReq.destroy();
          finish({ status: 499, bytes: totalBytes, code: 'CLIENT_CLOSED' });
        }
      });

      upstreamReq.on('error', (err) => {
        if (!res.headersSent) {
          res.status(502).json({
            ok: false,
            code: 'UPSTREAM_ERROR',
            error: err instanceof Error ? err.message : 'Upstream request failed',
          });
        }
        finish({ status: 502, bytes: totalBytes, code: 'UPSTREAM_ERROR' });
      });

      upstreamReq.end();
    });
  }

  private joinUpstreamPath(baseUrl: string, relPath: string): string | null {
    let base: URL;
    try {
      base = new URL(baseUrl);
    } catch {
      return null;
    }
    const cleanRel = relPath
      .split('/')
      .filter((seg) => seg.length > 0);
    for (const seg of cleanRel) {
      let decoded: string;
      try {
        decoded = decodeURIComponent(seg);
      } catch {
        return null;
      }
      if (decoded === '.' || decoded === '..' || decoded.includes('\\') || decoded.includes('\0')) {
        return null;
      }
    }
    const basePath = base.pathname.replace(/\/+$/, '');
    const suffix = cleanRel.length > 0 ? `/${cleanRel.map((s) => encodeURIComponent(decodeURIComponent(s))).join('/')}` : '/';
    base.pathname = `${basePath}${suffix}`;
    return base.toString();
  }
}
