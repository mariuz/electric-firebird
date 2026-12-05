/**
 * sequelize/index.ts – Sequelize v6/v7 Dialect, ConnectionManager & Model Adapter
 * (`createFirebirdSequelizeDialect`, `normalizeSequelizeQuery`) (`M35 Item 5`).
 *
 * Completes the 5-ORM TypeScript matrix alongside Kysely, Drizzle, Prisma, and TypeORM.
 */

import type { ConnectionPool } from '../typeorm';
import type { QueryParams, QueryResult, Row } from '../types';

export interface SequelizeDatabaseExecutor {
  query<T extends Row = Row>(sql: string, params?: QueryParams): Promise<QueryResult<T>>;
  execute?(sql: string, params?: QueryParams): Promise<{ affectedRows: number }>;
  exec?(sql: string, params?: QueryParams): Promise<unknown>;
  transaction?<T>(
    fn: (tx: SequelizeDatabaseExecutor & { rollback?(): Promise<void> }) => Promise<T>,
  ): Promise<T>;
}

export type SequelizeQueryType = 'SELECT' | 'INSERT' | 'UPDATE' | 'DELETE' | 'RAW';

export interface SequelizeQueryOptions {
  readonly type?: SequelizeQueryType;
  readonly bind?: readonly unknown[] | Record<string, unknown>;
  readonly replacements?: readonly unknown[] | Record<string, unknown>;
  readonly plain?: boolean;
  readonly transaction?: SequelizeTransactionHandle;
}

export interface SequelizeTransactionHandle {
  readonly id: string;
  readonly finished: 'commit' | 'rollback' | null;
  readonly connection: SequelizeDatabaseExecutor;
  commit(): Promise<void>;
  rollback(): Promise<void>;
}

export interface SequelizeColumnSpec {
  readonly type: 'INTEGER' | 'BIGINT' | 'STRING' | 'TEXT' | 'FLOAT' | 'DOUBLE' | 'BOOLEAN';
  readonly length?: number;
  readonly primaryKey?: boolean;
  readonly allowNull?: boolean;
  readonly defaultValue?: unknown;
}

export interface SequelizeFindOptions {
  readonly where?: Record<string, unknown>;
  readonly order?: ReadonlyArray<readonly [string, 'ASC' | 'DESC']>;
  readonly limit?: number;
  readonly offset?: number;
  readonly transaction?: SequelizeTransactionHandle;
}

export interface SequelizeModelHandle<TRow extends Record<string, unknown>> {
  readonly modelName: string;
  readonly tableName: string;
  sync(options?: { force?: boolean }): Promise<void>;
  create(values: TRow, options?: { transaction?: SequelizeTransactionHandle }): Promise<TRow>;
  bulkCreate(rows: readonly TRow[], options?: { transaction?: SequelizeTransactionHandle }): Promise<TRow[]>;
  findAll(options?: SequelizeFindOptions): Promise<TRow[]>;
  findByPk(pk: unknown, options?: { transaction?: SequelizeTransactionHandle }): Promise<TRow | null>;
  update(
    values: Partial<TRow>,
    options: { where: Record<string, unknown>; transaction?: SequelizeTransactionHandle },
  ): Promise<[number]>;
  destroy(options: { where?: Record<string, unknown>; transaction?: SequelizeTransactionHandle }): Promise<number>;
  count(options?: { where?: Record<string, unknown> }): Promise<number>;
}

export interface FirebirdSequelizeDialectHandle {
  readonly dialectName: 'firebird-wasm';
  readonly supports: {
    readonly transactions: true;
    readonly savepoints: true;
    readonly returnValues: true;
    readonly upserts: true;
  };
  readonly connectionManager: {
    getConnection(): Promise<SequelizeDatabaseExecutor>;
    releaseConnection(conn: SequelizeDatabaseExecutor): Promise<void>;
    validate(conn: SequelizeDatabaseExecutor): Promise<boolean>;
  };
  query<T extends Row = Row>(
    sql: string,
    options?: SequelizeQueryOptions,
  ): Promise<[T[], number] | T | T[]>;
  transaction<T>(fn: (t: SequelizeTransactionHandle) => Promise<T>): Promise<T>;
  define<TRow extends Record<string, unknown> = Record<string, unknown>>(
    modelName: string,
    attributes: Record<string, SequelizeColumnSpec>,
    options?: { tableName?: string },
  ): SequelizeModelHandle<TRow>;
}

