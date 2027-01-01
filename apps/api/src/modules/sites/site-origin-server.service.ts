import http, { type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { BeforeApplicationShutdown, Injectable } from '@nestjs/common';
import express, { type Express, type NextFunction, type Request, type Response, type Router } from 'express';
import { AppConfigService } from '../../config/app-config.service.js';
import { SiteGatewayService } from './site-gateway.service.js';

@Injectable()
export class SiteOriginServerService implements BeforeApplicationShutdown {
  private dedicatedServer: HttpServer | null = null;

  constructor(
    private readonly config: AppConfigService,
    private readonly gatewayService: SiteGatewayService,
  ) {}

  buildIsolatedRouter(options: { pathPrefix: string }): Router {
    const router = express.Router();
    router.use((req: Request, res: Response, next: NextFunction) => {
      res.setHeader('X-Frame-Options', 'DENY');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
      res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
      res.setHeader('Content-Security-Policy', "frame-ancestors 'none'; object-src 'none'; base-uri 'self'");
      const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0]?.trim().toLowerCase();
      if (req.secure || proto === 'https') {
        res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
      }
      next();
    });
    router.use(express.json({ limit: '512kb' }));

    router.get('/_bub/exchange', (req: Request, res: Response) => {
      void this.gatewayService.handleTicketExchange(req, res, options).catch((err) => {
        if (!res.headersSent) {
          res.status(500).json({ ok: false, error: err instanceof Error ? err.message : 'Internal error' });
        }
      });
    });

    const handleSlug = (req: Request, res: Response) => {
      const slug = String(req.params.slug ?? '');
      const rawParam = (req.params as Record<string, string | string[] | undefined>).path;
      const rawRelPath = Array.isArray(rawParam) ? rawParam.join('/') : (rawParam ?? '');
      const pathname = req.path || '';
      const hasTrailingSlash = pathname.endsWith('/');
      void this.gatewayService
        .handleSiteRequest(req, res, {
          slug,
          rawRelPath,
          pathPrefix: options.pathPrefix,
          hasTrailingSlash,
        })
        .catch((err) => {
          if (!res.headersSent) {
            res.status(500).json({ ok: false, error: err instanceof Error ? err.message : 'Internal error' });
          }
        });
    };

    router.all('/:slug', handleSlug);
    router.all('/:slug/*path', handleSlug);

    return router;
  }

  buildDedicatedApp(): Express {
    const app = express();
    app.disable('x-powered-by');
    app.set('trust proxy', 1);
    app.use(this.buildIsolatedRouter({ pathPrefix: '' }));
    app.use((_req: Request, res: Response) => {
      res.status(404).json({ ok: false, code: 'NOT_FOUND', error: 'Site resource not found' });
    });
    return app;
  }

  attachMainAppMiddleware(expressApp: Express): void {
    const hostRouter = this.buildIsolatedRouter({ pathPrefix: '' });
    const fallbackRouter = this.buildIsolatedRouter({ pathPrefix: '/__site' });

    const siteHost = this.extractDistinctSiteHost();
    if (siteHost) {
      expressApp.use((req: Request, res: Response, next: NextFunction) => {
        const reqHost = String(req.headers.host || '').trim().toLowerCase();
        if (reqHost === siteHost) {
          hostRouter(req, res, () => {
            if (!res.headersSent) {
              res.status(404).json({ ok: false, code: 'NOT_FOUND', error: 'Site resource not found' });
            }
          });
          return;
        }
        next();
      });
    }

    expressApp.use('/__site', fallbackRouter);
  }

  async startDedicatedServerIfConfigured(): Promise<{ port: number; origin: string } | null> {
    const port = this.config.sitePort;
    if (!port) return null;
    const started = await this.startDedicatedServer(port, this.config.bindHost || '0.0.0.0');
    console.log(
      `[Api] Isolated site gateway listening on http://${this.config.bindHost || '0.0.0.0'}:${started.port} (origin=${this.config.siteOrigin ?? started.origin})`,
    );
    return started;
  }

  async startDedicatedServer(
    port: number,
    host = '127.0.0.1',
  ): Promise<{ server: HttpServer; port: number; origin: string }> {
    await this.closeDedicatedServer();
    const siteApp = this.buildDedicatedApp();
    const server = http.createServer(siteApp);
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.off('error', reject);
        resolve();
      });
    });
    this.dedicatedServer = server;
    const addr = server.address() as AddressInfo;
    const resolvedPort = addr?.port ?? port;
    const resolvedHost = host === '0.0.0.0' ? '127.0.0.1' : host;
    return {
      server,
      port: resolvedPort,
      origin: `http://${resolvedHost}:${resolvedPort}`,
    };
  }

  async closeDedicatedServer(): Promise<void> {
    const server = this.dedicatedServer;
    if (!server) return;
    this.dedicatedServer = null;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }

  async beforeApplicationShutdown(): Promise<void> {
    await this.closeDedicatedServer();
  }

  private extractDistinctSiteHost(): string | null {
    const siteOrigin = this.config.siteOrigin;
    if (!siteOrigin) return null;
    try {
      const siteUrl = new URL(siteOrigin);
      const mainUrl = new URL(this.config.betterAuthBaseUrl);
      if (siteUrl.origin === mainUrl.origin) return null;
      return siteUrl.host.toLowerCase();
    } catch {
      return null;
    }
  }
}
