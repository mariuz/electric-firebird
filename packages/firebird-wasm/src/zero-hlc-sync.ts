/**
 * zero-hlc-sync.ts – Rocicorp `Zero`-Style Query-Driven AST Sync & Hybrid
 * Logical Clock (`HLC`) Per-Column `LWW` CRDTs (`M38 Item 1`).
 *
 * Provides:
 * 1. Monotonic Hybrid Logical Clocks (`HybridLogicalClock`, `formatHlc`, `parseHlc`,
 *    `compareHlc`) encoding `<16-digit-wallMs>:<6-digit-counter>:<nodeId>`.
 * 2. Per-Column Last-Write-Wins (`LWW`) State CRDTs (`createHlcColumnCrdt`,
 *    `FB_HLC_META$`) so concurrent offline edits to disjoint columns of the same
 *    row merge conflict-free without overwriting sibling columns.
 * 3. `Zero`-style dynamic Query-Driven AST Subscriptions (`createZeroQuerySync`,
 *    `FB_QUERY_SUBSCRIPTIONS$`) with reference-counted hydration and TTL eviction
 *    that preserves shared rows across overlapping active queries.
 */

import type { QueryParams, QueryResult, Row } from './types';

export const DEFAULT_QUERY_SUBSCRIPTIONS_TABLE = 'FB_QUERY_SUBSCRIPTIONS$';
export const DEFAULT_HLC_META_TABLE = 'FB_HLC_META$';

export interface ZeroSyncDatabaseExecutor {
  query<T extends Row = Row>(sql: string, params?: QueryParams): Promise<QueryResult<T>>;
  execute?(sql: string, params?: QueryParams): Promise<{ affectedRows: number }>;
  exec?(sql: string, params?: QueryParams): Promise<unknown>;
}

async function runExec(
  db: ZeroSyncDatabaseExecutor,
  sql: string,
  params?: QueryParams,
): Promise<void> {
  if (db.execute) {
    await db.execute(sql, params);
  } else if (db.exec) {
    await db.exec(sql, params);
  } else {
    await db.query(sql, params);
  }
}

function assertIdent(name: string, label = 'identifier'): string {
  if (!/^[A-Za-z_][A-Za-z0-9_$]*$/.test(name)) {
    throw new Error(`Invalid SQL ${label}: "${name}"`);
  }
  return name.toUpperCase();
}

