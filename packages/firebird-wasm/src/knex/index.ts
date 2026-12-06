/**
 * knex/index.ts – Knex.js QueryBuilder, SchemaBuilder & Dialect Client Adapter
 * (`createFirebirdKnexClient`, `normalizeKnexQuery`) (`M37 Item 5`).
 *
 * Completes the 7-tool TypeScript SQL/ORM ecosystem (Kysely, Drizzle, Prisma,
 * TypeORM, Sequelize, MikroORM, and Knex.js).
 */

import type { ConnectionPool } from '../typeorm';
import type { QueryParams, QueryResult, Row } from '../types';

export interface KnexDatabaseExecutor {
  query<T extends Row = Row>(sql: string, params?: QueryParams): Promise<QueryResult<T>>;
  execute?(sql: string, params?: QueryParams): Promise<{ affectedRows: number }>;
  exec?(sql: string, params?: QueryParams): Promise<unknown>;
  transaction?<T>(
    fn: (tx: KnexDatabaseExecutor & { rollback?(): Promise<void> }) => Promise<T>,
  ): Promise<T>;
}

export interface KnexColumnChain {
  primary(): KnexColumnChain;
  notNullable(): KnexColumnChain;
  nullable(): KnexColumnChain;
  defaultTo(val: string | number | boolean): KnexColumnChain;
}

export interface KnexTableBuilder {
  increments(name?: string): KnexColumnChain;
  integer(name: string): KnexColumnChain;
  bigInteger(name: string): KnexColumnChain;
  string(name: string, length?: number): KnexColumnChain;
  text(name: string): KnexColumnChain;
  float(name: string): KnexColumnChain;
  boolean(name: string): KnexColumnChain;
}

export interface KnexSchemaBuilder {
  hasTable(tableName: string): Promise<boolean>;
  createTable(tableName: string, callback: (table: KnexTableBuilder) => void): Promise<void>;
  dropTableIfExists(tableName: string): Promise<void>;
}

export interface KnexQueryBuilder<TRow extends Row = Row> extends PromiseLike<TRow[]> {
  select(...columns: string[]): KnexQueryBuilder<TRow>;
  where(
    colOrObj: string | Record<string, unknown>,
    opOrVal?: unknown,
    maybeVal?: unknown,
  ): KnexQueryBuilder<TRow>;
  whereIn(column: string, values: readonly unknown[]): KnexQueryBuilder<TRow>;
  orderBy(column: string, direction?: 'asc' | 'desc' | 'ASC' | 'DESC'): KnexQueryBuilder<TRow>;
  limit(n: number): KnexQueryBuilder<TRow>;
  offset(n: number): KnexQueryBuilder<TRow>;
  first(): Promise<TRow | undefined>;
  count(column?: string): Promise<Array<{ count: number }>>;
  insert(data: Record<string, unknown> | ReadonlyArray<Record<string, unknown>>): Promise<number>;
  update(data: Record<string, unknown>): Promise<number>;
  del(): Promise<number>;
  delete(): Promise<number>;
  toSQL(): { sql: string; bindings: unknown[] };
}

export interface FirebirdKnexClient {
  <TRow extends Row = Row>(tableName: string): KnexQueryBuilder<TRow>;
  readonly clientName: 'firebird-wasm';
  readonly schema: KnexSchemaBuilder;
  raw<T extends Row = Row>(
    sql: string,
    bindings?: readonly unknown[] | Record<string, unknown>,
  ): Promise<QueryResult<T>>;
  transaction<T>(fn: (trx: FirebirdKnexClient) => Promise<T>): Promise<T>;
  destroy(): Promise<void>;
}

/**
 * Normalize Knex SQL (`:named` bindings, backticks, `LIMIT N OFFSET M` -> Firebird `ROWS`) (`M37 Item 5`).
 */
