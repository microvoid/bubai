import http, { type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { BeforeApplicationShutdown, Injectable, Optional } from '@nestjs/common';
import express, { type Express, type NextFunction, type Request, type Response, type Router } from 'express';
import { AppConfigService } from '../../config/app-config.service.js';
import { StaticBundleService } from './static-bundle.service.js';
import { StaticGatewayService } from './static-gateway.service.js';

@Injectable()
export class StaticOriginServerService implements BeforeApplicationShutdown {
  private dedicatedServer: HttpServer | null = null;

  constructor(
    private readonly config: AppConfigService,
    private readonly gatewayService: StaticGatewayService,
    @Optional() private readonly bundleService?: StaticBundleService,
  ) {}

  buildIsolatedRouter(options: { cookiePathPrefix: string; isolated: boolean }): Router {
    const router = express.Router();

    const handleUpload = (req: Request, res: Response) => {
      const token = String(req.params.token ?? '');
      const filename = String(req.params.filename ?? '');
      void this.gatewayService.serveUploadPreview(req, res, token, filename).catch((err) => {
        if (!res.headersSent) {
          res.status(500).json({ ok: false, error: err instanceof Error ? err.message : 'Internal error' });
        }
      });
    };

    const handleSite = (req: Request, res: Response) => {
      const installationId = String(req.params.installationId ?? '');
      const mount = String(req.params.mount ?? '');
      const rawParam = (req.params as Record<string, string | string[] | undefined>).path;
      const rawRelPath = Array.isArray(rawParam) ? rawParam.join('/') : (rawParam ?? '');
      void this.gatewayService
        .serveSiteResource(req, res, {
          installationId,
          mount,
          rawRelPath,
          cookiePathPrefix: options.cookiePathPrefix,
          isolated: options.isolated,
        })
        .catch((err) => {
          if (!res.headersSent) {
            res.status(500).json({ ok: false, error: err instanceof Error ? err.message : 'Internal error' });
          }
        });
    };

    const handleBundle = (req: Request, res: Response) => {
      if (!this.bundleService) {
        res.status(404).json({ ok: false, code: 'NOT_FOUND', error: 'Static bundle service unavailable' });
        return;
      }
      const bundleId = String(req.params.bundleId ?? '');
      const rawParam = (req.params as Record<string, string | string[] | undefined>).path;
      const rawRelPath = Array.isArray(rawParam) ? rawParam.join('/') : (rawParam ?? '');
      void this.bundleService
        .serveBundleResource(req, res, {
          bundleId,
          rawRelPath,
          cookiePathPrefix: options.cookiePathPrefix,
          isolated: options.isolated,
        })
        .catch((err) => {
          if (!res.headersSent) {
            res.status(500).json({ ok: false, error: err instanceof Error ? err.message : 'Internal error' });
          }
        });
    };

    router.get('/u/:token/:filename', handleUpload);
    router.head('/u/:token/:filename', handleUpload);
    router.get('/s/:installationId/:mount', handleSite);
    router.head('/s/:installationId/:mount', handleSite);
    router.get('/s/:installationId/:mount/*path', handleSite);
    router.head('/s/:installationId/:mount/*path', handleSite);
    router.get('/b/:bundleId', handleBundle);
    router.head('/b/:bundleId', handleBundle);
    router.get('/b/:bundleId/*path', handleBundle);
    router.head('/b/:bundleId/*path', handleBundle);

    return router;
  }

  buildDedicatedApp(): Express {
    const app = express();
    app.disable('x-powered-by');
    app.set('trust proxy', 1);
    app.use(this.buildIsolatedRouter({ cookiePathPrefix: '', isolated: true }));
    app.use((_req: Request, res: Response) => {
      res.status(404).json({ ok: false, code: 'NOT_FOUND', error: 'Static resource not found' });
    });
    return app;
  }

  attachMainAppMiddleware(expressApp: Express): void {
    const hostRouter = this.buildIsolatedRouter({ cookiePathPrefix: '', isolated: true });
    const fallbackRouter = this.buildIsolatedRouter({ cookiePathPrefix: '/__static', isolated: false });

    const staticHost = this.extractDistinctStaticHost();
    if (staticHost) {
      expressApp.use((req: Request, res: Response, next: NextFunction) => {
        const reqHost = String(req.headers.host || '').trim().toLowerCase();
        if (reqHost === staticHost) {
          hostRouter(req, res, () => {
            if (!res.headersSent) {
              res.status(404).json({ ok: false, code: 'NOT_FOUND', error: 'Static resource not found' });
            }
          });
          return;
        }
        next();
      });
    }

    expressApp.use('/__static', fallbackRouter);
  }

  async startDedicatedServerIfConfigured(): Promise<{ port: number; origin: string } | null> {
    const port = this.config.staticPort;
    if (!port) return null;
    const started = await this.startDedicatedServer(port, this.config.bindHost || '0.0.0.0');
    console.log(
      `[Api] Isolated static gateway listening on http://${this.config.bindHost || '0.0.0.0'}:${started.port} (origin=${this.config.staticOrigin ?? started.origin})`,
    );
    return started;
  }

  async startDedicatedServer(
    port: number,
    host = '127.0.0.1',
  ): Promise<{ server: HttpServer; port: number; origin: string }> {
    await this.closeDedicatedServer();
    const staticApp = this.buildDedicatedApp();
    const server = http.createServer(staticApp);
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

  private extractDistinctStaticHost(): string | null {
    const staticOrigin = this.config.staticOrigin;
    if (!staticOrigin) return null;
    try {
      const staticUrl = new URL(staticOrigin);
      const mainUrl = new URL(this.config.betterAuthBaseUrl);
      if (staticUrl.origin === mainUrl.origin) return null;
      return staticUrl.host.toLowerCase();
    } catch {
      return null;
    }
  }
}