function fnv1aHex(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= c + (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
}

// ============================================================================
// 1. Hybrid Logical Clock (HLC)
// ============================================================================

export interface ParsedHlc {
  readonly wallMs: number;
  readonly counter: number;
  readonly nodeId: string;
}

export function formatHlc(ts: ParsedHlc): string {
  const wall = Math.max(0, Math.floor(ts.wallMs)).toString(10).padStart(16, '0');
  const cnt = Math.max(0, Math.floor(ts.counter)).toString(10).padStart(6, '0');
  return `${wall}:${cnt}:${ts.nodeId}`;
}

export function parseHlc(encoded: string): ParsedHlc {
  const first = encoded.indexOf(':');
  const second = encoded.indexOf(':', first + 1);
  if (first <= 0 || second <= first + 1) {
    throw new Error(`Malformed HLC timestamp: "${encoded}"`);
  }
  const wallMs = Number.parseInt(encoded.slice(0, first), 10);
  const counter = Number.parseInt(encoded.slice(first + 1, second), 10);
  const nodeId = encoded.slice(second + 1);
  if (!Number.isFinite(wallMs) || !Number.isFinite(counter) || !nodeId) {
    throw new Error(`Invalid HLC components in "${encoded}"`);
  }
  return { wallMs, counter, nodeId };
}

export function compareHlc(a: string | ParsedHlc, b: string | ParsedHlc): number {
  const pa = typeof a === 'string' ? parseHlc(a) : a;
  const pb = typeof b === 'string' ? parseHlc(b) : b;
  if (pa.wallMs !== pb.wallMs) return pa.wallMs < pb.wallMs ? -1 : 1;
  if (pa.counter !== pb.counter) return pa.counter < pb.counter ? -1 : 1;
  if (pa.nodeId === pb.nodeId) return 0;
  return pa.nodeId < pb.nodeId ? -1 : 1;
}

export class HybridLogicalClock {
  private lastWallMs = 0;
  private counter = 0;
  readonly nodeId: string;
  private readonly maxDriftMs: number;
  private readonly nowFn: () => number;

  constructor(options: {
    readonly nodeId: string;
    readonly maxDriftMs?: number;
    readonly now?: () => number;
  }) {
    if (!options.nodeId.trim()) {
      throw new Error('HybridLogicalClock requires a non-empty nodeId');
    }
    this.nodeId = options.nodeId.trim();
    this.maxDriftMs = options.maxDriftMs ?? 60_000;
    this.nowFn = options.now ?? (() => Date.now());
  }

  now(physicalNowMs = this.nowFn()): string {
    if (physicalNowMs > this.lastWallMs) {
      this.lastWallMs = physicalNowMs;
      this.counter = 0;
    } else {
      this.counter += 1;
    }
    return formatHlc({
      wallMs: this.lastWallMs,
      counter: this.counter,
      nodeId: this.nodeId,
    });
  }

  receive(remoteHlc: string | ParsedHlc, physicalNowMs = this.nowFn()): string {
    const remote = typeof remoteHlc === 'string' ? parseHlc(remoteHlc) : remoteHlc;
    if (remote.wallMs - physicalNowMs > this.maxDriftMs) {
      throw new Error(
        `Remote HLC wall clock drift (${remote.wallMs - physicalNowMs}ms) exceeds maxDriftMs (${this.maxDriftMs}ms)`,
      );
    }
    const nextWall = Math.max(physicalNowMs, this.lastWallMs, remote.wallMs);
    if (nextWall === this.lastWallMs && nextWall === remote.wallMs) {
      this.counter = Math.max(this.counter, remote.counter) + 1;
    } else if (nextWall === this.lastWallMs) {
      this.counter += 1;
    } else if (nextWall === remote.wallMs) {
      this.counter = remote.counter + 1;
    } else {
      this.counter = 0;
    }
    this.lastWallMs = nextWall;
    return formatHlc({
      wallMs: this.lastWallMs,
      counter: this.counter,
      nodeId: this.nodeId,
    });
  }

  peek(): ParsedHlc {
    return {
      wallMs: this.lastWallMs,
      counter: this.counter,
      nodeId: this.nodeId,
    };
  }
}

// ============================================================================
// 2. Per-Column HLC Last-Write-Wins (LWW) State CRDT Engine
// ============================================================================

export interface HlcColumnMutation {
  readonly tableName: string;
  readonly pkColumn: string;
  readonly pkValue: string | number;
  readonly columns: Readonly<Record<string, { value: unknown; hlc: string }>>;
  readonly tombstoneHlc?: string | null;
}

export interface HlcMergeResult {
  readonly appliedColumns: string[];
  readonly ignoredColumns: string[];
  readonly deleted: boolean;
  readonly rowHlc: Readonly<Record<string, string>>;
}

export interface HlcColumnCrdtHandle {
  readonly clock: HybridLogicalClock;
  init(): Promise<void>;
  applyLocalPatch(
    tableName: string,
    pkColumn: string,
    pkValue: string | number,
    patch: Readonly<Record<string, unknown>>,
  ): Promise<HlcColumnMutation>;
  applyLocalDelete(
    tableName: string,
    pkColumn: string,
    pkValue: string | number,
  ): Promise<HlcColumnMutation>;
  mergeRemoteMutation(mutation: HlcColumnMutation): Promise<HlcMergeResult>;
  getRowMeta(
    tableName: string,
    pkValue: string | number,
  ): Promise<{ columnHlcs: Record<string, string>; tombstoneHlc: string | null }>;
}

export async function createHlcColumnCrdt(
  db: ZeroSyncDatabaseExecutor,
  options: {
    readonly nodeId: string;
    readonly metaTable?: string;
    readonly maxDriftMs?: number;
    readonly now?: () => number;
  },
): Promise<HlcColumnCrdtHandle> {
  const metaTable = assertIdent(options.metaTable ?? DEFAULT_HLC_META_TABLE, 'HLC meta table');
  const clock = new HybridLogicalClock({
    nodeId: options.nodeId,
    maxDriftMs: options.maxDriftMs,
    now: options.now,
  });

  let initialized = false;

  async function ensureInit(): Promise<void> {
    if (initialized) return;
    const check = await db.query<{ CNT: number }>(
      `SELECT COUNT(*) AS CNT FROM RDB$RELATIONS WHERE TRIM(RDB$RELATION_NAME) = ?`,
      [metaTable],
    );
    if (Number(check.rows[0]?.CNT ?? 0) === 0) {
      await runExec(
        db,
        `CREATE TABLE ${metaTable} (
          TABLE_NAME VARCHAR(64) NOT NULL,
          ROW_PK VARCHAR(128) NOT NULL,
          COL_HLCS_JSON BLOB SUB_TYPE TEXT NOT NULL,
          COL_VALUES_JSON BLOB SUB_TYPE TEXT NOT NULL,
          TOMBSTONE_HLC VARCHAR(96),
          UPDATED_AT BIGINT NOT NULL,
          PRIMARY KEY (TABLE_NAME, ROW_PK)
        )`,
      );
    }
    initialized = true;
  }

  async function loadMeta(tbl: string, pkStr: string): Promise<{
    colHlcs: Record<string, string>;
    colValues: Record<string, unknown>;
    tombstoneHlc: string | null;
  }> {
    const res = await db.query<{
      COL_HLCS_JSON: string;
      COL_VALUES_JSON: string;
      TOMBSTONE_HLC: string | null;
    }>(
      `SELECT COL_HLCS_JSON, COL_VALUES_JSON, TOMBSTONE_HLC FROM ${metaTable} WHERE TABLE_NAME = ? AND ROW_PK = ?`,
      [tbl, pkStr],
    );
    const row = res.rows[0];
    if (!row) {
      return { colHlcs: {}, colValues: {}, tombstoneHlc: null };
    }
    return {
      colHlcs: JSON.parse(String(row.COL_HLCS_JSON || '{}')) as Record<string, string>,
      colValues: JSON.parse(String(row.COL_VALUES_JSON || '{}')) as Record<string, unknown>,
      tombstoneHlc: row.TOMBSTONE_HLC ?? null,
    };
  }

  async function saveMeta(
    tbl: string,
    pkStr: string,
    colHlcs: Record<string, string>,
    colValues: Record<string, unknown>,
    tombstoneHlc: string | null,
  ): Promise<void> {
    await runExec(
      db,
      `UPDATE OR INSERT INTO ${metaTable} (TABLE_NAME, ROW_PK, COL_HLCS_JSON, COL_VALUES_JSON, TOMBSTONE_HLC, UPDATED_AT)
       VALUES (?, ?, ?, ?, ?, ?)
       MATCHING (TABLE_NAME, ROW_PK)`,
      [
        tbl,
        pkStr,
        JSON.stringify(colHlcs),
        JSON.stringify(colValues),
        tombstoneHlc,
        Date.now(),
      ],
    );
  }

  async function writeLiveRow(
    tbl: string,
    pkCol: string,
    pkValue: string | number,
    colValues: Record<string, unknown>,
  ): Promise<void> {
    const entries = Object.entries(colValues).map(([k, v]) => [assertIdent(k, 'column'), v] as const);
    const allCols = [pkCol, ...entries.map(([k]) => k).filter((k) => k !== pkCol)];
    const valMap = new Map<string, unknown>(entries);
    valMap.set(pkCol, pkValue);
    const placeholders = allCols.map(() => '?').join(', ');
    const params = allCols.map((c) => valMap.get(c) ?? null);
    await runExec(
      db,
      `UPDATE OR INSERT INTO ${tbl} (${allCols.join(', ')}) VALUES (${placeholders}) MATCHING (${pkCol})`,
      params,
    );
  }

  const handle: HlcColumnCrdtHandle = {
    clock,
    init: ensureInit,

    async applyLocalPatch(tableName, pkColumn, pkValue, patch) {
      await ensureInit();
      const tbl = assertIdent(tableName, 'table');
      const pkCol = assertIdent(pkColumn, 'primary key');
      const pkStr = String(pkValue);
      const stamp = clock.now();

      const existing = await loadMeta(tbl, pkStr);
      // Hydrate current row values if meta didn't track all columns yet
      const liveRes = await db.query<Row>(
        `SELECT * FROM ${tbl} WHERE ${pkCol} = ?`,
        [pkValue],
      );
      if (liveRes.rows[0]) {
        for (const [k, v] of Object.entries(liveRes.rows[0])) {
          const uc = k.toUpperCase();
          if (uc !== pkCol && !(uc in existing.colValues)) {
            existing.colValues[uc] = v;
          }
        }
      }

      const outColumns: Record<string, { value: unknown; hlc: string }> = {};
      for (const [rawCol, val] of Object.entries(patch)) {
        const col = assertIdent(rawCol, 'column');
        if (col === pkCol) continue;
        existing.colHlcs[col] = stamp;
        existing.colValues[col] = val;
        outColumns[col] = { value: val, hlc: stamp };
      }
      existing.tombstoneHlc = null;

      await writeLiveRow(tbl, pkCol, pkValue, existing.colValues);
      await saveMeta(tbl, pkStr, existing.colHlcs, existing.colValues, null);

      return {
        tableName: tbl,
        pkColumn: pkCol,
        pkValue,
        columns: outColumns,
        tombstoneHlc: null,
      };
    },

    async applyLocalDelete(tableName, pkColumn, pkValue) {
      await ensureInit();
      const tbl = assertIdent(tableName, 'table');
      const pkCol = assertIdent(pkColumn, 'primary key');
      const pkStr = String(pkValue);
      const stamp = clock.now();

      const existing = await loadMeta(tbl, pkStr);
      existing.tombstoneHlc = stamp;
      await runExec(db, `DELETE FROM ${tbl} WHERE ${pkCol} = ?`, [pkValue]);
      await saveMeta(tbl, pkStr, existing.colHlcs, existing.colValues, stamp);

      return {
        tableName: tbl,
        pkColumn: pkCol,
        pkValue,
        columns: {},
        tombstoneHlc: stamp,
      };
    },

    async mergeRemoteMutation(mutation) {
      await ensureInit();
      const tbl = assertIdent(mutation.tableName, 'table');
      const pkCol = assertIdent(mutation.pkColumn, 'primary key');
      const pkStr = String(mutation.pkValue);

      // Advance local HLC past all incoming column & tombstone HLCs
      for (const cell of Object.values(mutation.columns)) {
        clock.receive(cell.hlc);
      }
      if (mutation.tombstoneHlc) {
        clock.receive(mutation.tombstoneHlc);
      }

      const existing = await loadMeta(tbl, pkStr);
      const liveRes = await db.query<Row>(
        `SELECT * FROM ${tbl} WHERE ${pkCol} = ?`,
        [mutation.pkValue],
      );
      if (liveRes.rows[0]) {
        for (const [k, v] of Object.entries(liveRes.rows[0])) {
          const uc = k.toUpperCase();
          if (uc !== pkCol && !(uc in existing.colValues)) {
            existing.colValues[uc] = v;
          }
        }
      }

      const appliedColumns: string[] = [];
      const ignoredColumns: string[] = [];

      for (const [rawCol, cell] of Object.entries(mutation.columns)) {
        const col = assertIdent(rawCol, 'column');
        if (col === pkCol) continue;
        const curHlc = existing.colHlcs[col];
        if (!curHlc || compareHlc(cell.hlc, curHlc) > 0) {
          existing.colHlcs[col] = cell.hlc;
          existing.colValues[col] = cell.value;
          appliedColumns.push(col);
        } else {
          ignoredColumns.push(col);
        }
      }

      let effectiveTombstone = existing.tombstoneHlc;
      if (
        mutation.tombstoneHlc &&
        (!effectiveTombstone || compareHlc(mutation.tombstoneHlc, effectiveTombstone) > 0)
      ) {
        effectiveTombstone = mutation.tombstoneHlc;
      }

      // Highest column HLC vs tombstone HLC determines whether row is alive or deleted
      let maxColHlc: string | null = null;
      for (const h of Object.values(existing.colHlcs)) {
        if (!maxColHlc || compareHlc(h, maxColHlc) > 0) {
          maxColHlc = h;
        }
      }

      const isDeleted =
        effectiveTombstone !== null &&
        (!maxColHlc || compareHlc(effectiveTombstone, maxColHlc) >= 0);

      if (isDeleted) {
        await runExec(db, `DELETE FROM ${tbl} WHERE ${pkCol} = ?`, [mutation.pkValue]);
      } else {
        effectiveTombstone = null;
        if (appliedColumns.length > 0 || !liveRes.rows[0]) {
          await writeLiveRow(tbl, pkCol, mutation.pkValue, existing.colValues);
        }
      }

      await saveMeta(tbl, pkStr, existing.colHlcs, existing.colValues, effectiveTombstone);

      return {
        appliedColumns,
        ignoredColumns,
        deleted: isDeleted,
        rowHlc: { ...existing.colHlcs },
      };
    },

    async getRowMeta(tableName, pkValue) {
      await ensureInit();
      const tbl = assertIdent(tableName, 'table');
      const meta = await loadMeta(tbl, String(pkValue));
      return {
        columnHlcs: meta.colHlcs,
        tombstoneHlc: meta.tombstoneHlc,
      };
    },
  };

  await ensureInit();
  return handle;
}

// ============================================================================
// 3. Zero-Style Query-Driven AST Sync & TTL Eviction
// ============================================================================

export type ZeroFilterOperator = '=' | '!=' | '<' | '<=' | '>' | '>=' | 'IN';

export interface ZeroAstPredicate {
  readonly column: string;
  readonly op: ZeroFilterOperator;
  readonly value: unknown;
}

export interface ZeroQueryAst {
  readonly table: string;
  readonly pkColumn?: string;
  readonly where?: readonly ZeroAstPredicate[];
  readonly orderBy?: ReadonlyArray<{ column: string; direction?: 'ASC' | 'DESC' }>;
  readonly limit?: number;
  readonly ttlMs?: number;
}

export interface CompiledZeroSql {
  readonly sql: string;
  readonly params: unknown[];
  readonly queryHash: string;
}

export function compileZeroAstToSql(ast: ZeroQueryAst): CompiledZeroSql {
  const table = assertIdent(ast.table, 'table');
  const params: unknown[] = [];
  const whereParts: string[] = [];

  const sortedWhere = [...(ast.where ?? [])].sort((a, b) =>
    a.column.toUpperCase().localeCompare(b.column.toUpperCase()),
  );

  for (const pred of sortedWhere) {
    const col = assertIdent(pred.column, 'column');
    if (pred.op === 'IN') {
      const arr = Array.isArray(pred.value) ? pred.value : [pred.value];
      if (arr.length === 0) {
        whereParts.push('1 = 0');
      } else {
        whereParts.push(`${col} IN (${arr.map(() => '?').join(', ')})`);
        params.push(...arr);
      }
    } else {
      whereParts.push(`${col} ${pred.op} ?`);
      params.push(pred.value);
    }
  }

  const firstClause =
    ast.limit !== undefined && ast.limit > 0 ? `FIRST ${Math.floor(ast.limit)} ` : '';
  const whereClause = whereParts.length > 0 ? ` WHERE ${whereParts.join(' AND ')}` : '';
  const orderClause =
    ast.orderBy && ast.orderBy.length > 0
      ? ` ORDER BY ${ast.orderBy
          .map((o) => `${assertIdent(o.column, 'orderBy')} ${o.direction === 'DESC' ? 'DESC' : 'ASC'}`)
          .join(', ')}`
      : '';

  const sql = `SELECT ${firstClause}* FROM ${table}${whereClause}${orderClause}`;
  const queryHash = `zq_${fnv1aHex(JSON.stringify({ sql, params }))}`;
  return { sql, params, queryHash };
}

export interface PersistedQuerySubscriptionInfo {
  readonly queryHash: string;
  readonly tableName: string;
  readonly pkColumn: string;
  readonly compiledSql: string;
  readonly refCount: number;
  readonly ttlMs: number;
  readonly rowKeys: readonly string[];
  readonly expiresAt: number | null;
}

export interface ZeroQuerySubscriptionHandle<T extends Row = Row> {
  readonly queryHash: string;
  readonly compiledSql: string;
  getRows(): Promise<T[]>;
  refresh(): Promise<T[]>;
  unsubscribe(nowMs?: number): Promise<void>;
}

export interface ZeroEvictionReport {
  readonly evictedSubscriptions: number;
  readonly evictedRows: number;
  readonly retainedSharedRows: number;
}

export interface ZeroQuerySyncEngine {
  init(): Promise<void>;
  subscribeQuery<T extends Row = Row>(
    ast: ZeroQueryAst,
    sourceFetcher: (compiled: CompiledZeroSql) => Promise<readonly T[]>,
    options?: {
      readonly onRows?: (rows: T[]) => void;
      readonly nowMs?: number;
    },
  ): Promise<ZeroQuerySubscriptionHandle<T>>;
  evictExpiredQueries(nowMs?: number): Promise<ZeroEvictionReport>;
  listSubscriptions(): Promise<PersistedQuerySubscriptionInfo[]>;
}

export async function createZeroQuerySync(
  db: ZeroSyncDatabaseExecutor,
  options: {
    readonly subscriptionsTable?: string;
    readonly defaultTtlMs?: number;
  } = {},
): Promise<ZeroQuerySyncEngine> {
  const subsTable = assertIdent(
    options.subscriptionsTable ?? DEFAULT_QUERY_SUBSCRIPTIONS_TABLE,
    'subscriptions table',
  );
  const defaultTtlMs = options.defaultTtlMs ?? 300_000;
  let initialized = false;

  async function ensureInit(): Promise<void> {
    if (initialized) return;
    const check = await db.query<{ CNT: number }>(
      `SELECT COUNT(*) AS CNT FROM RDB$RELATIONS WHERE TRIM(RDB$RELATION_NAME) = ?`,
      [subsTable],
    );
    if (Number(check.rows[0]?.CNT ?? 0) === 0) {
      await runExec(
        db,
        `CREATE TABLE ${subsTable} (
          QUERY_HASH VARCHAR(64) NOT NULL PRIMARY KEY,
          TABLE_NAME VARCHAR(64) NOT NULL,
          PK_COLUMN VARCHAR(64) NOT NULL,
          COMPILED_SQL VARCHAR(2048) NOT NULL,
          PARAMS_JSON VARCHAR(2048) NOT NULL,
          REF_COUNT INTEGER NOT NULL,
          TTL_MS BIGINT NOT NULL,
          ROW_KEYS_JSON BLOB SUB_TYPE TEXT NOT NULL,
          EXPIRES_AT BIGINT,
          UPDATED_AT BIGINT NOT NULL
        )`,
      );
    }
    initialized = true;
  }

  async function upsertHydratedRows(
    tableName: string,
    pkCol: string,
    rows: readonly Row[],
  ): Promise<string[]> {
    const rowKeys: string[] = [];
    for (const r of rows) {
      const upperEntries = Object.entries(r).map(
        ([k, v]) => [assertIdent(k, 'column'), v] as const,
      );
      const valMap = new Map<string, unknown>(upperEntries);
      const pkVal = valMap.get(pkCol);
      if (pkVal === undefined || pkVal === null) continue;
      rowKeys.push(String(pkVal));
      const cols = [...valMap.keys()];
      const placeholders = cols.map(() => '?').join(', ');
      await runExec(
        db,
        `UPDATE OR INSERT INTO ${tableName} (${cols.join(', ')}) VALUES (${placeholders}) MATCHING (${pkCol})`,
        cols.map((c) => valMap.get(c) ?? null),
      );
    }
    return rowKeys;
  }

  const engine: ZeroQuerySyncEngine = {
    init: ensureInit,

    async subscribeQuery<T extends Row = Row>(
      ast: ZeroQueryAst,
      sourceFetcher: (compiled: CompiledZeroSql) => Promise<readonly T[]>,
      subOpts?: { readonly onRows?: (rows: T[]) => void; readonly nowMs?: number },
    ): Promise<ZeroQuerySubscriptionHandle<T>> {
      await ensureInit();
      const tableName = assertIdent(ast.table, 'table');
      const pkCol = assertIdent(ast.pkColumn ?? 'ID', 'pkColumn');
      const ttlMs = ast.ttlMs ?? defaultTtlMs;
      const compiled = compileZeroAstToSql(ast);
      const now = subOpts?.nowMs ?? Date.now();

      const existingRes = await db.query<{ REF_COUNT: number }>(
        `SELECT REF_COUNT FROM ${subsTable} WHERE QUERY_HASH = ?`,
        [compiled.queryHash],
      );
      const nextRef = Number(existingRes.rows[0]?.REF_COUNT ?? 0) + 1;

      const remoteRows = await sourceFetcher(compiled);
      const rowKeys = await upsertHydratedRows(tableName, pkCol, remoteRows);

      await runExec(
        db,
        `UPDATE OR INSERT INTO ${subsTable}
          (QUERY_HASH, TABLE_NAME, PK_COLUMN, COMPILED_SQL, PARAMS_JSON, REF_COUNT, TTL_MS, ROW_KEYS_JSON, EXPIRES_AT, UPDATED_AT)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         MATCHING (QUERY_HASH)`,
        [
          compiled.queryHash,
          tableName,
          pkCol,
          compiled.sql,
          JSON.stringify(compiled.params),
          nextRef,
          ttlMs,
          JSON.stringify(rowKeys),
          null,
          now,
        ],
      );

      const getLocalRows = async (): Promise<T[]> => {
        const res = await db.query<T>(compiled.sql, compiled.params);
        return res.rows;
      };

      const initialLocal = await getLocalRows();
      subOpts?.onRows?.(initialLocal);

      let unsubscribed = false;

      return {
        queryHash: compiled.queryHash,
        compiledSql: compiled.sql,
        getRows: getLocalRows,
        async refresh(): Promise<T[]> {
          const freshRemote = await sourceFetcher(compiled);
          const freshKeys = await upsertHydratedRows(tableName, pkCol, freshRemote);
          await runExec(
            db,
            `UPDATE ${subsTable} SET ROW_KEYS_JSON = ?, UPDATED_AT = ? WHERE QUERY_HASH = ?`,
            [JSON.stringify(freshKeys), Date.now(), compiled.queryHash],
          );
          const rows = await getLocalRows();
          subOpts?.onRows?.(rows);
          return rows;
        },
        async unsubscribe(unsubNowMs = Date.now()): Promise<void> {
          if (unsubscribed) return;
          unsubscribed = true;
          const curRes = await db.query<{ REF_COUNT: number; TTL_MS: number }>(
            `SELECT REF_COUNT, TTL_MS FROM ${subsTable} WHERE QUERY_HASH = ?`,
            [compiled.queryHash],
          );
          const cur = curRes.rows[0];
          if (!cur) return;
          const newRef = Math.max(0, Number(cur.REF_COUNT) - 1);
          const expiresAt = newRef === 0 ? unsubNowMs + Number(cur.TTL_MS) : null;
          await runExec(
            db,
            `UPDATE ${subsTable} SET REF_COUNT = ?, EXPIRES_AT = ?, UPDATED_AT = ? WHERE QUERY_HASH = ?`,
            [newRef, expiresAt, unsubNowMs, compiled.queryHash],
          );
        },
      };
    },

    async evictExpiredQueries(nowMs = Date.now()): Promise<ZeroEvictionReport> {
      await ensureInit();
      const allSubs = await engine.listSubscriptions();
      const expired = allSubs.filter(
        (s) => s.refCount <= 0 && s.expiresAt !== null && s.expiresAt <= nowMs,
      );
      if (expired.length === 0) {
        return { evictedSubscriptions: 0, evictedRows: 0, retainedSharedRows: 0 };
      }

      const activeSetByTable = new Map<string, Set<string>>();
      for (const s of allSubs) {
        const isExp = s.refCount <= 0 && s.expiresAt !== null && s.expiresAt <= nowMs;
        if (isExp) continue;
        let set = activeSetByTable.get(s.tableName);
        if (!set) {
          set = new Set<string>();
          activeSetByTable.set(s.tableName, set);
        }
        for (const k of s.rowKeys) set.add(k);
      }

      let evictedRows = 0;
      let retainedSharedRows = 0;
      const deletedAlready = new Set<string>();

      for (const exp of expired) {
        const retainedKeys = activeSetByTable.get(exp.tableName) ?? new Set<string>();
        for (const key of exp.rowKeys) {
          const compound = `${exp.tableName}:${key}`;
          if (retainedKeys.has(key)) {
            retainedSharedRows += 1;
          } else if (!deletedAlready.has(compound)) {
            deletedAlready.add(compound);
            const numericKey = /^-?\d+$/.test(key) ? Number(key) : key;
            await runExec(
              db,
              `DELETE FROM ${exp.tableName} WHERE ${exp.pkColumn} = ?`,
              [numericKey],
            );
            evictedRows += 1;
          }
        }
        await runExec(db, `DELETE FROM ${subsTable} WHERE QUERY_HASH = ?`, [exp.queryHash]);
      }

      return {
        evictedSubscriptions: expired.length,
        evictedRows,
        retainedSharedRows,
      };
    },

    async listSubscriptions(): Promise<PersistedQuerySubscriptionInfo[]> {
      await ensureInit();
      const res = await db.query<{
        QUERY_HASH: string;
        TABLE_NAME: string;
        PK_COLUMN: string;
        COMPILED_SQL: string;
        REF_COUNT: number;
        TTL_MS: number;
        ROW_KEYS_JSON: string;
        EXPIRES_AT: number | null;
      }>(`SELECT * FROM ${subsTable} ORDER BY QUERY_HASH`);

      return res.rows.map((r) => ({
        queryHash: String(r.QUERY_HASH),
        tableName: String(r.TABLE_NAME),
        pkColumn: String(r.PK_COLUMN),
        compiledSql: String(r.COMPILED_SQL),
        refCount: Number(r.REF_COUNT),
        ttlMs: Number(r.TTL_MS),
        rowKeys: JSON.parse(String(r.ROW_KEYS_JSON || '[]')) as string[],
        expiresAt: r.EXPIRES_AT !== null && r.EXPIRES_AT !== undefined ? Number(r.EXPIRES_AT) : null,
      }));
    },
  };

  await ensureInit();
  return engine;
}
