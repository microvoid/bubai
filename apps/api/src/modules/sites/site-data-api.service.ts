import { Injectable, Optional } from '@nestjs/common';
import {
  normalizeSiteDbPolicy,
  resolveSiteTableRule,
  type ResolvedSiteTableRule,
} from '@bubx/bot-adapters/workshop';
import type { Request, Response } from 'express';
import { AppConfigService } from '../../config/app-config.service.js';
import { MAX_SITE_ROW_PAYLOAD_BYTES, SitePolicy, type SiteTableSummary } from './site.policy.js';
import { SiteRlsPolicy } from './site-rls.policy.js';
import { SiteSqliteQueryService } from './site-sqlite-query.service.js';
import { SiteSqliteService } from './site-sqlite.service.js';
import type { SiteVisitorContext } from './site-ticket.policy.js';

const ANON_WRITE_WINDOW_MS = 60_000;
const ANON_WRITE_MAX_DEFAULT = 40;
const MAX_RATE_LIMIT_BUCKETS = 10_000;

class SiteDataApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

@Injectable()
export class SiteDataApiService {
  private readonly anonWriteBuckets = new Map<string, { count: number; resetAt: number }>();

  constructor(
    private readonly sqlite: SiteSqliteService,
    private readonly sqliteQuery: SiteSqliteQueryService,
    @Optional() private readonly config?: AppConfigService,
  ) {}

  async handleRequest(
    req: Request,
    res: Response,
    site: { id: string; slug: string; dbPolicyJson: string; dbSnapshotKey: string | null },
    apiSubPath: string,
    visitor: SiteVisitorContext,
  ): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');

    if (apiSubPath === 'health' && req.method === 'GET') {
      res.status(200).json({ ok: true, slug: site.slug });
      return;
    }

