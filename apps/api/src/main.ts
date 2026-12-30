import 'reflect-metadata';
import fs from 'node:fs';
import path from 'node:path';
import compression from 'compression';
import express, { type NextFunction, type Request, type Response } from 'express';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module.js';
import { AuthService } from './auth/auth.service.js';
import { DATABASE_DRIVER, UPLOAD_STORAGE } from './common/constants/injection-tokens.js';
import { RateLimitMiddleware } from './common/middleware/rate-limit.middleware.js';
import {
  applySecurityHeaders,
  buildSpaCsp,
  extractAssetOriginsFromHtml,
} from './common/security/security-headers.js';
import { AppConfigService } from './config/app-config.service.js';
import { SwaggerBootstrap } from './openapi/swagger.bootstrap.js';
import { SiteOriginServerService } from './modules/sites/site-origin-server.service.js';
import { StaticOriginServerService } from './modules/static-serve/static-origin-server.service.js';
import { WsUpgradeDispatcher } from './realtime/ws-upgrade.dispatcher.js';
import type { UploadStorage } from './storage/upload-storage.interface.js';

class ServerBootstrap {
  async run(): Promise<void> {
    const app = await NestFactory.create<NestExpressApplication>(AppModule, {
      bodyParser: false,
      logger: ['error', 'warn'],
    });

    const config = app.get(AppConfigService);
    const authService = app.get(AuthService);
    const dbDriver = app.get<string>(DATABASE_DRIVER);
    const uploadStorage = app.get<UploadStorage>(UPLOAD_STORAGE);

    this.configureHttpMiddleware(app, config, authService);

    if (config.openApiEnabled) {
      await SwaggerBootstrap.setup(app);
    }

    if (config.staticDir) {
      this.configureStaticFrontend(app, config.staticDir, config.isProduction);
    }

    app.enableShutdownHooks(undefined, { useProcessExit: true });
    app.get(WsUpgradeDispatcher).attach(app.getHttpServer());

    await app.listen(config.port, config.bindHost || '0.0.0.0');
    console.log(
      `[Api] NestJS + Node.js server listening on http://${config.bindHost || '0.0.0.0'}:${config.port} (db=${dbDriver}, storage=${uploadStorage.driver}: ${uploadStorage.detail})`,
    );
    if (config.staticDir) {
      console.log(`[Api] Serving static frontend from ${config.staticDir}`);
    }
    await app.get(StaticOriginServerService).startDedicatedServerIfConfigured();
    await app.get(SiteOriginServerService).startDedicatedServerIfConfigured();
  }

  private resolveStaticAssetOrigins(config: AppConfigService): string[] {
    const origins: string[] = [...config.webCdnBaseUrls];
    if (config.s3?.publicUrl) {
      origins.push(config.s3.publicUrl);
    }
    if (config.staticDir) {
      const indexFile = path.join(config.staticDir, 'index.html');
      try {
        if (fs.existsSync(indexFile)) {
          const html = fs.readFileSync(indexFile, 'utf8');
          origins.push(...extractAssetOriginsFromHtml(html));
        }
      } catch {
        // Ignore unreadable index.html during bootstrap
      }
    }
    return origins;
  }

