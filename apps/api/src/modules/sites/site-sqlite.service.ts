import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
  PayloadTooLargeException,
} from '@nestjs/common';
import { UPLOAD_STORAGE } from '../../common/constants/injection-tokens.js';
import { UUID_REGEX } from '../../common/constants/patterns.js';
import { AppConfigService } from '../../config/app-config.service.js';
import type { UploadStorage } from '../../storage/upload-storage.interface.js';
import {
  MAX_SITE_DB_DEFAULT_BYTES,
  SitePolicy,
  type SiteColumnMeta,
  type SiteRowsPage,
  type SiteTableSummary,
} from './site.policy.js';
import { SiteDoSqliteService } from './site-do-sqlite.service.js';

export type { SiteColumnMeta, SiteRowsPage, SiteTableSummary };

@Injectable()
export class SiteSqliteService {
  static toSqlValue(value: unknown): SQLInputValue {
    if (value === undefined || value === null) return null;
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint') return value;
    if (typeof value === 'boolean') return value ? 1 : 0;
    if (value instanceof Uint8Array) return value;
    return JSON.stringify(value);
  }

  static normalizeRowRecord(row: unknown): Record<string, unknown> {
    if (!row || typeof row !== 'object') return {};
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(row as Record<string, unknown>)) {
      out[k] = typeof v === 'bigint' ? Number(v) : v instanceof Uint8Array ? Buffer.from(v).toString('base64') : v;
    }
    return out;
  }

  constructor(
    private readonly config: AppConfigService,
    @Inject(UPLOAD_STORAGE) private readonly storage: UploadStorage,
    @Optional() private readonly doSqlite?: SiteDoSqliteService,
  ) {}

  isRemoteDoEnabled(): boolean {
    return Boolean(this.doSqlite?.isEnabled());
  }

  getSiteDir(siteId: string): string {
    if (!UUID_REGEX.test(siteId)) throw new BadRequestException('Invalid siteId');
    return path.join(this.config.siteDataDir, siteId);
  }

  getDbPath(siteId: string): string {
    return path.join(this.getSiteDir(siteId), 'db.sqlite');
  }

  getDbSizeBytes(siteId: string): number {
    const dbPath = this.getDbPath(siteId);
    try {
      let total = fs.statSync(dbPath).size;
      for (const suffix of ['-wal', '-shm']) {
        try {
          total += fs.statSync(`${dbPath}${suffix}`).size;
        } catch {
          // Optional WAL sidecar files
        }
      }
      return total;
    } catch {
      return 0;
    }
  }

  assertDbSizeQuota(siteId: string, maxDbSizeBytes?: number): void {
    const limit = maxDbSizeBytes ?? MAX_SITE_DB_DEFAULT_BYTES;
    if (this.getDbSizeBytes(siteId) > limit) {
      throw new PayloadTooLargeException(
        `Site SQLite database exceeds limit (${Math.round(limit / 1024 / 1024)} MiB)`,
      );
    }
  }

  withDb<T>(dbPath: string, fn: (db: DatabaseSync) => T): T {
    const db = new DatabaseSync(dbPath, { allowExtension: false });
    try {
      db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
      return fn(db);
    } finally {
      db.close();
    }
  }

  async ensureHydrated(siteId: string, snapshotKey?: string | null): Promise<string> {
    const dir = this.getSiteDir(siteId);
    const dbPath = this.getDbPath(siteId);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (fs.existsSync(dbPath) || !snapshotKey) return dbPath;

    const storedName = path.basename(snapshotKey);
    const read = await this.storage.get(storedName, undefined, snapshotKey);
    if (!read?.stream) return dbPath;
    const tmpPath = path.join(dir, `.restore-${randomUUID()}.sqlite`);
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of read.stream) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      await fsp.writeFile(tmpPath, Buffer.concat(chunks), { mode: 0o600 });
      if (!fs.existsSync(dbPath)) {
        await fsp.rename(tmpPath, dbPath);
      } else {
        await fsp.rm(tmpPath, { force: true });
      }
    } catch {
      await fsp.rm(tmpPath, { force: true }).catch(() => {});
    }
    return dbPath;
  }

  async removeSiteDatabase(siteId: string): Promise<void> {
    if (this.doSqlite?.isEnabled()) {
      await this.doSqlite.removeSiteDatabase(siteId).catch(() => {});
      return;
    }
    await fsp.rm(this.getSiteDir(siteId), { recursive: true, force: true }).catch(() => {});
  }

  async listTables(siteId: string, snapshotKey?: string | null): Promise<{
    tables: SiteTableSummary[];
    dbSizeBytes: number;
  }> {
    if (this.doSqlite?.isEnabled()) return this.doSqlite.listTables(siteId);
    const dbPath = await this.ensureHydrated(siteId, snapshotKey);
    return this.withDb(dbPath, (db) => {
      const rawTables = db
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC`)
        .all() as Array<{ name: string }>;
      const tables: SiteTableSummary[] = [];
      for (const item of rawTables) {
        if (!SitePolicy.isSafeSqlIdentifier(item.name)) continue;
        const columns = this.readTableColumns(db, item.name);
        const pkCols = columns.filter((c) => c.primaryKey);
        const primaryKeyColumn = pkCols.length === 1 ? pkCols[0]!.name : null;
        const countRow = db
          .prepare(`SELECT COUNT(*) AS cnt FROM ${SitePolicy.quoteSqlIdent(item.name)}`)
          .get() as { cnt?: number | bigint } | undefined;
        tables.push({
          name: item.name,
          rowCount: Number(countRow?.cnt ?? 0),
          primaryKeyColumn,
          columns,
        });
      }
      return { tables, dbSizeBytes: this.getDbSizeBytes(siteId) };
    });
  }

  async listRows(
    siteId: string,
    table: string,
    options: {
      snapshotKey?: string | null;
      limit?: number;
      offset?: number;
      orderBy?: string;
      order?: 'asc' | 'desc';
      search?: string;
      filters?: Record<string, string>;
    } = {},
  ): Promise<SiteRowsPage> {
    if (!SitePolicy.isSafeSqlIdentifier(table)) throw new ForbiddenException('Invalid table name');
    if (this.doSqlite?.isEnabled()) return this.doSqlite.listRows(siteId, table, options);
    const dbPath = await this.ensureHydrated(siteId, options.snapshotKey);
    const limit = Math.min(Math.max(Math.floor(options.limit ?? 50), 1), 200);
    const offset = Math.max(Math.floor(options.offset ?? 0), 0);

    return this.withDb(dbPath, (db) => {
      const columns = this.requireExistingTableColumns(db, table);
      const colNames = new Set(columns.map((c) => c.name));
      const pkCols = columns.filter((c) => c.primaryKey);
      const primaryKeyColumn = pkCols.length === 1 ? pkCols[0]!.name : null;
      const quotedTable = SitePolicy.quoteSqlIdent(table);

      const whereClauses: string[] = [];
      const params: SQLInputValue[] = [];
      if (options.filters) {
        for (const [col, val] of Object.entries(options.filters)) {
          if (!colNames.has(col)) continue;
          whereClauses.push(`${SitePolicy.quoteSqlIdent(col)} = ?`);
          params.push(val);
        }
      }
      const search = options.search?.trim();
      if (search && columns.length > 0) {
        const likes = columns.map((c) => `CAST(${SitePolicy.quoteSqlIdent(c.name)} AS TEXT) LIKE ?`);
        whereClauses.push(`(${likes.join(' OR ')})`);
        for (let i = 0; i < columns.length; i += 1) params.push(`%${search}%`);
      }

      const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';
      const countRow = db
        .prepare(`SELECT COUNT(*) AS cnt FROM ${quotedTable} ${whereSql}`)
        .get(...params) as { cnt?: number | bigint } | undefined;
      const total = Number(countRow?.cnt ?? 0);

      let orderSql = primaryKeyColumn
        ? `ORDER BY ${SitePolicy.quoteSqlIdent(primaryKeyColumn)} DESC`
        : 'ORDER BY rowid DESC';
      if (options.orderBy && colNames.has(options.orderBy)) {
        orderSql = `ORDER BY ${SitePolicy.quoteSqlIdent(options.orderBy)} ${options.order === 'asc' ? 'ASC' : 'DESC'}`;
      }

      const selectCols = primaryKeyColumn ? '*' : 'rowid AS _rowid_, *';
      const rawRows = db
        .prepare(`SELECT ${selectCols} FROM ${quotedTable} ${whereSql} ${orderSql} LIMIT ? OFFSET ?`)
        .all(...params, limit, offset);
      return {
        table,
        primaryKeyColumn,
        columns,
        rows: rawRows.map((r) => SiteSqliteService.normalizeRowRecord(r)),
        total,
        limit,
        offset,
      };
    });
  }

  async insertRow(
    siteId: string,
    table: string,
    row: Record<string, unknown>,
    options: { snapshotKey?: string | null; maxDbSizeBytes?: number } = {},
  ): Promise<{ rowid: number | string; row: Record<string, unknown> | null; dbSizeBytes: number }> {
    if (!SitePolicy.isSafeSqlIdentifier(table)) throw new ForbiddenException('Invalid table name');
    if (this.doSqlite?.isEnabled()) return this.doSqlite.insertRow(siteId, table, row, options);
    this.assertDbSizeQuota(siteId, options.maxDbSizeBytes);
    const dbPath = await this.ensureHydrated(siteId, options.snapshotKey);

    return this.withDb(dbPath, (db) => {
      const columns = this.requireExistingTableColumns(db, table);
      const validCols = new Set(columns.map((c) => c.name));
      const entries = Object.entries(row).filter(([k]) => validCols.has(k));
      if (entries.length === 0) throw new BadRequestException('Provide at least one valid column value to insert');
      const quotedTable = SitePolicy.quoteSqlIdent(table);
      const colList = entries.map(([k]) => SitePolicy.quoteSqlIdent(k)).join(', ');
      const placeholders = entries.map(() => '?').join(', ');
      const info = db
        .prepare(`INSERT INTO ${quotedTable} (${colList}) VALUES (${placeholders})`)
        .run(...entries.map(([, v]) => SiteSqliteService.toSqlValue(v)));
      const rowid = typeof info.lastInsertRowid === 'bigint' ? Number(info.lastInsertRowid) : info.lastInsertRowid;
      const inserted = db.prepare(`SELECT * FROM ${quotedTable} WHERE rowid = ?`).get(info.lastInsertRowid);
      return { rowid, row: inserted ? SiteSqliteService.normalizeRowRecord(inserted) : null, dbSizeBytes: this.getDbSizeBytes(siteId) };
    });
  }

  async updateRow(
    siteId: string,
    table: string,
    rowKey: string,
    patch: Record<string, unknown>,
    options: { snapshotKey?: string | null; maxDbSizeBytes?: number } = {},
  ): Promise<{ changes: number; dbSizeBytes: number }> {
    if (!SitePolicy.isSafeSqlIdentifier(table)) throw new ForbiddenException('Invalid table name');
    if (this.doSqlite?.isEnabled()) return this.doSqlite.updateRow(siteId, table, rowKey, patch, options);
    this.assertDbSizeQuota(siteId, options.maxDbSizeBytes);
    const dbPath = await this.ensureHydrated(siteId, options.snapshotKey);

    return this.withDb(dbPath, (db) => {
      const columns = this.requireExistingTableColumns(db, table);
      const validCols = new Set(columns.map((c) => c.name));
      const pkCols = columns.filter((c) => c.primaryKey);
      const keyCol = pkCols.length === 1 ? SitePolicy.quoteSqlIdent(pkCols[0]!.name) : 'rowid';
      const entries = Object.entries(patch).filter(([k]) => validCols.has(k));
      if (entries.length === 0) throw new BadRequestException('Provide at least one valid column value to update');
      const quotedTable = SitePolicy.quoteSqlIdent(table);
      const setSql = entries.map(([k]) => `${SitePolicy.quoteSqlIdent(k)} = ?`).join(', ');
      const info = db
        .prepare(`UPDATE ${quotedTable} SET ${setSql} WHERE ${keyCol} = ?`)
        .run(...entries.map(([, v]) => SiteSqliteService.toSqlValue(v)), rowKey);
      return { changes: Number(info.changes), dbSizeBytes: this.getDbSizeBytes(siteId) };
    });
  }

  async deleteRow(
    siteId: string,
    table: string,
    rowKey: string,
    options: { snapshotKey?: string | null } = {},
  ): Promise<{ changes: number; dbSizeBytes: number }> {
    if (!SitePolicy.isSafeSqlIdentifier(table)) throw new ForbiddenException('Invalid table name');
    if (this.doSqlite?.isEnabled()) return this.doSqlite.deleteRow(siteId, table, rowKey);
    const dbPath = await this.ensureHydrated(siteId, options.snapshotKey);

    return this.withDb(dbPath, (db) => {
      const columns = this.requireExistingTableColumns(db, table);
      const pkCols = columns.filter((c) => c.primaryKey);
      const keyCol = pkCols.length === 1 ? SitePolicy.quoteSqlIdent(pkCols[0]!.name) : 'rowid';
      const info = db
        .prepare(`DELETE FROM ${SitePolicy.quoteSqlIdent(table)} WHERE ${keyCol} = ?`)
        .run(rowKey);
      return { changes: Number(info.changes), dbSizeBytes: this.getDbSizeBytes(siteId) };
    });
  }

  private readTableColumns(db: DatabaseSync, table: string): SiteColumnMeta[] {
    const rows = db.prepare(`PRAGMA table_info(${SitePolicy.quoteSqlIdent(table)})`).all() as Array<{
      name: string;
      type: string;
      notnull: number;
      dflt_value: string | null;
      pk: number;
    }>;
    return rows.map((col) => ({
      name: col.name,
      type: col.type || 'TEXT',
      notNull: Boolean(col.notnull),
      defaultValue: col.dflt_value ?? null,
      primaryKey: Number(col.pk) > 0,
    }));
  }

  private requireExistingTableColumns(db: DatabaseSync, table: string): SiteColumnMeta[] {
    const exists = db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(table);
    if (!exists) throw new NotFoundException(`Table "${table}" not found`);
    return this.readTableColumns(db, table);
  }
}
