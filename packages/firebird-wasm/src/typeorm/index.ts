/**
 * typeorm/index.ts – Bounded Multi-Connection / Worker Pool (`createConnectionPool`)
 * & TypeORM-Compatible Driver / `QueryRunner` Adapter (`createFirebirdTypeOrmDriver`)
 * (`M34 Item 5`).
 */

import type { QueryParams, QueryResult, Row, TransactionOptions } from '../types';

export interface PoolableConnection {
  query<T extends Row = Row>(sql: string, params?: QueryParams): Promise<QueryResult<T>>;
  execute?(sql: string, params?: QueryParams): Promise<{ affectedRows: number }>;
  exec?(sql: string, params?: QueryParams): Promise<unknown>;
  prepare?(sql: string): Promise<{ close(): Promise<void> } | unknown>;
  transaction?<T>(
    fn: (tx: PoolableConnection) => Promise<T>,
    options?: TransactionOptions,
  ): Promise<T>;
  close?(): Promise<void>;
}

export interface CreateConnectionPoolOptions<TConn extends PoolableConnection = PoolableConnection> {
  /** Minimum warm connections kept open. @default 1 */
  readonly min?: number;
  /** Maximum concurrent connections allowed before queueing waiters. @default 4 */
  readonly max?: number;
  /** Timeout in milliseconds waiting to acquire a connection when `max` are busy. @default 5000 */
  readonly acquireTimeoutMs?: number;
  /** SQL statements warmed on newly created connections (e.g. frequently used queries). */
  readonly warmupStatements?: readonly string[];
  /** Health-check probe run before handing out an idle connection. @default false */
  readonly validateOnBorrow?: boolean | ((conn: TConn) => Promise<boolean>);
}

export interface PooledLease<TConn extends PoolableConnection = PoolableConnection> {
  readonly connection: TConn;
  release(): void;
  [Symbol.dispose]?(): void;
}

export interface ConnectionPoolStats {
  readonly totalConnections: number;
  readonly idleConnections: number;
  readonly activeConnections: number;
  readonly waitingRequests: number;
  readonly totalAcquired: number;
}

export interface ConnectionPool<TConn extends PoolableConnection = PoolableConnection> {
  acquire(): Promise<PooledLease<TConn>>;
  withConnection<R>(fn: (conn: TConn) => Promise<R>): Promise<R>;
  query<T extends Row = Row>(sql: string, params?: QueryParams): Promise<QueryResult<T>>;
  execute(sql: string, params?: QueryParams): Promise<{ affectedRows: number }>;
  transaction<R>(
    fn: (tx: PoolableConnection) => Promise<R>,
    options?: TransactionOptions,
  ): Promise<R>;
  stats(): ConnectionPoolStats;
  drain(): Promise<void>;
}

/**
 * Create a bounded async connection/worker pool with wait-queue backpressure,
 * health-check validation, and prepared-statement warming (`M34 Item 5`).
 */
