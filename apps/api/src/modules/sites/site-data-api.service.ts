import { Injectable } from '@nestjs/common';
import { normalizeSiteDbPolicy } from '@bubx/bot-adapters/workshop';
import type { Request, Response } from 'express';
import { MAX_SITE_ROW_PAYLOAD_BYTES, SitePolicy } from './site.policy.js';
import { SiteSqliteQueryService } from './site-sqlite-query.service.js';
import { SiteSqliteService } from './site-sqlite.service.js';

@Injectable()
export class SiteDataApiService {
  constructor(
    private readonly sqlite: SiteSqliteService,
    private readonly sqliteQuery: SiteSqliteQueryService,
  ) {}

  async handleRequest(
    req: Request,
    res: Response,
    site: { id: string; slug: string; dbPolicyJson: string; dbSnapshotKey: string | null },
    apiSubPath: string,
  ): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');

    if (apiSubPath === 'health' && req.method === 'GET') {
      res.status(200).json({ ok: true, slug: site.slug });
      return;
    }

    const policy = normalizeSiteDbPolicy(site.dbPolicyJson);
    const segments = apiSubPath.split('/').filter(Boolean).map((s) => {
      try {
        return decodeURIComponent(s);
      } catch {
        return s;
      }
    });

    try {
      if (segments[0] === 'tables' && segments[1]) {
        await this.handleTablesRoute(req, res, site, policy, segments[1], segments[2]);
        return;
      }
      if (segments[0] === 'query' && segments[1] && (req.method === 'GET' || req.method === 'POST')) {
        await this.handleNamedQueryRoute(req, res, site, policy, segments[1]);
        return;
      }
      res.status(404).json({ ok: false, code: 'NOT_FOUND', error: 'Unknown site API endpoint' });
    } catch (err) {
      const status =
        typeof (err as { getStatus?: () => number })?.getStatus === 'function'
          ? (err as { getStatus: () => number }).getStatus()
          : 400;
      res.status(status).json({ ok: false, error: err instanceof Error ? err.message : 'Site API error' });
    }
  }

  private async handleTablesRoute(
    req: Request,
    res: Response,
    site: { id: string; dbSnapshotKey: string | null },
    policy: ReturnType<typeof normalizeSiteDbPolicy>,
    table: string,
    rowid: string | undefined,
  ): Promise<void> {
    if (!SitePolicy.isSafeSqlIdentifier(table)) {
      res.status(403).json({ ok: false, code: 'FORBIDDEN_TABLE', error: 'Invalid or restricted table name' });
      return;
    }
    if (req.method === 'GET' && !rowid) {
      if (!SitePolicy.isTableOpAllowed(policy, table, 'read')) {
        res.status(403).json({ ok: false, code: 'DB_POLICY_DENIED', error: `Read access denied for table "${table}"` });
        return;
      }
      const page = await this.sqlite.listRows(site.id, table, {
        snapshotKey: site.dbSnapshotKey,
        limit: req.query.limit ? Number(req.query.limit) : 50,
        offset: req.query.offset ? Number(req.query.offset) : 0,
        orderBy: typeof req.query.orderBy === 'string' ? req.query.orderBy : undefined,
        order: req.query.order === 'asc' ? 'asc' : 'desc',
        search: typeof req.query.search === 'string' ? req.query.search : undefined,
      });
      res.status(200).json({ ok: true, ...page });
      return;
    }
    if (req.method === 'POST' && !rowid) {
      if (!SitePolicy.isTableOpAllowed(policy, table, 'insert')) {
        res.status(403).json({ ok: false, code: 'DB_POLICY_DENIED', error: `Insert access denied for table "${table}"` });
        return;
      }
      const created = await this.sqlite.insertRow(site.id, table, this.parseJsonObjectBody(req.body), {
        snapshotKey: site.dbSnapshotKey,
      });
      res.status(201).json({ ok: true, rowid: created.rowid, row: created.row });
      return;
    }
    if (req.method === 'PATCH' && rowid) {
      if (!SitePolicy.isTableOpAllowed(policy, table, 'update')) {
        res.status(403).json({ ok: false, code: 'DB_POLICY_DENIED', error: `Update access denied for table "${table}"` });
        return;
      }
      const updated = await this.sqlite.updateRow(site.id, table, rowid, this.parseJsonObjectBody(req.body), {
        snapshotKey: site.dbSnapshotKey,
      });
      res.status(200).json({ ok: true, changes: updated.changes });
      return;
    }
    if (req.method === 'DELETE' && rowid) {
      if (!SitePolicy.isTableOpAllowed(policy, table, 'delete')) {
        res.status(403).json({ ok: false, code: 'DB_POLICY_DENIED', error: `Delete access denied for table "${table}"` });
        return;
      }
      const deleted = await this.sqlite.deleteRow(site.id, table, rowid, { snapshotKey: site.dbSnapshotKey });
      res.status(200).json({ ok: true, changes: deleted.changes });
      return;
    }
    res.status(405).json({ ok: false, code: 'METHOD_NOT_ALLOWED', error: 'Method not allowed' });
  }

  private async handleNamedQueryRoute(
    req: Request,
    res: Response,
    site: { id: string; dbSnapshotKey: string | null },
    policy: ReturnType<typeof normalizeSiteDbPolicy>,
    queryName: string,
  ): Promise<void> {
    const queryDef = policy.queries[queryName];
    if (!queryDef) {
      res.status(403).json({
        ok: false,
        code: 'QUERY_NOT_ALLOWED',
        error: `Named query "${queryName}" is not declared in site.json`,
      });
      return;
    }
    const rawParams =
      req.method === 'POST' && req.body && typeof req.body === 'object' && Array.isArray((req.body as { params?: unknown }).params)
        ? (req.body as { params: unknown[] }).params
        : typeof req.query.params === 'string'
          ? (() => {
              try {
                const parsed = JSON.parse(req.query.params);
                return Array.isArray(parsed) ? parsed : [];
              } catch {
                return [];
              }
            })()
          : [];
    const result = await this.sqliteQuery.executeNamedQuery(site.id, queryDef, rawParams, {
      snapshotKey: site.dbSnapshotKey,
    });
    res.status(200).json({ ok: true, ...result });
  }

  private parseJsonObjectBody(body: unknown): Record<string, unknown> {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new Error('Request body must be a JSON object');
    }
    if (Buffer.byteLength(JSON.stringify(body), 'utf8') > MAX_SITE_ROW_PAYLOAD_BYTES) {
      throw new Error('Row payload exceeds 256 KiB limit');
    }
    return body as Record<string, unknown>;
  }
}
