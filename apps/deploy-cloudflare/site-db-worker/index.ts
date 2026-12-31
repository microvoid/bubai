import { DurableObject } from 'cloudflare:workers';
import { SiteDbHttpError, SiteDoSqlEngine, type SqlStorageLike } from './sql-engine';

interface SiteDbEnv {
  SITE_DB: {
    idFromName(name: string): unknown;
    get(id: unknown): { fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> };
  };
  SITE_DB_SECRET?: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

async function safeSecretEquals(provided: string, expected: string): Promise<boolean> {
  if (!provided || !expected) return false;
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(provided)),
    crypto.subtle.digest('SHA-256', enc.encode(expected)),
  ]);
  const bytesA = new Uint8Array(a);
  const bytesB = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < bytesA.length; i += 1) {
    diff |= bytesA[i]! ^ bytesB[i]!;
  }
  return diff === 0;
}

export class SiteDatabaseDO extends DurableObject {
  private readonly engine: SiteDoSqlEngine;

  constructor(ctx: DurableObjectState, env: SiteDbEnv) {
    super(ctx, env);
    this.engine = new SiteDoSqlEngine(ctx.storage.sql as unknown as SqlStorageLike);
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const route = url.pathname;
    try {
      if (request.method === 'GET' && route === '/tables') {
        return jsonResponse(this.engine.listTables());
      }
      if (request.method === 'GET' && route === '/dump') {
        return jsonResponse(this.engine.dumpPortableSql());
      }
      if (request.method === 'DELETE' && route === '/wipe') {
        await this.ctx.storage.deleteAll();
        return jsonResponse({ ok: true });
      }
      if (request.method === 'POST') {
        const parsed = await request.json().catch(() => null);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return jsonResponse({ ok: false, error: 'Invalid JSON request body' }, 400);
        }
        const body = parsed as Record<string, unknown>;
        if (route === '/rows/list') {
          return jsonResponse(
            this.engine.listRows(body as Parameters<SiteDoSqlEngine['listRows']>[0]),
          );
        }
        if (route === '/rows/insert') {
          return jsonResponse(
            this.engine.insertRow(body as Parameters<SiteDoSqlEngine['insertRow']>[0]),
            201,
          );
        }
        if (route === '/rows/update') {
          return jsonResponse(
            this.engine.updateRow(body as Parameters<SiteDoSqlEngine['updateRow']>[0]),
          );
        }
        if (route === '/rows/delete') {
          return jsonResponse(
            this.engine.deleteRow(body as Parameters<SiteDoSqlEngine['deleteRow']>[0]),
          );
        }
        if (route === '/sql') {
          return jsonResponse(
            this.engine.executeSql(body as Parameters<SiteDoSqlEngine['executeSql']>[0]),
          );
        }
      }
      return jsonResponse({ ok: false, error: 'Unknown SiteDatabaseDO route' }, 404);
    } catch (err) {
      if (err instanceof SiteDbHttpError) {
        return jsonResponse({ ok: false, error: err.message }, err.status);
      }
      return jsonResponse({ ok: false, error: err instanceof Error ? err.message : 'Internal error' }, 500);
    }
  }
}

export default {
  async fetch(request: Request, env: SiteDbEnv): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === 'GET' && url.pathname === '/healthz') {
      return jsonResponse({
        ok: true,
        service: 'bubai-site-db-worker',
        driver: 'cf_do_sqlite',
        configured: Boolean(env.SITE_DB_SECRET),
      });
    }

    const expectedSecret = env.SITE_DB_SECRET?.trim() || '';
    const providedSecret = request.headers.get('x-site-db-secret')?.trim() || '';
    if (!expectedSecret || !(await safeSecretEquals(providedSecret, expectedSecret))) {
      return jsonResponse({ ok: false, error: 'Unauthorized' }, 401);
    }

    const match = /^\/v1\/sites\/([^/]+)(\/.*)?$/.exec(url.pathname);
    if (!match) {
      return jsonResponse({ ok: false, error: 'Not found' }, 404);
    }
    const siteId = decodeURIComponent(match[1]!);
    if (!UUID_RE.test(siteId)) {
      return jsonResponse({ ok: false, error: 'Invalid siteId' }, 400);
    }
    const subPath = match[2] || (request.method === 'DELETE' ? '/wipe' : '/tables');
    const stub = env.SITE_DB.get(env.SITE_DB.idFromName(siteId));
    const internalUrl = `https://site-db.internal${subPath}`;
    return stub.fetch(internalUrl, {
      method: request.method,
      headers: request.headers.get('content-type')
        ? { 'Content-Type': request.headers.get('content-type')! }
        : undefined,
      body: request.method === 'GET' || request.method === 'HEAD' || request.method === 'DELETE'
        ? undefined
        : request.body,
    });
  },
};
