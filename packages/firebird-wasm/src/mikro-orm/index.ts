/**
 * mikro-orm/index.ts – MikroORM v6 Driver, Platform & Identity-Map UnitOfWork Adapter
 * (`createFirebirdMikroOrmDriver`, `normalizeMikroOrmQuery`) (`M36 Item 5`).
 *
 * Completes the 6-ORM TypeScript matrix alongside Kysely, Drizzle, Prisma, TypeORM, and Sequelize.
 */

import type { ConnectionPool } from '../typeorm';
import type { QueryParams, QueryResult, Row } from '../types';

export interface MikroOrmDatabaseExecutor {
  query<T extends Row = Row>(sql: string, params?: QueryParams): Promise<QueryResult<T>>;
  execute?(sql: string, params?: QueryParams): Promise<{ affectedRows: number }>;
  exec?(sql: string, params?: QueryParams): Promise<unknown>;
  transaction?<T>(
    fn: (tx: MikroOrmDatabaseExecutor & { rollback?(): Promise<void> }) => Promise<T>,
  ): Promise<T>;
}

export interface MikroOrmEntityProperty {
  readonly type: 'number' | 'bigint' | 'string' | 'text' | 'boolean' | 'float';
  readonly primary?: boolean;
  readonly nullable?: boolean;
  readonly length?: number;
}

export interface MikroOrmEntitySchema<TEntity extends Record<string, unknown> = Record<string, unknown>> {
  readonly name: string;
  readonly tableName?: string;
  readonly properties: Readonly<Record<keyof TEntity & string, MikroOrmEntityProperty>>;
}

export interface MikroOrmQueryResultMeta {
  readonly affectedRows: number;
  readonly insertId?: unknown;
  readonly rows?: readonly Row[];
}

export interface MikroOrmUnitOfWorkHandle {
  persist<TEntity extends Record<string, unknown>>(
    schema: MikroOrmEntitySchema<TEntity>,
    entity: TEntity,
  ): TEntity;
  remove<TEntity extends Record<string, unknown>>(
    schema: MikroOrmEntitySchema<TEntity>,
    entity: TEntity,
  ): void;
  getManaged<TEntity extends Record<string, unknown>>(
    schema: MikroOrmEntitySchema<TEntity>,
    pk: unknown,
  ): TEntity | undefined;
  flush(): Promise<{ inserted: number; updated: number; deleted: number }>;
  clear(): void;
}

export interface FirebirdMikroOrmDriverHandle {
  readonly platform: {
    readonly name: 'firebird-wasm';
    readonly supportsTransactions: true;
    quoteIdentifier(id: string): string;
  };
  ensureSchema(entities: ReadonlyArray<MikroOrmEntitySchema<never> | MikroOrmEntitySchema<Record<string, unknown>>>): Promise<void>;
  execute<T extends Row = Row>(
    sql: string,
    params?: readonly unknown[],
    method?: 'all' | 'get' | 'run',
    ctx?: MikroOrmDatabaseExecutor,
  ): Promise<T[] | T | null | MikroOrmQueryResultMeta>;
  transactional<T>(
    cb: (ctx: MikroOrmDatabaseExecutor) => Promise<T>,
    options?: { ctx?: MikroOrmDatabaseExecutor },
  ): Promise<T>;
  find<TEntity extends Record<string, unknown>>(
    schema: MikroOrmEntitySchema<TEntity>,
    where?: Partial<TEntity>,
    options?: { orderBy?: Partial<Record<keyof TEntity & string, 'ASC' | 'DESC'>>; limit?: number; offset?: number; ctx?: MikroOrmDatabaseExecutor },
  ): Promise<TEntity[]>;
  findOne<TEntity extends Record<string, unknown>>(
    schema: MikroOrmEntitySchema<TEntity>,
    where: Partial<TEntity>,
    options?: { ctx?: MikroOrmDatabaseExecutor },
  ): Promise<TEntity | null>;
  nativeInsert<TEntity extends Record<string, unknown>>(
    schema: MikroOrmEntitySchema<TEntity>,
    data: TEntity,
    options?: { ctx?: MikroOrmDatabaseExecutor },
  ): Promise<MikroOrmQueryResultMeta>;
  nativeUpdate<TEntity extends Record<string, unknown>>(
    schema: MikroOrmEntitySchema<TEntity>,
    where: Partial<TEntity>,
    data: Partial<TEntity>,
    options?: { ctx?: MikroOrmDatabaseExecutor },
  ): Promise<MikroOrmQueryResultMeta>;
  nativeDelete<TEntity extends Record<string, unknown>>(
    schema: MikroOrmEntitySchema<TEntity>,
    where: Partial<TEntity>,
    options?: { ctx?: MikroOrmDatabaseExecutor },
  ): Promise<MikroOrmQueryResultMeta>;
  createUnitOfWork(): MikroOrmUnitOfWorkHandle;
}

