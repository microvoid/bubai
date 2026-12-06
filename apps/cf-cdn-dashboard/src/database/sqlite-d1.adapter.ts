import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import {
  ColumnTypeEnum,
  type ColumnType,
  type SqlDriverAdapter,
  type SqlDriverAdapterFactory,
  type SqlQuery,
  type SqlResultSet,
  type Transaction,
  type TransactionOptions,
} from '@prisma/driver-adapter-utils';

function inferColumnType(value: unknown): ColumnType {
  if (typeof value === 'number') {
    return Number.isInteger(value) ? ColumnTypeEnum.Int64 : ColumnTypeEnum.Double;
  }
  if (typeof value === 'bigint') return ColumnTypeEnum.Int64;
  if (typeof value === 'boolean') return ColumnTypeEnum.Boolean;
  if (value instanceof Uint8Array) return ColumnTypeEnum.Bytes;
  return ColumnTypeEnum.Text;
}

function normalizeSqlArgs(args: unknown[]): SQLInputValue[] {
  return args.map((arg) => {
    if (arg === undefined || arg === null) return null;
    if (typeof arg === 'boolean') return arg ? 1 : 0;
    if (arg instanceof Date) return arg.toISOString();
    if (typeof arg === 'string' || typeof arg === 'number' || typeof arg === 'bigint') return arg;
    if (arg instanceof Uint8Array) return arg;
    return JSON.stringify(arg);
  });
}

function rowsToResultSet(rows: Record<string, unknown>[]): SqlResultSet {
  if (!rows.length) {
    return { columnNames: [], columnTypes: [], rows: [] };
  }
  const columnNames = Object.keys(rows[0]!);
  const columnTypes: ColumnType[] = columnNames.map((name) => {
    for (const row of rows) {
      const val = row[name];
      if (val !== null && val !== undefined) return inferColumnType(val);
    }
    return ColumnTypeEnum.Text;
  });
  const matrix = rows.map((row) => columnNames.map((name) => row[name] ?? null));
  return { columnNames, columnTypes, rows: matrix };
}

class NodeSqliteAdapter implements SqlDriverAdapter {
  readonly provider = 'sqlite' as const;
  readonly adapterName = 'node-sqlite';

  constructor(private readonly db: DatabaseSync) {}

  async queryRaw(query: SqlQuery): Promise<SqlResultSet> {
    const stmt = this.db.prepare(query.sql);
    const args = normalizeSqlArgs(query.args);
    const rows = stmt.all(...args) as Record<string, unknown>[];
    return rowsToResultSet(rows);
  }

  async executeRaw(query: SqlQuery): Promise<number> {
    const stmt = this.db.prepare(query.sql);
    const args = normalizeSqlArgs(query.args);
    const info = stmt.run(...args);
    return Number(info.changes ?? 0);
  }

  async executeScript(script: string): Promise<void> {
    this.db.exec(script);
  }

  async startTransaction(): Promise<Transaction> {
    this.db.exec('BEGIN');
    const options: TransactionOptions = { usePhantomQuery: false };
    return {
      provider: 'sqlite',
      adapterName: this.adapterName,
      options,
      queryRaw: (q) => this.queryRaw(q),
      executeRaw: (q) => this.executeRaw(q),
      commit: async () => {
        this.db.exec('COMMIT');
      },
      rollback: async () => {
        this.db.exec('ROLLBACK');
      },
    };
  }

  async dispose(): Promise<void> {
    this.db.close();
  }
}

export class NodeSqliteAdapterFactory implements SqlDriverAdapterFactory {
  readonly provider = 'sqlite' as const;
  readonly adapterName = 'node-sqlite';

  constructor(private readonly db: DatabaseSync) {}

  async connect(): Promise<SqlDriverAdapter> {
    return new NodeSqliteAdapter(this.db);
  }
}

interface D1QueryResponse {
  success: boolean;
  errors?: Array<{ message: string }>;
  result?: Array<{
    success: boolean;
    results?: Record<string, unknown>[];
    meta?: { changes?: number };
  }>;
}

class CloudflareD1HttpAdapter implements SqlDriverAdapter {
  readonly provider = 'sqlite' as const;
  readonly adapterName = 'cloudflare-d1-http';

  constructor(
    private readonly cfg: { accountId: string; apiToken: string; databaseId: string },
  ) {}

  private async runD1(sql: string, params: unknown[]): Promise<NonNullable<D1QueryResponse['result']>[number]> {
    const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(this.cfg.accountId)}/d1/database/${encodeURIComponent(this.cfg.databaseId)}/query`;
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.cfg.apiToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ sql, params: normalizeSqlArgs(params) }),
    });
    const body = (await res.json()) as D1QueryResponse;
    if (!res.ok || !body.success || !body.result?.[0]?.success) {
      const msg = body.errors?.map((e) => e.message).join('; ') || `D1 HTTP ${res.status}`;
      throw new Error(`Cloudflare D1 query failed: ${msg}`);
    }
    return body.result[0]!;
  }

  async queryRaw(query: SqlQuery): Promise<SqlResultSet> {
    const result = await this.runD1(query.sql, query.args);
    return rowsToResultSet(result.results ?? []);
  }

  async executeRaw(query: SqlQuery): Promise<number> {
    const result = await this.runD1(query.sql, query.args);
    return Number(result.meta?.changes ?? 0);
  }

  async executeScript(script: string): Promise<void> {
    const statements = script
      .split(';')
      .map((s) => s.trim())
      .filter(Boolean);
    for (const sql of statements) {
      await this.runD1(sql, []);
    }
  }

  async startTransaction(): Promise<Transaction> {
    const options: TransactionOptions = { usePhantomQuery: true };
    return {
      provider: 'sqlite',
      adapterName: this.adapterName,
      options,
      queryRaw: (q) => this.queryRaw(q),
      executeRaw: (q) => this.executeRaw(q),
      commit: async () => {},
      rollback: async () => {},
    };
  }

  async dispose(): Promise<void> {}
}

export class CloudflareD1HttpAdapterFactory implements SqlDriverAdapterFactory {
  readonly provider = 'sqlite' as const;
  readonly adapterName = 'cloudflare-d1-http';

  constructor(
    private readonly cfg: { accountId: string; apiToken: string; databaseId: string },
  ) {}

  async connect(): Promise<SqlDriverAdapter> {
    return new CloudflareD1HttpAdapter(this.cfg);
  }
}