    if (apiSubPath === 'me' && req.method === 'GET') {
      res.status(200).json({
        ok: true,
        uid: visitor.uid,
        role: visitor.role,
        anonymous: visitor.anonymous,
      });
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
        await this.handleTablesRoute(req, res, site, policy, segments[1], segments[2], visitor);
        return;
      }
      if (segments[0] === 'query' && segments[1] && (req.method === 'GET' || req.method === 'POST')) {
        await this.handleNamedQueryRoute(req, res, site, policy, segments[1], visitor);
        return;
      }
      res.status(404).json({ ok: false, code: 'NOT_FOUND', error: 'Unknown site API endpoint' });
    } catch (err) {
      if (err instanceof SiteDataApiError) {
        res.status(err.status).json({ ok: false, code: err.code, error: err.message });
        return;
      }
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
    visitor: SiteVisitorContext,
  ): Promise<void> {
    if (!SitePolicy.isSafeSqlIdentifier(table)) {
      throw new SiteDataApiError(403, 'FORBIDDEN_TABLE', 'Invalid or restricted table name');
    }
    const rule = resolveSiteTableRule(policy, table);

    if (req.method === 'GET' && !rowid) {
      const gate = SiteRlsPolicy.checkAccessLevel(rule.read, visitor.role);
      if (!gate.allowed) {
        throw new SiteDataApiError(403, 'DB_POLICY_DENIED', `Read access denied for table "${table}"`);
      }
      if (gate.requireOwner && !rule.ownerColumn) {
        throw new SiteDataApiError(403, 'RLS_MISCONFIGURED', `Table "${table}" requires ownerColumn for owner read`);
      }
      const page = await this.sqlite.listRows(site.id, table, {
        snapshotKey: site.dbSnapshotKey,
        limit: req.query.limit ? Number(req.query.limit) : 50,
        offset: req.query.offset ? Number(req.query.offset) : 0,
        orderBy: typeof req.query.orderBy === 'string' ? req.query.orderBy : undefined,
        order: req.query.order === 'asc' ? 'asc' : 'desc',
        search: typeof req.query.search === 'string' ? req.query.search : undefined,
        ...(gate.requireOwner && rule.ownerColumn ? { filters: { [rule.ownerColumn]: visitor.uid } } : {}),
      });
      if (gate.requireOwner && rule.ownerColumn && !page.columns.some((c) => c.name === rule.ownerColumn)) {
        throw new SiteDataApiError(
          403,
          'RLS_MISCONFIGURED',
          `ownerColumn "${rule.ownerColumn}" does not exist on table "${table}"`,
        );
      }
      res.status(200).json({ ok: true, ...page });
      return;
    }

    if (req.method === 'POST' && !rowid) {
      const gate = SiteRlsPolicy.checkAccessLevel(rule.insert, visitor.role);
      if (!gate.allowed) {
        throw new SiteDataApiError(403, 'DB_POLICY_DENIED', `Insert access denied for table "${table}"`);
      }
      this.assertAnonWriteRateLimit(req, site.id, visitor);
      const body = this.validateWritableColumns(this.parseJsonObjectBody(req.body), rule, table);
      if (rule.ownerColumn) {
        await this.requireTableMetaWithOwnerColumn(site, table, rule.ownerColumn);
        body[rule.ownerColumn] = visitor.uid;
      }
      const created = await this.sqlite.insertRow(site.id, table, body, { snapshotKey: site.dbSnapshotKey });
      res.status(201).json({ ok: true, rowid: created.rowid, row: created.row });
      return;
    }

    if (req.method === 'PATCH' && rowid) {
      const gate = SiteRlsPolicy.checkAccessLevel(rule.update, visitor.role);
      if (!gate.allowed) {
        throw new SiteDataApiError(403, 'DB_POLICY_DENIED', `Update access denied for table "${table}"`);
      }
      this.assertAnonWriteRateLimit(req, site.id, visitor);
      const body = this.validateWritableColumns(this.parseJsonObjectBody(req.body), rule, table);
      if (gate.requireOwner) {
        if (!rule.ownerColumn) {
          throw new SiteDataApiError(403, 'RLS_MISCONFIGURED', `Table "${table}" requires ownerColumn for owner update`);
        }
        const meta = await this.requireTableMetaWithOwnerColumn(site, table, rule.ownerColumn);
        const validCols = new Set(meta.columns.map((c) => c.name));
        const entries = Object.entries(body).filter(([k]) => validCols.has(k));
        if (entries.length === 0) {
          throw new SiteDataApiError(400, 'EMPTY_UPDATE', 'Provide at least one valid column value to update');
        }
        const keyCol = meta.primaryKeyColumn ? SitePolicy.quoteSqlIdent(meta.primaryKeyColumn) : 'rowid';
        const setSql = entries.map(([k]) => `${SitePolicy.quoteSqlIdent(k)} = ?`).join(', ');
        const sql = `UPDATE ${SitePolicy.quoteSqlIdent(table)} SET ${setSql} WHERE ${keyCol} = ? AND ${SitePolicy.quoteSqlIdent(rule.ownerColumn)} = ?`;
        const { result } = await this.sqliteQuery.executeAdminSql(site.id, sql, {
          snapshotKey: site.dbSnapshotKey,
          params: [...entries.map(([, v]) => v), rowid, visitor.uid],
        });
        if (result.changes === 0) {
          throw new SiteDataApiError(403, 'ROW_ACCESS_DENIED', 'Row not found or not owned by current visitor');
        }
        res.status(200).json({ ok: true, changes: result.changes });
        return;
      }
      const updated = await this.sqlite.updateRow(site.id, table, rowid, body, { snapshotKey: site.dbSnapshotKey });
      res.status(200).json({ ok: true, changes: updated.changes });
      return;
    }

    if (req.method === 'DELETE' && rowid) {
      const gate = SiteRlsPolicy.checkAccessLevel(rule.delete, visitor.role);
      if (!gate.allowed) {
        throw new SiteDataApiError(403, 'DB_POLICY_DENIED', `Delete access denied for table "${table}"`);
      }
      this.assertAnonWriteRateLimit(req, site.id, visitor);
      if (gate.requireOwner) {
        if (!rule.ownerColumn) {
          throw new SiteDataApiError(403, 'RLS_MISCONFIGURED', `Table "${table}" requires ownerColumn for owner delete`);
        }
        const meta = await this.requireTableMetaWithOwnerColumn(site, table, rule.ownerColumn);
        const keyCol = meta.primaryKeyColumn ? SitePolicy.quoteSqlIdent(meta.primaryKeyColumn) : 'rowid';
        const sql = `DELETE FROM ${SitePolicy.quoteSqlIdent(table)} WHERE ${keyCol} = ? AND ${SitePolicy.quoteSqlIdent(rule.ownerColumn)} = ?`;
        const { result } = await this.sqliteQuery.executeAdminSql(site.id, sql, {
          snapshotKey: site.dbSnapshotKey,
          params: [rowid, visitor.uid],
        });
        if (result.changes === 0) {
          throw new SiteDataApiError(403, 'ROW_ACCESS_DENIED', 'Row not found or not owned by current visitor');
        }
        res.status(200).json({ ok: true, changes: result.changes });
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
    visitor: SiteVisitorContext,
  ): Promise<void> {
    const queryDef = policy.queries[queryName];
    if (!queryDef) {
      throw new SiteDataApiError(403, 'QUERY_NOT_ALLOWED', `Named query "${queryName}" is not declared in site.json`);
    }
    if (!SiteRlsPolicy.isQueryAllowSatisfied(queryDef.allow, visitor.role)) {
      throw new SiteDataApiError(
        403,
        'QUERY_ROLE_DENIED',
        `Named query "${queryName}" requires role "${queryDef.allow}"`,
      );
    }
    if (queryDef.readonly === false) {
      this.assertAnonWriteRateLimit(req, site.id, visitor);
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
    const bound = SiteRlsPolicy.bindNamedQueryAuthParams(queryDef.sql, rawParams, visitor);
    const result = await this.sqliteQuery.executeNamedQuery(
      site.id,
      { ...queryDef, sql: bound.sql },
      bound.params,
      { snapshotKey: site.dbSnapshotKey },
    );
    res.status(200).json({ ok: true, ...result });
  }

  private validateWritableColumns(
    body: Record<string, unknown>,
    rule: ResolvedSiteTableRule,
    table: string,
  ): Record<string, unknown> {
    const allowed = rule.writableColumns ? new Set(rule.writableColumns) : null;
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(body)) {
      if (rule.ownerColumn && key === rule.ownerColumn) {
        throw new SiteDataApiError(
          403,
          'COLUMN_NOT_WRITABLE',
          `Owner column "${key}" is managed by the server on table "${table}"`,
        );
      }
      if (allowed && !allowed.has(key)) {
        throw new SiteDataApiError(
          403,
          'COLUMN_NOT_WRITABLE',
          `Column "${key}" is not writable on table "${table}"`,
        );
      }
      out[key] = val;
    }
    return out;
  }

  private async requireTableMetaWithOwnerColumn(
    site: { id: string; dbSnapshotKey: string | null },
    table: string,
    ownerColumn: string,
  ): Promise<SiteTableSummary> {
    const { tables } = await this.sqlite.listTables(site.id, site.dbSnapshotKey);
    const meta = tables.find((t) => t.name === table);
    if (!meta) throw new SiteDataApiError(404, 'TABLE_NOT_FOUND', `Table "${table}" not found`);
    if (!meta.columns.some((c) => c.name === ownerColumn)) {
      throw new SiteDataApiError(
        403,
        'RLS_MISCONFIGURED',
        `ownerColumn "${ownerColumn}" does not exist on table "${table}"`,
      );
    }
    return meta;
  }

  private assertAnonWriteRateLimit(req: Request, siteId: string, visitor: SiteVisitorContext): void {
    if (visitor.role !== 'anon') return;
    const maxWrites = this.config?.siteAnonWriteLimitPerMin ?? ANON_WRITE_MAX_DEFAULT;
    const now = Date.now();
    if (this.anonWriteBuckets.size > MAX_RATE_LIMIT_BUCKETS) {
      for (const [k, v] of this.anonWriteBuckets.entries()) {
        if (v.resetAt <= now) this.anonWriteBuckets.delete(k);
      }
    }
    const ip = String(req.ip || req.socket?.remoteAddress || 'unknown').trim();
    const bucketKey = `${siteId}:${ip}`;
    const current = this.anonWriteBuckets.get(bucketKey);
    if (!current || current.resetAt <= now) {
      this.anonWriteBuckets.set(bucketKey, { count: 1, resetAt: now + ANON_WRITE_WINDOW_MS });
      return;
    }
    current.count += 1;
    if (current.count > maxWrites) {
      throw new SiteDataApiError(429, 'RATE_LIMITED', 'Too many write requests; please try again shortly');
    }
  }

  private parseJsonObjectBody(body: unknown): Record<string, unknown> {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new SiteDataApiError(400, 'INVALID_BODY', 'Request body must be a JSON object');
    }
    if (Buffer.byteLength(JSON.stringify(body), 'utf8') > MAX_SITE_ROW_PAYLOAD_BYTES) {
      throw new SiteDataApiError(413, 'PAYLOAD_TOO_LARGE', 'Row payload exceeds 256 KiB limit');
    }
    return body as Record<string, unknown>;
  }
}