  private configureHttpMiddleware(
    app: NestExpressApplication,
    config: AppConfigService,
    authService: AuthService,
  ): void {
    app.disable('x-powered-by');
    app.set('trust proxy', 1);
    const expressApp = app.getHttpAdapter().getInstance();

    // Isolated static & site origin host-based dispatch + fallback mounts (must run before SPA CSP/X-Frame-Options)
    app.get(StaticOriginServerService).attachMainAppMiddleware(expressApp);
    app.get(SiteOriginServerService).attachMainAppMiddleware(expressApp);

    // Global HTTP security response headers (precompute SPA CSP once with CDN asset origins)
    const staticAssetOrigins = this.resolveStaticAssetOrigins(config);
    const spaCsp = buildSpaCsp({
      isProduction: config.isProduction,
      extraAssetOrigins: staticAssetOrigins,
      extraFrameOrigins: [config.staticOrigin, config.siteOrigin],
    });
    expressApp.use((req: Request, res: Response, next: NextFunction) => {
      applySecurityHeaders(req, res, { isProduction: config.isProduction, csp: spaCsp });
      next();
    });

    // CORS with trusted origins whitelist (must run before RateLimitMiddleware so 429 responses carry CORS headers)
    app.enableCors({
      origin: (origin: string | undefined, callback: (err: Error | null, allow?: boolean) => void) => {
        if (!origin) {
          callback(null, false);
          return;
        }
        callback(null, authService.isOriginTrusted(origin));
      },
      credentials: true,
      allowedHeaders: [
        'Content-Type',
        'Authorization',
        'X-Request-Id',
        'traceparent',
        'X-Bubai-Turn-Id',
        'X-Bubai-Turn',
        'X-Bubai-Source',
        'X-Bubai-Locale',
      ],
      exposedHeaders: [
        'X-Request-Id',
        'traceparent',
        'Content-Disposition',
        'X-Bubai-Filename',
        'X-Bubai-Cli-Id',
        'X-Bubai-Session-Id',
        'X-Bubai-Thread-Format',
      ],
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    });

    // In-memory sliding-window rate limiting (shared Nest DI singleton; runs after CORS and before BetterAuthMiddleware)
    const rateLimiter = app.get(RateLimitMiddleware);
    expressApp.use((req: Request, res: Response, next: NextFunction) => {
      rateLimiter.use(req, res, next);
    });

    // Skip Express JSON/urlencoded body parsing for /api/auth/* so Better Auth reads the raw stream.
    const jsonParser = express.json({
      limit: '10mb',
      verify: (req, _res, buf) => {
        (req as Request & { rawBody?: Buffer }).rawBody = buf;
      },
    });
    const urlencodedParser = express.urlencoded({ extended: true, limit: '10mb' });
    expressApp.use((req: Request, res: Response, next: NextFunction) => {
      if (req.path.startsWith('/api/auth/')) {
        next();
        return;
      }
      jsonParser(req, res, (err?: unknown) => {
        if (err) {
          next(err);
          return;
        }
        urlencodedParser(req, res, next);
      });
    });

    // Gzip API responses (excluding /api/uploads/*) and HTML responses >= 1KB
    expressApp.use(
      compression({
        threshold: 1024,
        filter: (req: Request, res: Response) => {
          if (req.path.startsWith('/api/uploads/') || req.path.startsWith('/api/auth/llm/')) {
            return false;
          }
          if (req.path.startsWith('/api/')) {
            return compression.filter(req, res);
          }
          const contentType = String(res.getHeader('Content-Type') || '').toLowerCase();
          if (contentType.includes('text/html')) {
            return compression.filter(req, res);
          }
          return false;
        },
      }),
    );
  }

  private configureStaticFrontend(
    app: NestExpressApplication,
    staticDir: string,
    isProduction: boolean,
  ): void {
    const expressApp = app.getHttpAdapter().getInstance();
    const indexFile = path.join(staticDir, 'index.html');
    let cachedIndexHtml: Buffer | null = null;
    if (isProduction) {
      try {
        if (fs.existsSync(indexFile)) {
          cachedIndexHtml = fs.readFileSync(indexFile);
        }
      } catch {
        cachedIndexHtml = null;
      }
    }

    expressApp.use((req: Request, res: Response, next: NextFunction) => {
      let pathname: string;
      try {
        pathname = decodeURIComponent(req.path);
      } catch {
        res.sendStatus(400);
        return;
      }
      // Keep source maps private, before either static files or the SPA fallback can serve them.
      if (/\.map(?:\/|$)/i.test(pathname)) {
        res.sendStatus(404);
        return;
      }
      const isGetOrHead = req.method === 'GET' || req.method === 'HEAD';
      if (
        cachedIndexHtml &&
        isGetOrHead &&
        (pathname === '/' || pathname === '/index.html')
      ) {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache');
        res.send(cachedIndexHtml);
        return;
      }
      next();
    });
    expressApp.use(
      express.static(staticDir, {
        index: cachedIndexHtml ? false : 'index.html',
        setHeaders: (res: Response, filePath: string) => {
          const rel = path.relative(staticDir, filePath);
          if (rel.startsWith(`assets${path.sep}`) || rel.startsWith('assets/')) {
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          } else if (path.extname(filePath).toLowerCase() === '.sh') {
            res.setHeader('Content-Type', 'text/x-shellscript; charset=utf-8');
            res.setHeader('Cache-Control', 'no-cache');
          } else if (path.basename(filePath).toLowerCase() === 'index.html') {
            res.setHeader('Cache-Control', 'no-cache');
          }
        },
      }),
    );

    expressApp.use((req: Request, res: Response, next: NextFunction) => {
      if (
        (req.method !== 'GET' && req.method !== 'HEAD') ||
        req.path.startsWith('/api/') ||
        req.path === '/healthz' ||
        req.path === '/health' ||
        req.path === '/ws' ||
        req.path === '/ws/bot' ||
        req.path.startsWith('/__static/') ||
        /\.sh$/i.test(req.path)
      ) {
        next();
        return;
      }
      if (cachedIndexHtml) {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache');
        res.send(cachedIndexHtml);
        return;
      }
      if (fs.existsSync(indexFile)) {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache');
        res.sendFile('index.html', { root: staticDir });
        return;
      }
      next();
    });
  }
}

void new ServerBootstrap().run().catch((err) => {
  console.error('[Api] Fatal bootstrap error:', err);
  process.exit(1);
});
