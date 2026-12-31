// Pure Cloudflare Durable Objects SQLite (GA) core engine for bub.site.
// Extracted so both Cloudflare `SiteDatabaseDO` and Node.js integration tests
// execute the exact same SQL routing, validation, and serialization logic.

export interface SqlCursorLike {
  columnNames: string[];
  toArray(): Record<string, unknown>[];
  rowsRead?: number;
  rowsWritten?: number;
}

export interface SqlStorageLike {
  readonly databaseSize: number;
  exec(query: string, ...bindings: unknown[]): SqlCursorLike;
}

export interface SiteColumnMeta {
  name: string;
  type: string;
  notNull: boolean;
  defaultValue: string | null;
  primaryKey: boolean;
}

export interface SiteTableSummary {
  name: string;
  rowCount: number;
  primaryKeyColumn: string | null;
  columns: SiteColumnMeta[];
}

export interface SiteRowsPage {
  table: string;
  primaryKeyColumn: string | null;
  columns: SiteColumnMeta[];
  rows: Record<string, unknown>[];
  total: number;
  limit: number;
  offset: number;
}

export interface SiteSqlResult {
  columns: string[];
  rows: Record<string, unknown>[];
  changes: number;
  lastInsertRowid: number | string | null;
  durationMs: number;
  rowCount: number;
  truncated: boolean;
}

export class SiteDbHttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const SAFE_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const MAX_SQL_RESULT_ROWS = 1000;
const DEFAULT_MAX_DB_BYTES = 50 * 1024 * 1024;

export function isSafeSqlIdent(ident: unknown): ident is string {
  return typeof ident === 'string' && SAFE_IDENT_RE.test(ident) && !ident.toLowerCase().startsWith('sqlite_');
}

function quoteIdent(ident: string): string {
  if (!isSafeSqlIdent(ident)) throw new SiteDbHttpError(403, 'Invalid or restricted SQL identifier');
  return `"${ident}"`;
}

function stripSqlStringsAndComments(sql: string): string {
  return sql
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/'(?:''|[^'])*'/g, "''")
    .replace(/"(?:""|[^"])*"/g, '""');
}

