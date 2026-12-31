import path from 'node:path';
import type { AppEnvConfig } from './env.schema.js';

export interface SiteDbWorkerConfig {
  url: string;
  secret: string;
}

export class SiteConfigResolver {
  static resolveSiteDbWorker(env: AppEnvConfig): SiteDbWorkerConfig | null {
    const rawUrl = env.BUBAI_SITE_DB_WORKER_URL?.trim();
    const secret = env.BUBAI_SITE_DB_WORKER_SECRET?.trim();
    if (!rawUrl || !secret) return null;
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
      return { url: rawUrl.replace(/\/+$/, ''), secret };
    } catch {
      return null;
    }
  }
  static resolveSitePort(env: AppEnvConfig): number | undefined {
    const port = env.BUBAI_SITE_PORT;
    return typeof port === 'number' && Number.isInteger(port) && port > 0 && port <= 65535
      ? port
      : undefined;
  }

  static resolveSiteOrigin(env: AppEnvConfig, explicitBetterAuthBaseUrl?: string): string | undefined {
    const raw = env.BUBAI_SITE_ORIGIN?.trim();
    if (raw) {
      try {
        const parsed = new URL(raw);
        if ((parsed.protocol === 'https:' || parsed.protocol === 'http:') && parsed.origin !== 'null') {
          return parsed.origin;
        }
      } catch {
        return undefined;
      }
    }
    const port = SiteConfigResolver.resolveSitePort(env);
    if (!port) return undefined;
    try {
      const parsed = explicitBetterAuthBaseUrl ? new URL(explicitBetterAuthBaseUrl) : null;
      if (parsed?.protocol === 'http:' && parsed.hostname) {
        return `http://${parsed.hostname}:${port}`;
      }
    } catch {
      // Fall back to loopback
    }
    return `http://127.0.0.1:${port}`;
  }

  static resolveSiteDataDir(env: AppEnvConfig): string {
    const explicit = env.BUBAI_SITE_DATA_DIR?.trim();
    if (explicit) return path.resolve(explicit);
    const dataDir = env.DATA_DIR?.trim();
    const base = dataDir ? path.resolve(dataDir) : path.join(process.cwd(), '.data');
    return path.join(base, 'sites');
  }

  static resolveSiteAnonWriteLimitPerMin(env: AppEnvConfig): number {
    const raw = env.BUBAI_SITE_ANON_WRITE_LIMIT_PER_MIN;
    return typeof raw === 'number' && Number.isInteger(raw) && raw > 0 ? raw : 40;
  }
}
