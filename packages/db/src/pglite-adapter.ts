import type { PGlite } from '@electric-sql/pglite';
import {
  ColumnTypeEnum,
  DriverAdapterError,
  type ArgType,
  type ColumnType,
  type ConnectionInfo,
  type IsolationLevel,
  type SqlDriverAdapter,
  type SqlDriverAdapterFactory,
  type SqlQuery,
  type SqlQueryable,
  type SqlResultSet,
  type Transaction,
  type TransactionOptions,
} from '@prisma/driver-adapter-utils';

const FIRST_NORMAL_OBJECT_ID = 16384;

function fieldToColumnType(oid: number): ColumnType {
  switch (oid) {
    case 21: // int2
    case 23: // int4
      return ColumnTypeEnum.Int32;
    case 20: // int8
    case 26: // oid
      return ColumnTypeEnum.Int64;
    case 700: // float4
      return ColumnTypeEnum.Float;
    case 701: // float8
      return ColumnTypeEnum.Double;
    case 16: // bool
      return ColumnTypeEnum.Boolean;
    case 1082: // date
      return ColumnTypeEnum.Date;
    case 1083: // time
    case 1266: // timetz
      return ColumnTypeEnum.Time;
    case 1114: // timestamp
    case 1184: // timestamptz
      return ColumnTypeEnum.DateTime;
    case 1700: // numeric
    case 790: // money
      return ColumnTypeEnum.Numeric;
    case 114: // json
    case 3802: // jsonb
      return ColumnTypeEnum.Json;
    case 2950: // uuid
      return ColumnTypeEnum.Uuid;
    case 17: // bytea
      return ColumnTypeEnum.Bytes;
    case 18: // char
    case 19: // name
    case 25: // text
    case 1042: // bpchar
    case 1043: // varchar
    case 142: // xml
    case 869: // inet
    case 650: // cidr
      return ColumnTypeEnum.Text;
    case 1005: // int2[]
    case 1007: // int4[]
      return ColumnTypeEnum.Int32Array;
    case 1016: // int8[]
    case 1028: // oid[]
      return ColumnTypeEnum.Int64Array;
    case 1021: // float4[]
      return ColumnTypeEnum.FloatArray;
    case 1022: // float8[]
      return ColumnTypeEnum.DoubleArray;
    case 1231: // numeric[]
      return ColumnTypeEnum.NumericArray;
    case 1000: // bool[]
      return ColumnTypeEnum.BooleanArray;
    case 1009: // text[]
    case 1015: // varchar[]
    case 1014: // bpchar[]
      return ColumnTypeEnum.TextArray;
    case 1182: // date[]
      return ColumnTypeEnum.DateArray;
    case 1115: // timestamp[]
    case 1185: // timestamptz[]
      return ColumnTypeEnum.DateTimeArray;
    case 199: // json[]
    case 3807: // jsonb[]
      return ColumnTypeEnum.JsonArray;
    case 1001: // bytea[]
      return ColumnTypeEnum.BytesArray;
    case 2951: // uuid[]
      return ColumnTypeEnum.UuidArray;
    default:
      if (oid >= FIRST_NORMAL_OBJECT_ID) {
        return ColumnTypeEnum.Text;
      }
      throw new DriverAdapterError({
        kind: 'UnsupportedNativeDataType',
        type: String(oid),
      });
  }
}

function normalizeTimestamp(val: string): string {
  return `${val.replace(' ', 'T')}+00:00`;
}

function normalizeTimestamptz(val: string): string {
  return val.replace(' ', 'T').replace(/[+-]\d{2}(:\d{2})?$/, '+00:00');
}

// Keep raw wire text for types Prisma's client deserializes directly.
const PGLITE_PARSERS: Record<number, (value: string) => unknown> = {
  20: (v) => v, // int8 -> string
  114: (v) => v, // json -> raw JSON string
  3802: (v) => v, // jsonb -> raw JSON string
  1082: (v) => v, // date -> YYYY-MM-DD
  1114: normalizeTimestamp,
  1184: normalizeTimestamptz,
  1700: (v) => v, // numeric -> string
};

function mapArg(arg: unknown, argType?: ArgType): unknown {
  if (arg === null || arg === undefined) return null;
  if (argType?.scalarType === 'datetime' && typeof arg === 'string') {
    return new Date(arg);
  }
  if (argType?.scalarType === 'bytes' && typeof arg === 'string') {
    return Buffer.from(arg, 'base64');
  }
  if (argType?.scalarType === 'json' && typeof arg !== 'string') {
    return JSON.stringify(arg);
  }
  return arg;
}