export function assertAllowedSql(sql: unknown, readonly = false): void {
  if (typeof sql !== 'string') throw new SiteDbHttpError(400, 'SQL statement is required');
  const cleaned = stripSqlStringsAndComments(sql).trim();
  if (!cleaned) throw new SiteDbHttpError(400, 'SQL statement is required');
  if (/\b(?:ATTACH|DETACH)\b/i.test(cleaned)) {
    throw new SiteDbHttpError(403, 'ATTACH/DETACH statements are forbidden in site SQLite databases');
  }
  if (/\bLOAD_EXTENSION\s*\(/i.test(cleaned)) {
    throw new SiteDbHttpError(403, 'load_extension() is forbidden in site SQLite databases');
  }
  if (/\bPRAGMA\s+writable_schema\b/i.test(cleaned)) {
    throw new SiteDbHttpError(403, 'PRAGMA writable_schema is forbidden');
  }
  if (readonly) {
    const single = cleaned.replace(/;+\s*$/, '');
    if (single.includes(';') || !/^(?:SELECT|WITH|EXPLAIN)\b/i.test(single)) {
      throw new SiteDbHttpError(403, 'Named query is marked read-only and cannot modify data');
    }
  }
}

function isReadOnlySingleStatement(sql: string): boolean {
  const single = stripSqlStringsAndComments(sql).trim().replace(/;+\s*$/, '');
  return Boolean(single) && !single.includes(';') && /^(?:SELECT|WITH|EXPLAIN)\b/i.test(single);
}

function toSqlParam(value: unknown): string | number | null | ArrayBuffer | Uint8Array {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string' || typeof value === 'number') return value;
  if (typeof value === 'bigint') return Number(value);
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (value instanceof Uint8Array || value instanceof ArrayBuffer) return value;
  return JSON.stringify(value);
}

function normalizeRow(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    if (typeof v === 'bigint') {
      out[k] = Number(v);
    } else if (v instanceof ArrayBuffer) {
      out[k] = uint8ToBase64(new Uint8Array(v));
    } else if (v instanceof Uint8Array) {
      out[k] = uint8ToBase64(v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

function uint8ToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

function escapeSqlLiteral(val: unknown): string {
  if (val === null || val === undefined) return 'NULL';
  if (typeof val === 'number') return Number.isFinite(val) ? String(val) : 'NULL';
  if (typeof val === 'bigint') return String(val);
  if (typeof val === 'boolean') return val ? '1' : '0';
  if (val instanceof ArrayBuffer || val instanceof Uint8Array) {
    const bytes = val instanceof Uint8Array ? val : new Uint8Array(val);
    let hex = '';
    for (let i = 0; i < bytes.length; i += 1) hex += bytes[i]!.toString(16).padStart(2, '0');
    return `X'${hex}'`;
  }
  return `'${String(val).replace(/'/g, "''")}'`;
}

function splitSqlStatements(script: string): string[] {
  const statements: string[] = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < script.length; i += 1) {
    const ch = script[i]!;
    const next = script[i + 1] ?? '';

    if (inLineComment) {
      current += ch;
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      current += ch;
      if (ch === '*' && next === '/') {
        current += '/';
        i += 1;
        inBlockComment = false;
      }
      continue;
    }
    if (!inSingle && !inDouble) {
      if (ch === '-' && next === '-') {
        inLineComment = true;
        current += '--';
        i += 1;
        continue;
      }
      if (ch === '/' && next === '*') {
        inBlockComment = true;
        current += '/*';
        i += 1;
        continue;
      }
    }
    if (ch === "'" && !inDouble) {
      current += ch;
      if (inSingle && next === "'") {
        current += "'";
        i += 1;
      } else {
        inSingle = !inSingle;
      }
      continue;
    }
    if (ch === '"' && !inSingle) {
      current += ch;
      if (inDouble && next === '"') {
        current += '"';
        i += 1;
      } else {
        inDouble = !inDouble;
      }
      continue;
    }
    if (ch === ';' && !inSingle && !inDouble) {
      const trimmed = current.trim();
      if (trimmed) statements.push(trimmed);
      current = '';
      continue;
    }
    current += ch;
  }
  const tail = current.trim();
  if (tail) statements.push(tail);
  return statements;
}

export class SiteDoSqlEngine {
  constructor(private readonly sql: SqlStorageLike) {}

  private readColumns(table: string): SiteColumnMeta[] {
    const rows = this.sql.exec(`PRAGMA table_info(${quoteIdent(table)})`).toArray();
    return rows.map((col) => ({
      name: String(col.name ?? ''),
      type: String(col.type || 'TEXT'),
      notNull: Boolean(col.notnull),
      defaultValue: col.dflt_value === undefined || col.dflt_value === null ? null : String(col.dflt_value),
      primaryKey: Number(col.pk ?? 0) > 0,
    }));
  }

  private requireTableColumns(table: string): SiteColumnMeta[] {
    if (!isSafeSqlIdent(table)) throw new SiteDbHttpError(403, 'Invalid table name');
    const exists = this.sql
      .exec(`SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?`, table)
      .toArray();
    if (exists.length === 0) throw new SiteDbHttpError(404, `Table "${table}" not found`);
    return this.readColumns(table);
  }

  private assertSizeQuota(maxDbSizeBytes?: number): void {
    const limit = typeof maxDbSizeBytes === 'number' && maxDbSizeBytes > 0 ? maxDbSizeBytes : DEFAULT_MAX_DB_BYTES;
    if (this.sql.databaseSize > limit) {
      throw new SiteDbHttpError(413, `Site SQLite database exceeds limit (${Math.round(limit / 1024 / 1024)} MiB)`);
    }
  }

  listTables(): { tables: SiteTableSummary[]; dbSizeBytes: number } {
    const rawTables = this.sql
      .exec(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name ASC`)
      .toArray();
    const tables: SiteTableSummary[] = [];
    for (const item of rawTables) {
      const name = String(item.name ?? '');
      if (!isSafeSqlIdent(name)) continue;
      const columns = this.readColumns(name);
      const pkCols = columns.filter((c) => c.primaryKey);
      const primaryKeyColumn = pkCols.length === 1 ? pkCols[0]!.name : null;
      const countRow = this.sql.exec(`SELECT COUNT(*) AS cnt FROM ${quoteIdent(name)}`).toArray()[0];
      tables.push({
        name,
        rowCount: Number(countRow?.cnt ?? 0),
        primaryKeyColumn,
        columns,
      });
    }
    return { tables, dbSizeBytes: this.sql.databaseSize };
  }

  listRows(input: {
    table: string;
    limit?: number;
    offset?: number;
    orderBy?: string;
    order?: 'asc' | 'desc';
    search?: string;
    filters?: Record<string, string>;
  }): SiteRowsPage {
    const columns = this.requireTableColumns(input.table);
    const colNames = new Set(columns.map((c) => c.name));
    const pkCols = columns.filter((c) => c.primaryKey);
    const primaryKeyColumn = pkCols.length === 1 ? pkCols[0]!.name : null;
    const quotedTable = quoteIdent(input.table);
    const limit = Math.min(Math.max(Math.floor(input.limit ?? 50), 1), 200);
    const offset = Math.max(Math.floor(input.offset ?? 0), 0);

    const whereClauses: string[] = [];
    const params: unknown[] = [];
    if (input.filters) {
      for (const [col, val] of Object.entries(input.filters)) {
        if (!colNames.has(col)) continue;
        whereClauses.push(`${quoteIdent(col)} = ?`);
        params.push(val);
      }
    }
    const search = input.search?.trim();
    if (search && columns.length > 0) {
      const likes = columns.map((c) => `CAST(${quoteIdent(c.name)} AS TEXT) LIKE ?`);
      whereClauses.push(`(${likes.join(' OR ')})`);
      for (let i = 0; i < columns.length; i += 1) params.push(`%${search}%`);
    }

    const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';
    const countRow = this.sql.exec(`SELECT COUNT(*) AS cnt FROM ${quotedTable} ${whereSql}`, ...params).toArray()[0];
    const total = Number(countRow?.cnt ?? 0);

    let orderSql = primaryKeyColumn ? `ORDER BY ${quoteIdent(primaryKeyColumn)} DESC` : 'ORDER BY rowid DESC';
    if (input.orderBy && colNames.has(input.orderBy)) {
      orderSql = `ORDER BY ${quoteIdent(input.orderBy)} ${input.order === 'asc' ? 'ASC' : 'DESC'}`;
    }

    const selectCols = primaryKeyColumn ? '*' : 'rowid AS _rowid_, *';
    const rawRows = this.sql
      .exec(`SELECT ${selectCols} FROM ${quotedTable} ${whereSql} ${orderSql} LIMIT ? OFFSET ?`, ...params, limit, offset)
      .toArray();
    return {
      table: input.table,
      primaryKeyColumn,
      columns,
      rows: rawRows.map(normalizeRow),
      total,
      limit,
      offset,
    };
  }

  insertRow(input: {
    table: string;
    row: Record<string, unknown>;
    maxDbSizeBytes?: number;
  }): { rowid: number | string; row: Record<string, unknown> | null; dbSizeBytes: number } {
    this.assertSizeQuota(input.maxDbSizeBytes);
    const columns = this.requireTableColumns(input.table);
    const validCols = new Set(columns.map((c) => c.name));
    const entries = Object.entries(input.row ?? {}).filter(([k]) => validCols.has(k));
    if (entries.length === 0) throw new SiteDbHttpError(400, 'Provide at least one valid column value to insert');

    const quotedTable = quoteIdent(input.table);
    const colList = entries.map(([k]) => quoteIdent(k)).join(', ');
    const placeholders = entries.map(() => '?').join(', ');
    this.sql.exec(
      `INSERT INTO ${quotedTable} (${colList}) VALUES (${placeholders})`,
      ...entries.map(([, v]) => toSqlParam(v)),
    );
    const idRow = this.sql.exec('SELECT last_insert_rowid() AS id').toArray()[0];
    const rowid = Number(idRow?.id ?? 0);
    const inserted = this.sql.exec(`SELECT * FROM ${quotedTable} WHERE rowid = ?`, rowid).toArray()[0];
    return {
      rowid,
      row: inserted ? normalizeRow(inserted) : null,
      dbSizeBytes: this.sql.databaseSize,
    };
  }

  updateRow(input: {
    table: string;
    rowKey: string;
    patch: Record<string, unknown>;
    maxDbSizeBytes?: number;
  }): { changes: number; dbSizeBytes: number } {
    this.assertSizeQuota(input.maxDbSizeBytes);
    if (input.rowKey === undefined || input.rowKey === null || String(input.rowKey).trim() === '') {
      throw new SiteDbHttpError(400, 'rowKey is required');
    }
    const columns = this.requireTableColumns(input.table);
    const validCols = new Set(columns.map((c) => c.name));
    const pkCols = columns.filter((c) => c.primaryKey);
    const keyCol = pkCols.length === 1 ? quoteIdent(pkCols[0]!.name) : 'rowid';
    const entries = Object.entries(input.patch ?? {}).filter(([k]) => validCols.has(k));
    if (entries.length === 0) throw new SiteDbHttpError(400, 'Provide at least one valid column value to update');

    const setSql = entries.map(([k]) => `${quoteIdent(k)} = ?`).join(', ');
    this.sql.exec(
      `UPDATE ${quoteIdent(input.table)} SET ${setSql} WHERE ${keyCol} = ?`,
      ...entries.map(([, v]) => toSqlParam(v)),
      input.rowKey,
    );
    const chRow = this.sql.exec('SELECT changes() AS ch').toArray()[0];
    return { changes: Number(chRow?.ch ?? 0), dbSizeBytes: this.sql.databaseSize };
  }

  deleteRow(input: { table: string; rowKey: string }): { changes: number; dbSizeBytes: number } {
    if (input.rowKey === undefined || input.rowKey === null || String(input.rowKey).trim() === '') {
      throw new SiteDbHttpError(400, 'rowKey is required');
    }
    const columns = this.requireTableColumns(input.table);
    const pkCols = columns.filter((c) => c.primaryKey);
    const keyCol = pkCols.length === 1 ? quoteIdent(pkCols[0]!.name) : 'rowid';
    this.sql.exec(`DELETE FROM ${quoteIdent(input.table)} WHERE ${keyCol} = ?`, input.rowKey);
    const chRow = this.sql.exec('SELECT changes() AS ch').toArray()[0];
    return { changes: Number(chRow?.ch ?? 0), dbSizeBytes: this.sql.databaseSize };
  }

  executeSql(input: {
    sql: string;
    params?: unknown[];
    readonly?: boolean;
    maxDbSizeBytes?: number;
  }): { result: SiteSqlResult; dbSizeBytes: number } {
    assertAllowedSql(input.sql, Boolean(input.readonly));
    const isReadonlyStmt = isReadOnlySingleStatement(input.sql);
    if (!isReadonlyStmt) this.assertSizeQuota(input.maxDbSizeBytes);

    const started = performance.now();
    const params = Array.isArray(input.params) ? input.params.slice(0, 64).map(toSqlParam) : [];
    const statements = params.length > 0 ? [input.sql.trim()] : splitSqlStatements(input.sql);
    if (statements.length === 0) throw new SiteDbHttpError(400, 'SQL statement is required');

    try {
      if (statements.length === 1) {
        const stmt = statements[0]!;
        const cursor = this.sql.exec(stmt, ...params);
        const isQuery =
          isReadOnlySingleStatement(stmt) ||
          /\bRETURNING\b/i.test(stripSqlStringsAndComments(stmt));
        if (isQuery) {
          const raw = cursor.toArray();
          const truncated = raw.length > MAX_SQL_RESULT_ROWS;
          const rows = (truncated ? raw.slice(0, MAX_SQL_RESULT_ROWS) : raw).map(normalizeRow);
          const columns = rows.length > 0 ? Object.keys(rows[0]!) : cursor.columnNames ?? [];
          return {
            result: {
              columns,
              rows,
              changes: 0,
              lastInsertRowid: null,
              durationMs: Math.round((performance.now() - started) * 100) / 100,
              rowCount: rows.length,
              truncated,
            },
            dbSizeBytes: this.sql.databaseSize,
          };
        }
        const metaRow = this.sql.exec('SELECT changes() AS ch, last_insert_rowid() AS rid').toArray()[0];
        return {
          result: {
            columns: [],
            rows: [],
            changes: Number(metaRow?.ch ?? 0),
            lastInsertRowid: metaRow?.rid !== undefined && metaRow?.rid !== null ? Number(metaRow.rid) : null,
            durationMs: Math.round((performance.now() - started) * 100) / 100,
            rowCount: 0,
            truncated: false,
          },
          dbSizeBytes: this.sql.databaseSize,
        };
      }

      for (const stmt of statements) {
        this.sql.exec(stmt);
      }
      return {
        result: {
          columns: [],
          rows: [],
          changes: 0,
          lastInsertRowid: null,
          durationMs: Math.round((performance.now() - started) * 100) / 100,
          rowCount: 0,
          truncated: false,
        },
        dbSizeBytes: this.sql.databaseSize,
      };
    } catch (err) {
      if (err instanceof SiteDbHttpError) throw err;
      throw new SiteDbHttpError(400, err instanceof Error ? err.message : 'SQL execution failed');
    }
  }

  dumpPortableSql(): { statements: string[]; dbSizeBytes: number } {
    const statements: string[] = [];
    const tableDefs = this.sql
      .exec(
        `SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND sql IS NOT NULL ORDER BY rowid ASC`,
      )
      .toArray();

    for (const def of tableDefs) {
      const tableName = String(def.name ?? '');
      const createSql = String(def.sql ?? '').trim();
      if (!isSafeSqlIdent(tableName) || !createSql) continue;
      statements.push(createSql.endsWith(';') ? createSql : `${createSql};`);
      const cols = this.readColumns(tableName).map((c) => c.name);
      if (cols.length === 0) continue;
      const quotedCols = cols.map(quoteIdent).join(', ');
      const rows = this.sql.exec(`SELECT ${quotedCols} FROM ${quoteIdent(tableName)}`).toArray();
      for (const row of rows) {
        const vals = cols.map((c) => escapeSqlLiteral(row[c])).join(', ');
        statements.push(`INSERT INTO ${quoteIdent(tableName)} (${quotedCols}) VALUES (${vals});`);
      }
    }

    const extraDefs = this.sql
      .exec(
        `SELECT sql FROM sqlite_master WHERE type IN ('index', 'view', 'trigger') AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND sql IS NOT NULL ORDER BY rowid ASC`,
      )
      .toArray();
    for (const def of extraDefs) {
      const ddl = String(def.sql ?? '').trim();
      if (ddl) statements.push(ddl.endsWith(';') ? ddl : `${ddl};`);
    }

    return { statements, dbSizeBytes: this.sql.databaseSize };
  }
}
