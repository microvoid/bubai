import { Injectable, NestMiddleware } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import { RequestLocaleContext } from '../common/i18n/locale.util.js';
import { AuthService } from './auth.service.js';

@Injectable()
export class BetterAuthMiddleware implements NestMiddleware {
  constructor(private readonly authService: AuthService) {}

  async use(req: Request, res: Response, next: NextFunction): Promise<void> {
    if (req.method !== 'GET' && req.method !== 'POST') {
      next();
      return;
    }

    try {
      const protocol = (req.headers['x-forwarded-proto'] as string) || req.protocol || 'http';
      const host = req.headers.host || '127.0.0.1';
      const url = new URL(req.originalUrl || req.url, `${protocol}://${host}`);
      const headers = this.authService.toWebHeaders(req.headers);

      let body: Uint8Array | undefined;
      if (req.method === 'POST') {
        body = await this.readRawBody(req);
      }

      const webReq = new Request(url.toString(), {
        method: req.method,
        headers,
        body: body && body.byteLength > 0 ? Buffer.from(body) : undefined,
      });

      const webRes = await RequestLocaleContext.runWithRequestLocale(req, () => this.authService.auth.handler(webReq));
      if (req.method === 'POST') {
        this.authService.clearSessionCache();
      }
      res.status(webRes.status);

      const setCookies =
        typeof webRes.headers.getSetCookie === 'function' ? webRes.headers.getSetCookie() : [];
      for (const [key, value] of webRes.headers.entries()) {
        if (key.toLowerCase() === 'set-cookie') continue;
        res.setHeader(key, value);
      }
      if (setCookies.length > 0) {
        res.setHeader('set-cookie', setCookies);
      }

      const buf = Buffer.from(await webRes.arrayBuffer());
      res.end(buf);
    } catch (err) {
      next(err);
    }
  }

  private async readRawBody(req: Request): Promise<Uint8Array> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
    }
    return Buffer.concat(chunks);
  }
}