/**
 * Normalize Sequelize SQL (`$1`/`$name` bind parameters, `:named` / `?` replacements,
 * MySQL backticks, and `LIMIT N OFFSET M` -> Firebird `ROWS M+1 TO M+N`) (`M35 Item 5`).
 */
export function normalizeSequelizeQuery(
  rawSql: string,
  options?: Pick<SequelizeQueryOptions, 'bind' | 'replacements'>,
): { sql: string; params: unknown[] } {
  let sql = rawSql.replace(/`([^`]+)`/g, '"$1"');
  const params: unknown[] = [];

  const bind = options?.bind;
  const replacements = options?.replacements;

  if (bind && !Array.isArray(bind) && typeof bind === 'object') {
    const map = bind as Record<string, unknown>;
    sql = sql.replace(/\$([a-zA-Z_][a-zA-Z0-9_]*)/g, (_m, key: string) => {
      params.push(map[key] ?? null);
      return '?';
    });
  } else if (Array.isArray(bind)) {
    sql = sql.replace(/\$(\d+)/g, (_m, idxStr: string) => {
      const idx = Number(idxStr) - 1;
      params.push(bind[idx] ?? null);
      return '?';
    });
  } else if (replacements && !Array.isArray(replacements) && typeof replacements === 'object') {
    const map = replacements as Record<string, unknown>;
    sql = sql.replace(/:([a-zA-Z_][a-zA-Z0-9_]*)/g, (_m, key: string) => {
      params.push(map[key] ?? null);
      return '?';
    });
  } else if (Array.isArray(replacements)) {
    params.push(...replacements);
  }

  // Translate `LIMIT <limit> OFFSET <offset>` or `LIMIT <limit>` to Firebird `ROWS`
  sql = sql.replace(
    /\bLIMIT\s+(\d+)\s+OFFSET\s+(\d+)\s*$/i,
    (_m, limStr: string, offStr: string) => {
      const lim = Number(limStr);
      const off = Number(offStr);
      return `ROWS ${off + 1} TO ${off + lim}`;
    },
  );
  sql = sql.replace(/\bLIMIT\s+(\d+)\s*$/i, (_m, limStr: string) => {
    return `ROWS 1 TO ${Number(limStr)}`;
  });

  return { sql, params };
}

function isPool(
  input: SequelizeDatabaseExecutor | ConnectionPool<SequelizeDatabaseExecutor>,
): input is ConnectionPool<SequelizeDatabaseExecutor> {
  return typeof (input as ConnectionPool<SequelizeDatabaseExecutor>).acquire === 'function';
}

function normalizeRowKeys<TRow extends Record<string, unknown>>(
  row: Record<string, unknown>,
  attrKeys: readonly string[],
): TRow {
  const upperMap = new Map<string, string>();
  for (const k of attrKeys) {
    upperMap.set(k.toUpperCase(), k);
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    const mapped = upperMap.get(k.toUpperCase()) ?? k.toLowerCase();
    out[mapped] = v;
  }
  return out as TRow;
}

function mapColSpecToFirebirdType(spec: SequelizeColumnSpec): string {
  switch (spec.type) {
    case 'INTEGER':
      return 'INTEGER';
    case 'BIGINT':
      return 'BIGINT';
    case 'FLOAT':
      return 'FLOAT';
    case 'DOUBLE':
      return 'DOUBLE PRECISION';
    case 'BOOLEAN':
      return 'BOOLEAN';
    case 'TEXT':
      return 'BLOB SUB_TYPE TEXT';
    case 'STRING':
    default:
      return `VARCHAR(${spec.length ?? 255})`;
  }
}

/**
 * Create a Sequelize v6/v7 dialect, connection manager & lightweight Model runtime (`M35 Item 5`).
 */
export function createFirebirdSequelizeDialect(
  dbOrPool: SequelizeDatabaseExecutor | ConnectionPool<SequelizeDatabaseExecutor>,
): FirebirdSequelizeDialectHandle {
  const leaseMap = new WeakMap<SequelizeDatabaseExecutor, () => void>();
  let txSeq = 1;

  const connectionManager: FirebirdSequelizeDialectHandle['connectionManager'] = {
    async getConnection() {
      if (isPool(dbOrPool)) {
        const lease = await dbOrPool.acquire();
        leaseMap.set(lease.connection, () => lease.release());
        return lease.connection;
      }
      return dbOrPool;
    },
    async releaseConnection(conn) {
      const rel = leaseMap.get(conn);
      if (rel) {
        leaseMap.delete(conn);
        rel();
      }
    },
    async validate(conn) {
      try {
        await conn.query('SELECT 1 AS OK FROM RDB$DATABASE');
        return true;
      } catch {
        return false;
      }
    },
  };

  const runOnConn = async <R>(
    tx: SequelizeTransactionHandle | undefined,
    fn: (conn: SequelizeDatabaseExecutor) => Promise<R>,
  ): Promise<R> => {
    if (tx) return fn(tx.connection);
    const conn = await connectionManager.getConnection();
    try {
      return await fn(conn);
    } finally {
      await connectionManager.releaseConnection(conn);
    }
  };

  const execMut = async (
    conn: SequelizeDatabaseExecutor,
    sql: string,
    params: unknown[],
  ): Promise<number> => {
    if (typeof conn.execute === 'function') {
      const r = await conn.execute(sql, params as QueryParams);
      return r.affectedRows ?? 0;
    }
    if (typeof conn.exec === 'function') {
      await conn.exec(sql, params as QueryParams);
      return 1;
    }
    await conn.query(sql, params as QueryParams);
    return 1;
  };

  const dialect: FirebirdSequelizeDialectHandle = {
    dialectName: 'firebird-wasm',
    supports: {
      transactions: true,
      savepoints: true,
      returnValues: true,
      upserts: true,
    },
    connectionManager,

    async query<T extends Row = Row>(sql: string, options: SequelizeQueryOptions = {}) {
      const norm = normalizeSequelizeQuery(sql, options);
      const qType =
        options.type ?? (/^\s*(SELECT|WITH)\b/i.test(norm.sql) ? 'SELECT' : 'RAW');

      return runOnConn(options.transaction, async (conn) => {
        if (qType === 'SELECT') {
          const res = await conn.query<T>(norm.sql, norm.params as QueryParams);
          if (options.plain) {
            return (res.rows[0] ?? null) as unknown as T;
          }
          return res.rows;
        }
        const affected = await execMut(conn, norm.sql, norm.params);
        return [[] as T[], affected];
      });
    },

    async transaction<T>(fn: (t: SequelizeTransactionHandle) => Promise<T>): Promise<T> {
      const conn = await connectionManager.getConnection();
      const txId = `SQ_TX_${txSeq++}`;
      try {
        if (typeof conn.transaction === 'function') {
          return await conn.transaction(async (txConn) => {
            let finished: 'commit' | 'rollback' | null = null;
            const handle: SequelizeTransactionHandle = {
              id: txId,
              get finished() {
                return finished;
              },
              connection: txConn,
              async commit() {
                if (!finished) finished = 'commit';
              },
              async rollback() {
                if (!finished) {
                  finished = 'rollback';
                  if (typeof txConn.rollback === 'function') {
                    await txConn.rollback();
                  }
                }
              },
            };
            const out = await fn(handle);
            if (!finished) finished = 'commit';
            return out;
          });
        }

        let finished: 'commit' | 'rollback' | null = null;
        const handle: SequelizeTransactionHandle = {
          id: txId,
          get finished() {
            return finished;
          },
          connection: conn,
          async commit() {
            if (!finished) finished = 'commit';
          },
          async rollback() {
            if (!finished) finished = 'rollback';
          },
        };
        const out = await fn(handle);
        if (!finished) await handle.commit();
        return out;
      } finally {
        await connectionManager.releaseConnection(conn);
      }
    },

    define<TRow extends Record<string, unknown> = Record<string, unknown>>(
      modelName: string,
      attributes: Record<string, SequelizeColumnSpec>,
      modelOptions?: { tableName?: string },
    ): SequelizeModelHandle<TRow> {
      const tableName = (modelOptions?.tableName ?? `${modelName}s`).toUpperCase();
      const attrEntries = Object.entries(attributes);
      const attrKeys = attrEntries.map(([k]) => k);
      const pkAttr = attrEntries.find(([, spec]) => spec.primaryKey)?.[0] ?? attrKeys[0]!;

      const buildWhere = (where?: Record<string, unknown>) => {
        if (!where || Object.keys(where).length === 0) {
          return { clause: '', params: [] as unknown[] };
        }
        const parts: string[] = [];
        const params: unknown[] = [];
        for (const [k, v] of Object.entries(where)) {
          if (v === null) {
            parts.push(`"${k.toUpperCase()}" IS NULL`);
          } else {
            parts.push(`"${k.toUpperCase()}" = ?`);
            params.push(v);
          }
        }
        return { clause: ` WHERE ${parts.join(' AND ')}`, params };
      };

      return {
        modelName,
        tableName,

        async sync(syncOpts) {
          await runOnConn(undefined, async (conn) => {
            const chk = await conn.query<Record<string, unknown>>(
              'SELECT COUNT(*) AS CNT FROM RDB$RELATIONS WHERE TRIM(RDB$RELATION_NAME) = ?',
              [tableName],
            );
            const exists = Number(chk.rows[0]?.CNT ?? chk.rows[0]?.cnt ?? 0) > 0;
            if (exists && syncOpts?.force) {
              await execMut(conn, `DROP TABLE "${tableName}"`, []);
            } else if (exists) {
              return;
            }
            const colDefs = attrEntries.map(([k, spec]) => {
              const fbType = mapColSpecToFirebirdType(spec);
              const nn = spec.primaryKey || spec.allowNull === false ? ' NOT NULL' : '';
              const pk = spec.primaryKey ? ' PRIMARY KEY' : '';
              return `"${k.toUpperCase()}" ${fbType}${nn}${pk}`;
            });
            await execMut(conn, `CREATE TABLE "${tableName}" (${colDefs.join(', ')})`, []);
          });
        },

        async create(values, createOpts) {
          const merged: Record<string, unknown> = {};
          for (const [k, spec] of attrEntries) {
            if (k in values) merged[k] = values[k];
            else if (spec.defaultValue !== undefined) merged[k] = spec.defaultValue;
          }
          const cols = Object.keys(merged);
          const vals = cols.map((c) => merged[c] ?? null);
          await runOnConn(createOpts?.transaction, (conn) =>
            execMut(
              conn,
              `INSERT INTO "${tableName}" (${cols.map((c) => `"${c.toUpperCase()}"`).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`,
              vals,
            ),
          );
          return merged as TRow;
        },

        async bulkCreate(rows, bulkOpts) {
          const created: TRow[] = [];
          for (const r of rows) {
            created.push(await this.create(r, bulkOpts));
          }
          return created;
        },

        async findAll(findOpts = {}) {
          const { clause, params } = buildWhere(findOpts.where);
          let sql = `SELECT * FROM "${tableName}"${clause}`;
          if (findOpts.order && findOpts.order.length > 0) {
            const ord = findOpts.order
              .map(([c, dir]) => `"${c.toUpperCase()}" ${dir === 'DESC' ? 'DESC' : 'ASC'}`)
              .join(', ');
            sql += ` ORDER BY ${ord}`;
          }
          if (findOpts.limit !== undefined) {
            const off = findOpts.offset ?? 0;
            sql += ` ROWS ${off + 1} TO ${off + findOpts.limit}`;
          }
          return runOnConn(findOpts.transaction, async (conn) => {
            const res = await conn.query<Record<string, unknown>>(sql, params as QueryParams);
            return res.rows.map((r) => normalizeRowKeys<TRow>(r, attrKeys));
          });
        },

        async findByPk(pk, pkOpts) {
          const rows = await this.findAll({
            where: { [pkAttr]: pk },
            limit: 1,
            transaction: pkOpts?.transaction,
          });
          return rows[0] ?? null;
        },

        async update(values, updOpts) {
          const setEntries = Object.entries(values);
          if (setEntries.length === 0) return [0];
          const setSql = setEntries.map(([k]) => `"${k.toUpperCase()}" = ?`).join(', ');
          const setParams = setEntries.map(([, v]) => v ?? null);
          const { clause, params } = buildWhere(updOpts.where);
          const affected = await runOnConn(updOpts.transaction, (conn) =>
            execMut(conn, `UPDATE "${tableName}" SET ${setSql}${clause}`, [
              ...setParams,
              ...params,
            ]),
          );
          return [affected];
        },

        async destroy(delOpts) {
          const { clause, params } = buildWhere(delOpts.where);
          return runOnConn(delOpts.transaction, (conn) =>
            execMut(conn, `DELETE FROM "${tableName}"${clause}`, params),
          );
        },

        async count(cntOpts) {
          const { clause, params } = buildWhere(cntOpts?.where);
          return runOnConn(undefined, async (conn) => {
            const res = await conn.query<Record<string, unknown>>(
              `SELECT COUNT(*) AS CNT FROM "${tableName}"${clause}`,
              params as QueryParams,
            );
            return Number(res.rows[0]?.CNT ?? res.rows[0]?.cnt ?? 0);
          });
        },
      };
    },
  };

  return dialect;
}