/**
 * Normalize MikroORM / Knex-generated SQL (`$1..$n`, backticks, `LIMIT N OFFSET M` -> `ROWS`) (`M36 Item 5`).
 */
export function normalizeMikroOrmQuery(
  rawSql: string,
  rawParams: readonly unknown[] = [],
): { sql: string; params: unknown[] } {
  let sql = rawSql.replace(/`([^`]+)`/g, '"$1"');
  let params = [...rawParams];

  if (/\$\d+/.test(sql)) {
    const mapped: unknown[] = [];
    sql = sql.replace(/\$(\d+)/g, (_m, idxStr: string) => {
      mapped.push(rawParams[Number(idxStr) - 1] ?? null);
      return '?';
    });
    params = mapped;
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
  src: MikroOrmDatabaseExecutor | ConnectionPool<MikroOrmDatabaseExecutor>,
): src is ConnectionPool<MikroOrmDatabaseExecutor> {
  return typeof (src as ConnectionPool<MikroOrmDatabaseExecutor>).acquire === 'function';
}

function resolveTableName<T extends Record<string, unknown>>(
  schema: MikroOrmEntitySchema<T>,
): string {
  return (schema.tableName ?? `${schema.name}s`).toUpperCase();
}

function resolvePkKey<T extends Record<string, unknown>>(
  schema: MikroOrmEntitySchema<T>,
): keyof T & string {
  const entries = Object.entries(schema.properties) as Array<[keyof T & string, MikroOrmEntityProperty]>;
  return entries.find(([, prop]) => prop.primary)?.[0] ?? entries[0]![0];
}

function mapPropToSqlType(prop: MikroOrmEntityProperty): string {
  switch (prop.type) {
    case 'number':
      return 'INTEGER';
    case 'bigint':
      return 'BIGINT';
    case 'float':
      return 'DOUBLE PRECISION';
    case 'boolean':
      return 'BOOLEAN';
    case 'text':
      return 'BLOB SUB_TYPE TEXT';
    case 'string':
    default:
      return `VARCHAR(${prop.length ?? 255})`;
  }
}

function mapRowToEntity<T extends Record<string, unknown>>(
  row: Record<string, unknown>,
  schema: MikroOrmEntitySchema<T>,
): T {
  const upperToProp = new Map<string, string>();
  for (const k of Object.keys(schema.properties)) {
    upperToProp.set(k.toUpperCase(), k);
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    const prop = upperToProp.get(k.toUpperCase()) ?? k.toLowerCase();
    out[prop] = v;
  }
  return out as T;
}

/**
 * Create a MikroORM v6 driver, platform & Data-Mapper `UnitOfWork` over Firebird (`M36 Item 5`).
 */
export function createFirebirdMikroOrmDriver(
  dbOrPool: MikroOrmDatabaseExecutor | ConnectionPool<MikroOrmDatabaseExecutor>,
): FirebirdMikroOrmDriverHandle {
  const withConn = async <R>(
    ctx: MikroOrmDatabaseExecutor | undefined,
    fn: (conn: MikroOrmDatabaseExecutor) => Promise<R>,
  ): Promise<R> => {
    if (ctx) return fn(ctx);
    if (isPool(dbOrPool)) return dbOrPool.withConnection(fn);
    return fn(dbOrPool);
  };

  const execMut = async (
    conn: MikroOrmDatabaseExecutor,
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

  const buildWhere = (where?: Record<string, unknown>) => {
    if (!where || Object.keys(where).length === 0) {
      return { clause: '', params: [] as unknown[] };
    }
    const parts: string[] = [];
    const params: unknown[] = [];
    for (const [k, v] of Object.entries(where)) {
      if (v === undefined) continue;
      if (v === null) {
        parts.push(`"${k.toUpperCase()}" IS NULL`);
      } else {
        parts.push(`"${k.toUpperCase()}" = ?`);
        params.push(v);
      }
    }
    return {
      clause: parts.length > 0 ? ` WHERE ${parts.join(' AND ')}` : '',
      params,
    };
  };

  const driver: FirebirdMikroOrmDriverHandle = {
    platform: {
      name: 'firebird-wasm',
      supportsTransactions: true,
      quoteIdentifier: (id) => `"${id.replace(/"/g, '""').toUpperCase()}"`,
    },

    async ensureSchema(entities) {
      await withConn(undefined, async (conn) => {
        for (const raw of entities) {
          const schema = raw as MikroOrmEntitySchema<Record<string, unknown>>;
          const tbl = resolveTableName(schema);
          const chk = await conn.query<Record<string, unknown>>(
            'SELECT COUNT(*) AS CNT FROM RDB$RELATIONS WHERE TRIM(RDB$RELATION_NAME) = ?',
            [tbl],
          );
          if (Number(chk.rows[0]?.CNT ?? chk.rows[0]?.cnt ?? 0) > 0) continue;

          const cols = Object.entries(schema.properties).map(([propName, prop]) => {
            const sqlType = mapPropToSqlType(prop);
            const nn = prop.primary || !prop.nullable ? ' NOT NULL' : '';
            const pk = prop.primary ? ' PRIMARY KEY' : '';
            return `"${propName.toUpperCase()}" ${sqlType}${nn}${pk}`;
          });
          await execMut(conn, `CREATE TABLE "${tbl}" (${cols.join(', ')})`, []);
        }
      });
    },

    async execute<T extends Row = Row>(
      sql: string,
      params: readonly unknown[] = [],
      method: 'all' | 'get' | 'run' = 'all',
      ctx?: MikroOrmDatabaseExecutor,
    ): Promise<T[] | T | null | MikroOrmQueryResultMeta> {
      const norm = normalizeMikroOrmQuery(sql, params);
      return withConn<T[] | T | null | MikroOrmQueryResultMeta>(ctx, async (conn) => {
        if (method === 'run') {
          const affectedRows = await execMut(conn, norm.sql, norm.params);
          return { affectedRows };
        }
        const res = await conn.query<T>(norm.sql, norm.params as QueryParams);
        if (method === 'get') {
          return res.rows[0] ?? null;
        }
        return res.rows;
      });
    },

    async transactional<T>(
      cb: (ctx: MikroOrmDatabaseExecutor) => Promise<T>,
      txOpts?: { ctx?: MikroOrmDatabaseExecutor },
    ): Promise<T> {
      return withConn(txOpts?.ctx, async (conn) => {
        if (typeof conn.transaction === 'function') {
          return conn.transaction((txConn) => cb(txConn));
        }
        return cb(conn);
      });
    },

    async find<TEntity extends Record<string, unknown>>(
      schema: MikroOrmEntitySchema<TEntity>,
      where?: Partial<TEntity>,
      findOpts?: {
        orderBy?: Partial<Record<keyof TEntity & string, 'ASC' | 'DESC'>>;
        limit?: number;
        offset?: number;
        ctx?: MikroOrmDatabaseExecutor;
      },
    ): Promise<TEntity[]> {
      const tbl = resolveTableName(schema);
      const { clause, params } = buildWhere(where as Record<string, unknown>);
      let sql = `SELECT * FROM "${tbl}"${clause}`;
      if (findOpts?.orderBy && Object.keys(findOpts.orderBy).length > 0) {
        const ord = Object.entries(findOpts.orderBy)
          .map(([k, dir]) => `"${k.toUpperCase()}" ${dir === 'DESC' ? 'DESC' : 'ASC'}`)
          .join(', ');
        sql += ` ORDER BY ${ord}`;
      }
      if (findOpts?.limit !== undefined) {
        const off = findOpts.offset ?? 0;
        sql += ` ROWS ${off + 1} TO ${off + findOpts.limit}`;
      }
      return withConn(findOpts?.ctx, async (conn) => {
        const res = await conn.query<Record<string, unknown>>(sql, params as QueryParams);
        return res.rows.map((r) => mapRowToEntity(r, schema));
      });
    },

    async findOne<TEntity extends Record<string, unknown>>(
      schema: MikroOrmEntitySchema<TEntity>,
      where: Partial<TEntity>,
      oneOpts?: { ctx?: MikroOrmDatabaseExecutor },
    ): Promise<TEntity | null> {
      const rows = await driver.find(schema, where, { limit: 1, ctx: oneOpts?.ctx });
      return rows[0] ?? null;
    },

    async nativeInsert<TEntity extends Record<string, unknown>>(
      schema: MikroOrmEntitySchema<TEntity>,
      data: TEntity,
      insOpts?: { ctx?: MikroOrmDatabaseExecutor },
    ): Promise<MikroOrmQueryResultMeta> {
      const tbl = resolveTableName(schema);
      const pkKey = resolvePkKey(schema);
      const entries = Object.entries(data);
      const cols = entries.map(([k]) => `"${k.toUpperCase()}"`).join(', ');
      const placeholders = entries.map(() => '?').join(', ');
      const vals = entries.map(([, v]) => v ?? null);
      const affectedRows = await withConn(insOpts?.ctx, (conn) =>
        execMut(conn, `INSERT INTO "${tbl}" (${cols}) VALUES (${placeholders})`, vals),
      );
      return { affectedRows, insertId: data[pkKey] };
    },

    async nativeUpdate<TEntity extends Record<string, unknown>>(
      schema: MikroOrmEntitySchema<TEntity>,
      where: Partial<TEntity>,
      data: Partial<TEntity>,
      updOpts?: { ctx?: MikroOrmDatabaseExecutor },
    ): Promise<MikroOrmQueryResultMeta> {
      const tbl = resolveTableName(schema);
      const entries = Object.entries(data);
      if (entries.length === 0) return { affectedRows: 0 };
      const setSql = entries.map(([k]) => `"${k.toUpperCase()}" = ?`).join(', ');
      const setVals = entries.map(([, v]) => v ?? null);
      const w = buildWhere(where as Record<string, unknown>);
      const affectedRows = await withConn(updOpts?.ctx, (conn) =>
        execMut(conn, `UPDATE "${tbl}" SET ${setSql}${w.clause}`, [...setVals, ...w.params]),
      );
      return { affectedRows };
    },

    async nativeDelete<TEntity extends Record<string, unknown>>(
      schema: MikroOrmEntitySchema<TEntity>,
      where: Partial<TEntity>,
      delOpts?: { ctx?: MikroOrmDatabaseExecutor },
    ): Promise<MikroOrmQueryResultMeta> {
      const tbl = resolveTableName(schema);
      const w = buildWhere(where as Record<string, unknown>);
      const affectedRows = await withConn(delOpts?.ctx, (conn) =>
        execMut(conn, `DELETE FROM "${tbl}"${w.clause}`, w.params),
      );
      return { affectedRows };
    },

    createUnitOfWork(): MikroOrmUnitOfWorkHandle {
      interface ManagedEntry {
        schema: MikroOrmEntitySchema<Record<string, unknown>>;
        pkKey: string;
        pkVal: unknown;
        entity: Record<string, unknown>;
        snapshot: Record<string, unknown> | null;
        removed: boolean;
      }
      const identityMap = new Map<string, ManagedEntry>();
      const makeKey = (tbl: string, pk: unknown) => `${tbl}::${String(pk)}`;

      return {
        persist(schema, entity) {
          const tbl = resolveTableName(schema);
          const pkKey = resolvePkKey(schema);
          const pkVal = entity[pkKey];
          const mapKey = makeKey(tbl, pkVal);
          const existing = identityMap.get(mapKey);
          if (existing) {
            existing.entity = entity;
            existing.removed = false;
          } else {
            identityMap.set(mapKey, {
              schema: schema as unknown as MikroOrmEntitySchema<Record<string, unknown>>,
              pkKey,
              pkVal,
              entity: entity as Record<string, unknown>,
              snapshot: null,
              removed: false,
            });
          }
          return entity;
        },

        remove(schema, entity) {
          const tbl = resolveTableName(schema);
          const pkKey = resolvePkKey(schema);
          const pkVal = entity[pkKey];
          const mapKey = makeKey(tbl, pkVal);
          const existing = identityMap.get(mapKey);
          if (existing) {
            existing.removed = true;
          } else {
            identityMap.set(mapKey, {
              schema: schema as unknown as MikroOrmEntitySchema<Record<string, unknown>>,
              pkKey,
              pkVal,
              entity: entity as Record<string, unknown>,
              snapshot: { ...(entity as Record<string, unknown>) },
              removed: true,
            });
          }
        },

        getManaged(schema, pk) {
          const tbl = resolveTableName(schema);
          const hit = identityMap.get(makeKey(tbl, pk));
          return hit && !hit.removed ? (hit.entity as never) : undefined;
        },

        async flush() {
          let inserted = 0;
          let updated = 0;
          let deleted = 0;

          await driver.transactional(async (ctx) => {
            for (const [key, entry] of [...identityMap.entries()]) {
              if (entry.removed) {
                if (entry.snapshot !== null) {
                  await driver.nativeDelete(
                    entry.schema,
                    { [entry.pkKey]: entry.pkVal },
                    { ctx },
                  );
                  deleted++;
                }
                identityMap.delete(key);
              } else if (entry.snapshot === null) {
                await driver.nativeInsert(entry.schema, entry.entity, { ctx });
                entry.snapshot = { ...entry.entity };
                inserted++;
              } else {
                const diff: Record<string, unknown> = {};
                for (const [k, v] of Object.entries(entry.entity)) {
                  if (k !== entry.pkKey && entry.snapshot[k] !== v) {
                    diff[k] = v;
                  }
                }
                if (Object.keys(diff).length > 0) {
                  await driver.nativeUpdate(
                    entry.schema,
                    { [entry.pkKey]: entry.pkVal },
                    diff,
                    { ctx },
                  );
                  entry.snapshot = { ...entry.entity };
                  updated++;
                }
              }
            }
          });

          return { inserted, updated, deleted };
        },

        clear() {
          identityMap.clear();
        },
      };
    },
  };

  return driver;
}