export function normalizeKnexQuery(
  rawSql: string,
  bindings?: readonly unknown[] | Record<string, unknown>,
): { sql: string; params: unknown[] } {
  let sql = rawSql.replace(/`([^`]+)`/g, '"$1"');
  const params: unknown[] = [];

  if (bindings && !Array.isArray(bindings) && typeof bindings === 'object') {
    const map = bindings as Record<string, unknown>;
    sql = sql.replace(/:([a-zA-Z_][a-zA-Z0-9_]*)/g, (_m, k: string) => {
      params.push(map[k] ?? null);
      return '?';
    });
  } else if (Array.isArray(bindings)) {
    params.push(...bindings);
  }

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
  src: KnexDatabaseExecutor | ConnectionPool<KnexDatabaseExecutor>,
): src is ConnectionPool<KnexDatabaseExecutor> {
  return typeof (src as ConnectionPool<KnexDatabaseExecutor>).acquire === 'function';
}

function safeIdent(name: string): string {
  const cleaned = name.trim().toUpperCase();
  if (!/^[A-Z_][A-Z0-9_$]*$/.test(cleaned)) {
    throw new Error(`Invalid SQL identifier: ${name}`);
  }
  return cleaned;
}

function lowerKeys<TRow extends Row>(row: Row): TRow {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    out[k.toLowerCase()] = v;
  }
  return out as TRow;
}

/**
 * Create a fluent Knex.js query & schema builder backed by `FirebirdDatabase` or `ConnectionPool` (`M37 Item 5`).
 */
export function createFirebirdKnexClient(
  dbOrPool: KnexDatabaseExecutor | ConnectionPool<KnexDatabaseExecutor>,
): FirebirdKnexClient {
  const withConn = async <R>(fn: (conn: KnexDatabaseExecutor) => Promise<R>): Promise<R> => {
    if (isPool(dbOrPool)) return dbOrPool.withConnection(fn);
    return fn(dbOrPool);
  };

  const execMut = async (
    conn: KnexDatabaseExecutor,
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

  const makeClientForExecutor = (
    runFn: <R>(fn: (conn: KnexDatabaseExecutor) => Promise<R>) => Promise<R>,
  ): FirebirdKnexClient => {
    const queryTable = <TRow extends Row = Row>(tableName: string): KnexQueryBuilder<TRow> => {
      const tbl = safeIdent(tableName);
      let selectCols: string[] = [];
      const wheres: string[] = [];
      const bindings: unknown[] = [];
      const orders: string[] = [];
      let limitVal: number | undefined;
      let offsetVal = 0;

      const compileSelect = () => {
        const proj =
          selectCols.length === 0
            ? '*'
            : selectCols
                .map((c) => (c === '*' ? '*' : `"${safeIdent(c)}"`))
                .join(', ');
        let sql = `SELECT ${proj} FROM "${tbl}"`;
        if (wheres.length > 0) sql += ` WHERE ${wheres.join(' AND ')}`;
        if (orders.length > 0) sql += ` ORDER BY ${orders.join(', ')}`;
        if (limitVal !== undefined) {
          sql += ` ROWS ${offsetVal + 1} TO ${offsetVal + limitVal}`;
        }
        return { sql, bindings: [...bindings] };
      };

      const executeSelect = (): Promise<TRow[]> => {
        const { sql, bindings: params } = compileSelect();
        return runFn(async (conn) => {
          const res = await conn.query<Row>(sql, params as QueryParams);
          return res.rows.map((r) => lowerKeys<TRow>(r));
        });
      };

      const qb: KnexQueryBuilder<TRow> = {
        select(...columns) {
          selectCols = [...selectCols, ...columns];
          return qb;
        },

        where(colOrObj, opOrVal, maybeVal) {
          if (typeof colOrObj === 'object' && colOrObj !== null) {
            for (const [k, v] of Object.entries(colOrObj)) {
              const col = safeIdent(k);
              if (v === null) {
                wheres.push(`"${col}" IS NULL`);
              } else {
                wheres.push(`"${col}" = ?`);
                bindings.push(v);
              }
            }
            return qb;
          }
          const col = safeIdent(colOrObj);
          if (maybeVal === undefined) {
            if (opOrVal === null) {
              wheres.push(`"${col}" IS NULL`);
            } else {
              wheres.push(`"${col}" = ?`);
              bindings.push(opOrVal);
            }
          } else {
            const op = String(opOrVal).trim().toUpperCase();
            wheres.push(`"${col}" ${op} ?`);
            bindings.push(maybeVal);
          }
          return qb;
        },

        whereIn(column, values) {
          const col = safeIdent(column);
          if (values.length === 0) {
            wheres.push('1 = 0');
            return qb;
          }
          wheres.push(`"${col}" IN (${values.map(() => '?').join(', ')})`);
          bindings.push(...values);
          return qb;
        },

        orderBy(column, direction = 'ASC') {
          const dir = direction.toUpperCase() === 'DESC' ? 'DESC' : 'ASC';
          orders.push(`"${safeIdent(column)}" ${dir}`);
          return qb;
        },

        limit(n) {
          limitVal = n;
          return qb;
        },

        offset(n) {
          offsetVal = n;
          return qb;
        },

        async first() {
          limitVal = 1;
          const rows = await executeSelect();
          return rows[0];
        },

        async count(column = '*') {
          const expr = column === '*' ? '*' : `"${safeIdent(column)}"`;
          const whereClause = wheres.length > 0 ? ` WHERE ${wheres.join(' AND ')}` : '';
          return runFn(async (conn) => {
            const res = await conn.query<Record<string, unknown>>(
              `SELECT COUNT(${expr}) AS CNT FROM "${tbl}"${whereClause}`,
              bindings as QueryParams,
            );
            return [{ count: Number(res.rows[0]?.CNT ?? res.rows[0]?.cnt ?? 0) }];
          });
        },

        async insert(data) {
          const rows = Array.isArray(data) ? data : [data];
          let affected = 0;
          await runFn(async (conn) => {
            for (const row of rows) {
              const entries = Object.entries(row);
              const cols = entries.map(([k]) => `"${safeIdent(k)}"`).join(', ');
              const vals = entries.map(([, v]) => v ?? null);
              affected += await execMut(
                conn,
                `INSERT INTO "${tbl}" (${cols}) VALUES (${entries.map(() => '?').join(', ')})`,
                vals,
              );
            }
          });
          return affected;
        },

        async update(data) {
          const entries = Object.entries(data);
          if (entries.length === 0) return 0;
          const setSql = entries.map(([k]) => `"${safeIdent(k)}" = ?`).join(', ');
          const setVals = entries.map(([, v]) => v ?? null);
          const whereClause = wheres.length > 0 ? ` WHERE ${wheres.join(' AND ')}` : '';
          return runFn((conn) =>
            execMut(conn, `UPDATE "${tbl}" SET ${setSql}${whereClause}`, [...setVals, ...bindings]),
          );
        },

        async del() {
          const whereClause = wheres.length > 0 ? ` WHERE ${wheres.join(' AND ')}` : '';
          return runFn((conn) => execMut(conn, `DELETE FROM "${tbl}"${whereClause}`, bindings));
        },

        delete() {
          return qb.del();
        },

        toSQL() {
          return compileSelect();
        },

        then<TResult1 = TRow[], TResult2 = never>(
          onfulfilled?: ((value: TRow[]) => TResult1 | PromiseLike<TResult1>) | null,
          onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
        ): Promise<TResult1 | TResult2> {
          return executeSelect().then(onfulfilled, onrejected);
        },
      };

      return qb;
    };

    const schema: KnexSchemaBuilder = {
      async hasTable(tableName) {
        const tbl = safeIdent(tableName);
        return runFn(async (conn) => {
          const res = await conn.query<Record<string, unknown>>(
            'SELECT COUNT(*) AS CNT FROM RDB$RELATIONS WHERE TRIM(RDB$RELATION_NAME) = ?',
            [tbl],
          );
          return Number(res.rows[0]?.CNT ?? res.rows[0]?.cnt ?? 0) > 0;
        });
      },

      async createTable(tableName, callback) {
        const tbl = safeIdent(tableName);
        const defs: Array<{
          col: string;
          sqlType: string;
          pk: boolean;
          identity: boolean;
          notNull: boolean;
          defVal?: string | number | boolean;
        }> = [];

        const addCol = (col: string, sqlType: string, identity = false): KnexColumnChain => {
          const item = {
            col: safeIdent(col),
            sqlType,
            pk: identity,
            identity,
            notNull: identity,
            defVal: undefined as string | number | boolean | undefined,
          };
          defs.push(item);
          const chain: KnexColumnChain = {
            primary() {
              item.pk = true;
              item.notNull = true;
              return chain;
            },
            notNullable() {
              item.notNull = true;
              return chain;
            },
            nullable() {
              item.notNull = false;
              return chain;
            },
            defaultTo(val) {
              item.defVal = val;
              return chain;
            },
          };
          return chain;
        };

        callback({
          increments: (name = 'id') => addCol(name, 'INTEGER', true),
          integer: (name) => addCol(name, 'INTEGER'),
          bigInteger: (name) => addCol(name, 'BIGINT'),
          string: (name, length = 255) => addCol(name, `VARCHAR(${length})`),
          text: (name) => addCol(name, 'BLOB SUB_TYPE TEXT'),
          float: (name) => addCol(name, 'DOUBLE PRECISION'),
          boolean: (name) => addCol(name, 'BOOLEAN'),
        });

        const colParts = defs.map((d) => {
          const idClause = d.identity ? ' GENERATED BY DEFAULT AS IDENTITY' : '';
          const defClause =
            d.defVal !== undefined
              ? ` DEFAULT ${typeof d.defVal === 'string' ? `'${d.defVal.replace(/'/g, "''")}'` : String(d.defVal)}`
              : '';
          const nnClause = d.notNull ? ' NOT NULL' : '';
          const pkClause = d.pk ? ' PRIMARY KEY' : '';
          return `"${d.col}" ${d.sqlType}${idClause}${defClause}${nnClause}${pkClause}`;
        });

        await runFn((conn) => execMut(conn, `CREATE TABLE "${tbl}" (${colParts.join(', ')})`, []));
      },

      async dropTableIfExists(tableName) {
        if (await schema.hasTable(tableName)) {
          const tbl = safeIdent(tableName);
          await runFn((conn) => execMut(conn, `DROP TABLE "${tbl}"`, []));
        }
      },
    };

    return Object.assign(queryTable, {
      clientName: 'firebird-wasm' as const,
      schema,
      async raw<T extends Row = Row>(
        sql: string,
        bindings?: readonly unknown[] | Record<string, unknown>,
      ): Promise<QueryResult<T>> {
        const norm = normalizeKnexQuery(sql, bindings);
        return runFn((conn) => conn.query<T>(norm.sql, norm.params as QueryParams));
      },
      async transaction<T>(fn: (trx: FirebirdKnexClient) => Promise<T>): Promise<T> {
        return runFn(async (conn) => {
          if (typeof conn.transaction === 'function') {
            return conn.transaction((txConn) => {
              const trxClient = makeClientForExecutor((inner) => inner(txConn));
              return fn(trxClient);
            });
          }
          const trxClient = makeClientForExecutor((inner) => inner(conn));
          return fn(trxClient);
        });
      },
      async destroy() {
        if (isPool(dbOrPool)) {
          await dbOrPool.drain();
        }
      },
    });
  };

  return makeClientForExecutor(withConn);
}
