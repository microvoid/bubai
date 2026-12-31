import { randomUUID } from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { BadRequestException, ForbiddenException, Inject, Injectable, Optional } from '@nestjs/common';
import type { SiteNamedQueryDef } from '@bubx/bot-adapters/workshop';
import { UPLOAD_STORAGE } from '../../common/constants/injection-tokens.js';
import type { UploadStorage } from '../../storage/upload-storage.interface.js';
import { SitePolicy, type SiteSqlResult } from './site.policy.js';
import { SiteDoSqliteService } from './site-do-sqlite.service.js';
import { SiteSqliteService } from './site-sqlite.service.js';

export type { SiteSqlResult };

const MAX_SQL_RESULT_ROWS = 1000;

function escapeCsvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  const str = typeof value === 'object' ? JSON.stringify(value) : String(value);
  if (/[",\n\r]/.test(str)) return `"${str.replace(/"/g, '""')}"`;
  return str;
}

@Injectable()
export class SiteSqliteQueryService {
  constructor(
    private readonly sqlite: SiteSqliteService,
    @Inject(UPLOAD_STORAGE) private readonly storage: UploadStorage,
    @Optional() private readonly doSqlite?: SiteDoSqliteService,
  ) {}

  async executeNamedQuery(
    siteId: string,
    queryDef: SiteNamedQueryDef,
    rawParams: unknown[] = [],
    options: { snapshotKey?: string | null; maxDbSizeBytes?: number } = {},
  ): Promise<SiteSqlResult> {
    const forbidden = SitePolicy.isForbiddenHostSql(queryDef.sql);
    if (forbidden) throw new ForbiddenException(forbidden);
    if (!SitePolicy.isSingleStatement(queryDef.sql)) {
      throw new ForbiddenException('Named query must be a single SQL statement');
    }
    const readonly = queryDef.readonly !== false;
    if (readonly && !SitePolicy.isReadOnlySingleStatement(queryDef.sql)) {
      throw new ForbiddenException('Named query is marked read-only and cannot modify data');
    }
    if (this.doSqlite?.isEnabled()) {
      const res = await this.doSqlite.executeSql(siteId, queryDef.sql, {
        params: rawParams.slice(0, 64),
        readonly,
        maxDbSizeBytes: options.maxDbSizeBytes,
      });
      return res.result;
    }
    if (!readonly) this.sqlite.assertDbSizeQuota(siteId, options.maxDbSizeBytes);
    const dbPath = await this.sqlite.ensureHydrated(siteId, options.snapshotKey);
    const params = rawParams.slice(0, 64).map((v) => SiteSqliteService.toSqlValue(v));
    return this.sqlite.withDb(dbPath, (db) => this.runSinglePreparedStatement(db, queryDef.sql, params));
  }

  async executeAdminSql(
    siteId: string,
    sql: string,
    options: { snapshotKey?: string | null; params?: unknown[]; maxDbSizeBytes?: number } = {},
  ): Promise<{ result: SiteSqlResult; dbSizeBytes: number }> {
    const trimmed = sql.trim();
    if (!trimmed) throw new BadRequestException('SQL statement is required');
    const forbidden = SitePolicy.isForbiddenHostSql(trimmed);
    if (forbidden) throw new ForbiddenException(forbidden);
    if (this.doSqlite?.isEnabled()) {
      return this.doSqlite.executeSql(siteId, trimmed, {
        params: options.params,
        readonly: false,
        maxDbSizeBytes: options.maxDbSizeBytes,
      });
    }
    if (!SitePolicy.isReadOnlySingleStatement(trimmed)) {
      this.sqlite.assertDbSizeQuota(siteId, options.maxDbSizeBytes);
    }
    const dbPath = await this.sqlite.ensureHydrated(siteId, options.snapshotKey);
    const result = this.sqlite.withDb(dbPath, (db) => {
      if (options.params?.length) {
        return this.runSinglePreparedStatement(db, trimmed, options.params.map((v) => SiteSqliteService.toSqlValue(v)));
      }
      if (SitePolicy.isReadOnlySingleStatement(trimmed)) {
        return this.runSinglePreparedStatement(db, trimmed, []);
      }
      const started = performance.now();
      const singleCleaned = trimmed.replace(/;+\s*$/, '');
      const hasMultiple = singleCleaned
        .replace(/'(?:''|[^'])*'/g, "''")
        .replace(/"(?:""|[^"])*"/g, '""')
        .includes(';');
      if (!hasMultiple) {
        return this.runSinglePreparedStatement(db, trimmed, []);
      }
      try {
        db.exec(trimmed);
      } catch (err) {
        throw new BadRequestException(err instanceof Error ? err.message : 'SQL execution failed');
      }
      return {
        columns: [],
        rows: [],
        changes: 0,
        lastInsertRowid: null,
        durationMs: Math.round((performance.now() - started) * 100) / 100,
        rowCount: 0,
        truncated: false,
      };
    });
    return { result, dbSizeBytes: this.sqlite.getDbSizeBytes(siteId) };
  }

  async createR2Snapshot(siteId: string, existingSnapshotKey?: string | null): Promise<{
    snapshotKey: string;
    sizeBytes: number;
  }> {
    let tmpPath: string | null = null;
    try {
      let sizeBytes: number;
      if (this.doSqlite?.isEnabled()) {
        const materialized = await this.doSqlite.materializePortableSqliteFile(siteId);
        tmpPath = materialized.filePath;
        sizeBytes = materialized.sizeBytes;
      } else {
        const dbPath = await this.sqlite.ensureHydrated(siteId, existingSnapshotKey);
        tmpPath = path.join(os.tmpdir(), `bubai-site-snap-${siteId}-${randomUUID()}.sqlite`);
        this.sqlite.withDb(dbPath, (db) => {
          const escaped = tmpPath!.replace(/'/g, "''");
          db.exec(`VACUUM INTO '${escaped}'`);
        });
        sizeBytes = (await fsp.stat(tmpPath)).size;
      }
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const storedName = `${siteId}-snapshot-${stamp}.sqlite`;
      const objectPath = `sites/${siteId}/db-snapshots/${storedName}`;
      const put = await this.storage.put(
        storedName,
        { filePath: tmpPath, size: sizeBytes },
        'application/vnd.sqlite3',
        { objectPath },
      );
      return { snapshotKey: put.objectKey, sizeBytes };
    } finally {
      if (tmpPath) await fsp.rm(tmpPath, { force: true }).catch(() => {});
    }
  }

  async exportTable(
    siteId: string,
    table: string,
    format: 'csv' | 'json',
    snapshotKey?: string | null,
  ): Promise<{ contentType: string; filename: string; body: string }> {
    const page = await this.sqlite.listRows(siteId, table, { snapshotKey, limit: 200, offset: 0 });
    const allRows = [...page.rows];
    let offset = page.rows.length;
    while (allRows.length < page.total && allRows.length < 5000) {
      const next = await this.sqlite.listRows(siteId, table, { snapshotKey, limit: 200, offset });
      if (next.rows.length === 0) break;
      allRows.push(...next.rows);
      offset += next.rows.length;
    }
    if (format === 'json') {
      return {
        contentType: 'application/json; charset=utf-8',
        filename: `${table}.json`,
        body: JSON.stringify(allRows, null, 2),
      };
    }
    const headers = page.columns.map((c) => c.name);
    const lines = [headers.map(escapeCsvCell).join(',')];
    for (const row of allRows) {
      lines.push(headers.map((col) => escapeCsvCell(row[col])).join(','));
    }
    return {
      contentType: 'text/csv; charset=utf-8',
      filename: `${table}.csv`,
      body: lines.join('\n'),
    };
  }

  private runSinglePreparedStatement(
    db: DatabaseSync,
    sql: string,
    params: SQLInputValue[],
  ): SiteSqlResult {
    const started = performance.now();
    try {
      const stmt = db.prepare(sql);
      const isQuery =
        SitePolicy.isReadOnlySingleStatement(sql) ||
        /\bRETURNING\b/i.test(sql.replace(/'(?:''|[^'])*'/g, "''"));
      if (isQuery) {
        const raw = stmt.all(...params);
        const truncated = raw.length > MAX_SQL_RESULT_ROWS;
        const rows = (truncated ? raw.slice(0, MAX_SQL_RESULT_ROWS) : raw).map((r) => SiteSqliteService.normalizeRowRecord(r));
        const columns = rows.length > 0 ? Object.keys(rows[0]!) : [];
        return {
          columns,
          rows,
          changes: 0,
          lastInsertRowid: null,
          durationMs: Math.round((performance.now() - started) * 100) / 100,
          rowCount: rows.length,
          truncated,
        };
      }
      const info = stmt.run(...params);
      return {
        columns: [],
        rows: [],
        changes: Number(info.changes),
        lastInsertRowid:
          typeof info.lastInsertRowid === 'bigint' ? Number(info.lastInsertRowid) : info.lastInsertRowid,
        durationMs: Math.round((performance.now() - started) * 100) / 100,
        rowCount: 0,
        truncated: false,
      };
    } catch (err) {
      throw new BadRequestException(err instanceof Error ? err.message : 'SQL execution failed');
    }
  }
}