function convertPgError(error: unknown): DriverAdapterError {
  if (error instanceof DriverAdapterError) return error;
  const err = error as { code?: string; message?: string; detail?: string; column?: string; hint?: string; constraint?: string; table?: string };
  const code = err?.code;
  const originalMessage = err?.message ?? String(error);

  switch (code) {
    case '23505':
      return new DriverAdapterError({
        kind: 'UniqueConstraintViolation',
        constraint: err.constraint ? { index: err.constraint } : undefined,
        table: err.table,
        originalCode: code,
        originalMessage,
      });
    case '23502':
      return new DriverAdapterError({
        kind: 'NullConstraintViolation',
        constraint: err.column ? { fields: [err.column] } : undefined,
        originalCode: code,
        originalMessage,
      });
    case '23503':
      return new DriverAdapterError({
        kind: 'ForeignKeyConstraintViolation',
        constraint: err.constraint ? { index: err.constraint } : undefined,
        originalCode: code,
        originalMessage,
      });
    case '22001':
      return new DriverAdapterError({
        kind: 'LengthMismatch',
        column: err.column,
        originalCode: code,
        originalMessage,
      });
    case '40001':
      return new DriverAdapterError({
        kind: 'TransactionWriteConflict',
        originalCode: code,
        originalMessage,
      });
    default:
      return new DriverAdapterError({
        kind: 'postgres',
        code: code ?? 'N/A',
        severity: 'ERROR',
        message: originalMessage,
        detail: err?.detail,
        column: err?.column,
        hint: err?.hint,
        originalCode: code,
        originalMessage,
      });
  }
}

class PGliteQueryable implements SqlQueryable {
  readonly provider = 'postgres' as const;
  readonly adapterName = 'bubai-pglite-adapter';

  constructor(protected readonly pglite: PGlite) {}

  async queryRaw(query: SqlQuery): Promise<SqlResultSet> {
    try {
      const values = query.args.map((arg, i) => mapArg(arg, query.argTypes[i]));
      const result = await this.pglite.query<unknown[]>(query.sql, values, {
        rowMode: 'array',
        parsers: PGLITE_PARSERS,
      });
      const columnNames = result.fields.map((f) => f.name);
      const columnTypes = result.fields.map((f) => fieldToColumnType(f.dataTypeID));
      return {
        columnNames,
        columnTypes,
        rows: result.rows,
      };
    } catch (e) {
      throw convertPgError(e);
    }
  }

  async executeRaw(query: SqlQuery): Promise<number> {
    try {
      const values = query.args.map((arg, i) => mapArg(arg, query.argTypes[i]));
      const result = await this.pglite.query(query.sql, values, {
        rowMode: 'array',
        parsers: PGLITE_PARSERS,
      });
      return result.affectedRows ?? 0;
    } catch (e) {
      throw convertPgError(e);
    }
  }
}

class PGliteTransaction extends PGliteQueryable implements Transaction {
  readonly options: TransactionOptions = { usePhantomQuery: false };

  constructor(
    pglite: PGlite,
    private readonly releaseLock: () => void,
  ) {
    super(pglite);
  }

  async commit(): Promise<void> {
    this.releaseLock();
  }

  async rollback(): Promise<void> {
    this.releaseLock();
  }

  async createSavepoint(name: string): Promise<void> {
    await this.executeRaw({ sql: `SAVEPOINT ${name}`, args: [], argTypes: [] });
  }

  async rollbackToSavepoint(name: string): Promise<void> {
    await this.executeRaw({ sql: `ROLLBACK TO SAVEPOINT ${name}`, args: [], argTypes: [] });
  }

  async releaseSavepoint(name: string): Promise<void> {
    await this.executeRaw({ sql: `RELEASE SAVEPOINT ${name}`, args: [], argTypes: [] });
  }
}

class PGliteAdapter extends PGliteQueryable implements SqlDriverAdapter {
  private txTail: Promise<void> = Promise.resolve();

  private acquireTxLock(): Promise<() => void> {
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const prev = this.txTail;
    this.txTail = prev.then(() => next);
    return prev.then(() => release);
  }

  async startTransaction(isolationLevel?: IsolationLevel): Promise<Transaction> {
    const release = await this.acquireTxLock();
    try {
      await this.pglite.query('BEGIN');
      if (isolationLevel) {
        await this.pglite.query(`SET TRANSACTION ISOLATION LEVEL ${isolationLevel}`);
      }
      return new PGliteTransaction(this.pglite, release);
    } catch (e) {
      release();
      throw convertPgError(e);
    }
  }

  async executeScript(script: string): Promise<void> {
    try {
      await this.pglite.exec(script);
    } catch (e) {
      throw convertPgError(e);
    }
  }

  getConnectionInfo(): ConnectionInfo {
    return {
      supportsRelationJoins: true,
    };
  }

  async dispose(): Promise<void> {
    // Lifecycle is owned by openChatDatabase().close()
  }
}

export class PrismaPGlite implements SqlDriverAdapterFactory {
  readonly provider = 'postgres' as const;
  readonly adapterName = 'bubai-pglite-adapter';

  constructor(private readonly pglite: PGlite) {}

  async connect(): Promise<SqlDriverAdapter> {
    return new PGliteAdapter(this.pglite);
  }
}