export async function createConnectionPool<TConn extends PoolableConnection = PoolableConnection>(
  createConn: () => Promise<TConn> | TConn,
  options: CreateConnectionPoolOptions<TConn> = {},
): Promise<ConnectionPool<TConn>> {
  const min = Math.max(0, options.min ?? 1);
  const max = Math.max(1, Math.max(min, options.max ?? 4));
  const acquireTimeoutMs = options.acquireTimeoutMs ?? 5_000;

  const idle: TConn[] = [];
  const active = new Set<TConn>();
  const waiters: Array<{
    resolve: (conn: TConn) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];
  let creatingCount = 0;
  let totalAcquired = 0;
  let draining = false;

  const spawnOne = async (): Promise<TConn> => {
    creatingCount += 1;
    try {
      const conn = await createConn();
      if (options.warmupStatements && options.warmupStatements.length > 0) {
        for (const sql of options.warmupStatements) {
          if (typeof conn.prepare === 'function') {
            const stmt = await conn.prepare(sql);
            if (stmt && typeof stmt === 'object' && 'close' in stmt) {
              // keep statement in connection's statementCache if configured, or release handle
              await (stmt as { close(): Promise<void> }).close().catch(() => undefined);
            }
          } else {
            await conn.query(sql).catch(() => undefined);
          }
        }
      }
      return conn;
    } finally {
      creatingCount -= 1;
    }
  };

  const isHealthy = async (conn: TConn): Promise<boolean> => {
    if (!options.validateOnBorrow) return true;
    try {
      if (typeof options.validateOnBorrow === 'function') {
        return await options.validateOnBorrow(conn);
      }
      await conn.query('SELECT 1 AS OK FROM RDB$DATABASE');
      return true;
    } catch {
      return false;
    }
  };

  // Warm `min` connections upfront
  for (let i = 0; i < min; i++) {
    idle.push(await spawnOne());
  }

  const returnConnection = (conn: TConn): void => {
    if (!active.has(conn)) return;
    active.delete(conn);
    if (draining) {
      void conn.close?.();
      return;
    }
    const nextWaiter = waiters.shift();
    if (nextWaiter) {
      clearTimeout(nextWaiter.timer);
      active.add(conn);
      totalAcquired += 1;
      nextWaiter.resolve(conn);
    } else {
      idle.push(conn);
    }
  };

  const acquireRaw = async (): Promise<TConn> => {
    if (draining) throw new Error('Connection pool is draining and cannot accept new requests.');

    while (idle.length > 0) {
      const cand = idle.pop()!;
      if (await isHealthy(cand)) {
        active.add(cand);
        totalAcquired += 1;
        return cand;
      }
      await cand.close?.().catch(() => undefined);
    }

    if (active.size + creatingCount < max) {
      const fresh = await spawnOne();
      active.add(fresh);
      totalAcquired += 1;
      return fresh;
    }

    return new Promise<TConn>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = waiters.findIndex((w) => w.resolve === resolve);
        if (idx >= 0) waiters.splice(idx, 1);
        reject(new Error(`ConnectionPool acquire timed out after ${acquireTimeoutMs}ms (max=${max}).`));
      }, acquireTimeoutMs);
      waiters.push({ resolve, reject, timer });
    });
  };

  const acquire = async (): Promise<PooledLease<TConn>> => {
    const conn = await acquireRaw();
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      returnConnection(conn);
    };
    return {
      connection: conn,
      release,
      ...(typeof Symbol.dispose === 'symbol' ? { [Symbol.dispose]: release } : {}),
    };
  };

  const withConnection = async <R>(fn: (conn: TConn) => Promise<R>): Promise<R> => {
    const lease = await acquire();
    try {
      return await fn(lease.connection);
    } finally {
      lease.release();
    }
  };

  return {
    acquire,
    withConnection,
    query: (sql, params) => withConnection((c) => c.query(sql, params)),
    execute: (sql, params) =>
      withConnection(async (c) => {
        if (typeof c.execute === 'function') return c.execute(sql, params);
        if (typeof c.exec === 'function') {
          await c.exec(sql, params);
          return { affectedRows: 0 };
        }
        await c.query(sql, params);
        return { affectedRows: 0 };
      }),
    transaction: (fn, txOpts) =>
      withConnection(async (c) => {
        if (typeof c.transaction !== 'function') {
          throw new Error('Underlying connection does not support transaction().');
        }
        return c.transaction(fn, txOpts);
      }),
    stats: () => ({
      totalConnections: idle.length + active.size + creatingCount,
      idleConnections: idle.length,
      activeConnections: active.size,
      waitingRequests: waiters.length,
      totalAcquired,
    }),
    async drain(): Promise<void> {
      draining = true;
      while (waiters.length > 0) {
        const w = waiters.shift()!;
        clearTimeout(w.timer);
        w.reject(new Error('ConnectionPool drained while waiting for a connection.'));
      }
      const toClose = [...idle.splice(0, idle.length), ...active];
      active.clear();
      for (const c of toClose) {
        await c.close?.().catch(() => undefined);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// TypeORM-Compatible Driver & `QueryRunner` Adapter (`firebird-wasm/typeorm`) (`M34 Item 5`)
// ---------------------------------------------------------------------------

export interface TypeOrmQueryRunner {
  readonly isReleased: boolean;
  readonly isTransactionActive: boolean;
  connect(): Promise<PoolableConnection>;
  release(): Promise<void>;
  startTransaction(isolationLevel?: string): Promise<void>;
  commitTransaction(): Promise<void>;
  rollbackTransaction(): Promise<void>;
  query(sql: string, parameters?: unknown[], useStructuredResult?: boolean): Promise<unknown>;
  hasTable(tableName: string): Promise<boolean>;
  getTables(): Promise<string[]>;
}

export interface FirebirdTypeOrmDriver {
  readonly options: { readonly type: 'postgres' | 'firebird' };
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  createQueryRunner(mode?: 'master' | 'slave'): TypeOrmQueryRunner;
}

/** Rewrite TypeORM `@0..@n` or `$1..$n` placeholders into Firebird `?` positional params. */
export function normalizeTypeOrmQuery(
  rawSql: string,
  parameters: readonly unknown[] = [],
): { sql: string; params: unknown[] } {
  if (parameters.length === 0) return { sql: rawSql, params: [] };
  const outParams: unknown[] = [];
  const hasIndexed = /(?:^|[^$])\$([1-9]\d*)|@(\d+)/.test(rawSql);
  if (!hasIndexed) return { sql: rawSql, params: [...parameters] };

  const rewritten = rawSql.replace(
    /'(?:[^']|'')*'|\$([1-9]\d*)|@(\d+)/g,
    (token, pgNum: string | undefined, atNum: string | undefined) => {
      if (pgNum !== undefined) {
        outParams.push(parameters[Number(pgNum) - 1]);
        return '?';
      }
      if (atNum !== undefined) {
        outParams.push(parameters[Number(atNum)]);
        return '?';
      }
      return token;
    },
  );
  return { sql: rewritten, params: outParams };
}

/**
 * Create a TypeORM-compatible `Driver` & `QueryRunner` backed by a `FirebirdDatabase`
 * or `ConnectionPool` (`M34 Item 5`).
 */
export function createFirebirdTypeOrmDriver(
  source: PoolableConnection | ConnectionPool,
): FirebirdTypeOrmDriver {
  const isPool = 'acquire' in source && typeof source.acquire === 'function';

  return {
    options: { type: 'firebird' },
    async connect(): Promise<void> {
      // Ready immediately (or warmed by pool)
    },
    async disconnect(): Promise<void> {
      if (isPool) {
        await (source as ConnectionPool).drain();
      } else {
        await (source as PoolableConnection).close?.();
      }
    },

    createQueryRunner(): TypeOrmQueryRunner {
      let lease: PooledLease | null = null;
      let released = false;
      let txActive = false;
      let txRunner: PoolableConnection | null = null;
      let finishTxDecision: ((action: 'commit' | 'rollback') => void) | null = null;
      let txCompletion: Promise<void> | null = null;

      const ensureConn = async (): Promise<PoolableConnection> => {
        if (released) throw new Error('QueryRunner has already been released.');
        if (txRunner) return txRunner;
        if (isPool) {
          if (!lease) lease = await (source as ConnectionPool).acquire();
          return lease.connection;
        }
        return source as PoolableConnection;
      };

      return {
        get isReleased() {
          return released;
        },
        get isTransactionActive() {
          return txActive;
        },
        connect: ensureConn,

        async release(): Promise<void> {
          if (released) return;
          if (txActive && finishTxDecision) {
            finishTxDecision('rollback');
            await txCompletion?.catch(() => undefined);
            txActive = false;
            txRunner = null;
          }
          released = true;
          if (lease) {
            lease.release();
            lease = null;
          }
        },

        async startTransaction(isolationLevel?: string): Promise<void> {
          if (txActive) throw new Error('Transaction is already active on this QueryRunner.');
          const conn = await ensureConn();
          if (typeof conn.transaction !== 'function') {
            throw new Error('Database connection does not support interactive transactions.');
          }
          const isoUpper = (isolationLevel ?? '').toUpperCase();
          const fbIso =
            isoUpper === 'SERIALIZABLE'
              ? 'SNAPSHOT_TABLE_STABILITY'
              : isoUpper === 'REPEATABLE READ'
                ? 'SNAPSHOT'
                : 'READ_COMMITTED';

          let markReady!: () => void;
          const readyPromise = new Promise<void>((r) => {
            markReady = r;
          });
          const decisionPromise = new Promise<'commit' | 'rollback'>((r) => {
            finishTxDecision = r;
          });

          txCompletion = conn
            .transaction(
              async (tx) => {
                txRunner = tx;
                txActive = true;
                markReady();
                const action = await decisionPromise;
                if (action === 'rollback') {
                  throw new Error('__TYPEORM_TX_ROLLBACK__');
                }
              },
              { isolationLevel: fbIso },
            )
            .catch((err) => {
              if (err instanceof Error && err.message === '__TYPEORM_TX_ROLLBACK__') return;
              throw err;
            });

          await readyPromise;
        },

        async commitTransaction(): Promise<void> {
          if (!txActive || !finishTxDecision) throw new Error('No active transaction to commit.');
          txActive = false;
          txRunner = null;
          finishTxDecision('commit');
          finishTxDecision = null;
          await txCompletion;
          txCompletion = null;
        },

        async rollbackTransaction(): Promise<void> {
          if (!txActive || !finishTxDecision) throw new Error('No active transaction to roll back.');
          txActive = false;
          txRunner = null;
          finishTxDecision('rollback');
          finishTxDecision = null;
          await txCompletion?.catch(() => undefined);
          txCompletion = null;
        },

        async query(
          rawSql: string,
          parameters: unknown[] = [],
          useStructuredResult = false,
        ): Promise<unknown> {
          const runner = await ensureConn();
          const { sql, params } = normalizeTypeOrmQuery(rawSql, parameters);
          const isSelect = /^\s*(SELECT|WITH)\b/i.test(sql) || /\bRETURNING\b/i.test(sql);

          if (isSelect) {
            const res = await runner.query(sql, params);
            return useStructuredResult
              ? { records: res.rows, affected: res.rows.length, raw: res.rows }
              : res.rows;
          }

          let affected = 0;
          if (typeof runner.execute === 'function') {
            const r = await runner.execute(sql, params);
            affected = r.affectedRows ?? 0;
          } else if (typeof runner.exec === 'function') {
            await runner.exec(sql, params);
          } else {
            await runner.query(sql, params);
          }
          return useStructuredResult ? { records: [], affected, raw: [] } : [];
        },

        async hasTable(tableName: string): Promise<boolean> {
          const runner = await ensureConn();
          const tu = tableName.trim().replace(/^"|"$/g, '').toUpperCase();
          const res = await runner.query<Record<string, unknown>>(
            'SELECT COUNT(*) AS CNT FROM RDB$RELATIONS WHERE TRIM(RDB$RELATION_NAME) = ?',
            [tu],
          );
          return Number((res.rows[0]?.['CNT'] ?? res.rows[0]?.['cnt']) ?? 0) > 0;
        },

        async getTables(): Promise<string[]> {
          const runner = await ensureConn();
          const res = await runner.query<Record<string, unknown>>(
            `SELECT TRIM(RDB$RELATION_NAME) AS TNAME
               FROM RDB$RELATIONS
              WHERE COALESCE(RDB$SYSTEM_FLAG, 0) = 0 AND RDB$VIEW_BLR IS NULL
              ORDER BY RDB$RELATION_NAME`,
          );
          return res.rows.map((r) => String(r['TNAME'] ?? r['tname'] ?? '').trim());
        },
      };
    },
  };
}
