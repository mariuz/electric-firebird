/**
 * electric-multishape-barrier.ts – Electric Atomic Multi-Shape Transaction Barrier
 * & Foreign-Key Topological Coalescer (`createAtomicMultiShapeSync`, `FB_SHAPE_BARRIERS$`)
 * (`M36 Item 1`).
 *
 * Prevents cross-table foreign-key tearing when syncing parent + child tables
 * (`ORDERS` + `ORDER_ITEMS`) across independent Electric `/v1/shape` streams by
 * staging changes per `txid`, sorting `INSERT`/`UPDATE` parent-first and `DELETE`
 * child-first from `RDB$REF_CONSTRAINTS`, and committing inside one Firebird transaction.
 */

import type { QueryParams, QueryResult, Row } from './types';

export const DEFAULT_SHAPE_BARRIERS_TABLE = 'FB_SHAPE_BARRIERS$';

export interface MultiShapeDatabaseExecutor {
  query<T extends Row = Row>(sql: string, params?: QueryParams): Promise<QueryResult<T>>;
  execute?(sql: string, params?: QueryParams): Promise<{ affectedRows: number }>;
  exec?(sql: string, params?: QueryParams): Promise<unknown>;
  transaction?<T>(fn: (tx: MultiShapeTxExecutor) => Promise<T>): Promise<T>;
}

export interface MultiShapeTxExecutor {
  query<T extends Row = Row>(sql: string, params?: QueryParams): Promise<QueryResult<T>>;
  execute?(sql: string, params?: QueryParams): Promise<{ affectedRows: number }>;
  exec?(sql: string, params?: QueryParams): Promise<unknown>;
}

export interface ForeignKeyEdge {
  readonly childTable: string;
  readonly parentTable: string;
}

export interface MultiShapeDefinition {
  readonly shapeId: string;
  readonly table: string;
  readonly primaryKey?: readonly string[];
  readonly url?: string;
  readonly params?: Readonly<Record<string, string>>;
}

export interface MultiShapeOperation {
  readonly table?: string;
  readonly operation: 'insert' | 'update' | 'delete';
  readonly key?: Record<string, unknown>;
  readonly value?: Record<string, unknown>;
}

export interface StageShapeBatchInput {
  readonly txid: string | number;
  readonly operations: readonly MultiShapeOperation[];
  /** Override which shape IDs participate in this `txid` barrier (defaults to all configured `requiredShapes` or all shapes). */
  readonly expectedShapes?: readonly string[];
  /** Commit immediately if this single shape explicitly marks the transaction complete. */
  readonly forceCommit?: boolean;
}

export interface AtomicBarrierCommitEvent {
  readonly txid: string;
  readonly shapes: readonly string[];
  readonly appliedOperations: number;
  readonly tableOrder: readonly string[];
  readonly committedAt: string;
}

export interface PersistedShapeBarrierInfo {
  readonly txid: string;
  readonly shapes: readonly string[];
  readonly expectedCount: number;
  readonly arrivedCount: number;
  readonly opCount: number;
  readonly status: 'PENDING' | 'COMMITTED';
  readonly committedAt: string | null;
}

export interface CreateAtomicMultiShapeSyncOptions {
  readonly shapes: readonly MultiShapeDefinition[];
  /** Explicit FK edges (`undefined` introspects `RDB$REF_CONSTRAINTS` automatically). */
  readonly foreignKeys?: readonly ForeignKeyEdge[];
  /** Subset of shape IDs required before auto-committing a `txid` barrier (defaults to all `shapes`). */
  readonly requiredShapes?: readonly string[];
  /** Maximum hold window in ms before incomplete barriers can be released via `flushExpired()` or timer. @default 5000 */
  readonly maxHoldMs?: number;
  readonly barriersTable?: string;
  readonly fetch?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
}

export interface AtomicMultiShapeSyncHandle {
  readonly barriersTable: string;
  readonly insertTableOrder: readonly string[];
  readonly deleteTableOrder: readonly string[];
  stageShapeBatch(
    shapeId: string,
    batch: StageShapeBatchInput,
  ): Promise<{ committed: boolean; commitEvent?: AtomicBarrierCommitEvent }>;
  flushBarrier(txid: string | number): Promise<AtomicBarrierCommitEvent | null>;
  flushAllPending(): Promise<AtomicBarrierCommitEvent[]>;
  pullShapesOnce(): Promise<AtomicBarrierCommitEvent[]>;
  listBarriers(): Promise<PersistedShapeBarrierInfo[]>;
  onCommit(listener: (ev: AtomicBarrierCommitEvent) => void): () => void;
  stats(): {
    readonly pendingBarriers: number;
    readonly committedBarriers: number;
    readonly totalOperationsApplied: number;
  };
}

function readCol(row: Record<string, unknown>, col: string): unknown {
  if (col in row) return row[col];
  const u = col.toUpperCase();
  if (u in row) return row[u];
  return row[col.toLowerCase()];
}

function safeIdent(name: string): string {
  const cleaned = name.trim().toUpperCase();
  if (!/^[A-Z_][A-Z0-9_$]*$/.test(cleaned)) {
    throw new Error(`Invalid SQL identifier: ${name}`);
  }
  return cleaned;
}

async function execSql(
  ex: MultiShapeTxExecutor,
  sql: string,
  params?: QueryParams,
): Promise<void> {
  if (typeof ex.execute === 'function') {
    await ex.execute(sql, params);
    return;
  }
  if (typeof ex.exec === 'function') {
    await ex.exec(sql, params);
    return;
  }
  await ex.query(sql, params);
}

/**
 * Discover `(childTable -> parentTable)` foreign-key edges from Firebird's `RDB$REF_CONSTRAINTS` (`M36 Item 1`).
 */
export async function discoverForeignKeyEdges(
  db: Pick<MultiShapeDatabaseExecutor, 'query'>,
): Promise<ForeignKeyEdge[]> {
  try {
    const res = await db.query<Record<string, unknown>>(
      `SELECT TRIM(fk_rc.RDB$RELATION_NAME) AS CHILD_TBL,
              TRIM(pk_rc.RDB$RELATION_NAME) AS PARENT_TBL
       FROM RDB$REF_CONSTRAINTS ref
       JOIN RDB$RELATION_CONSTRAINTS fk_rc ON fk_rc.RDB$CONSTRAINT_NAME = ref.RDB$CONSTRAINT_NAME
       JOIN RDB$RELATION_CONSTRAINTS pk_rc ON pk_rc.RDB$CONSTRAINT_NAME = ref.RDB$CONST_NAME_UQ`,
    );
    return res.rows
      .map((r) => ({
        childTable: String(readCol(r, 'CHILD_TBL') ?? '').toUpperCase(),
        parentTable: String(readCol(r, 'PARENT_TBL') ?? '').toUpperCase(),
      }))
      .filter((e) => e.childTable && e.parentTable && e.childTable !== e.parentTable);
  } catch {
    return [];
  }
}

/**
 * Topologically order tables so parent tables precede child tables (`insertOrder`)
 * and child tables precede parent tables on deletion (`deleteOrder`) (`M36 Item 1`).
 */
export function topologicalSortTablesByFk(
  tables: readonly string[],
  edges: readonly ForeignKeyEdge[],
): { insertOrder: string[]; deleteOrder: string[] } {
  const normTables = [...new Set(tables.map((t) => safeIdent(t)))];
  const tableSet = new Set(normTables);
  const inDegree = new Map<string, number>();
  const dependents = new Map<string, Set<string>>();

  for (const t of normTables) {
    inDegree.set(t, 0);
    dependents.set(t, new Set());
  }

  for (const e of edges) {
    const child = safeIdent(e.childTable);
    const parent = safeIdent(e.parentTable);
    if (!tableSet.has(child) || !tableSet.has(parent) || child === parent) continue;
    const deps = dependents.get(parent)!;
    if (!deps.has(child)) {
      deps.add(child);
      inDegree.set(child, (inDegree.get(child) ?? 0) + 1);
    }
  }

  const queue: string[] = [];
  for (const [t, deg] of inDegree.entries()) {
    if (deg === 0) queue.push(t);
  }

  const insertOrder: string[] = [];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    insertOrder.push(cur);
    for (const child of dependents.get(cur) ?? []) {
      const nextDeg = (inDegree.get(child) ?? 1) - 1;
      inDegree.set(child, nextDeg);
      if (nextDeg === 0) queue.push(child);
    }
  }

  // Append any remaining tables involved in self/cyclic references deterministically
  for (const t of normTables) {
    if (!insertOrder.includes(t)) insertOrder.push(t);
  }

  return {
    insertOrder,
    deleteOrder: [...insertOrder].reverse(),
  };
}

export async function fetchPersistedShapeBarriers(
  db: Pick<MultiShapeDatabaseExecutor, 'query'>,
  barriersTable = DEFAULT_SHAPE_BARRIERS_TABLE,
): Promise<PersistedShapeBarrierInfo[]> {
  const tbl = safeIdent(barriersTable);
  const chk = await db.query<Record<string, unknown>>(
    'SELECT COUNT(*) AS CNT FROM RDB$RELATIONS WHERE TRIM(RDB$RELATION_NAME) = ?',
    [tbl],
  );
  if (Number(readCol(chk.rows[0] ?? {}, 'CNT') ?? 0) === 0) return [];

  const res = await db.query<Record<string, unknown>>(
    `SELECT "TX_ID", "SHAPES_CSV", "EXPECTED_COUNT", "ARRIVED_COUNT", "OP_COUNT", "STATUS", "COMMITTED_AT"
     FROM "${tbl}"
     ORDER BY "TX_ID" ASC`,
  );
  return res.rows.map((r) => {
    const csv = String(readCol(r, 'SHAPES_CSV') ?? '');
    const statusRaw = String(readCol(r, 'STATUS') ?? 'PENDING');
    return {
      txid: String(readCol(r, 'TX_ID') ?? ''),
      shapes: csv ? csv.split(',').filter(Boolean) : [],
      expectedCount: Number(readCol(r, 'EXPECTED_COUNT') ?? 0),
      arrivedCount: Number(readCol(r, 'ARRIVED_COUNT') ?? 0),
      opCount: Number(readCol(r, 'OP_COUNT') ?? 0),
      status: statusRaw === 'COMMITTED' ? 'COMMITTED' : 'PENDING',
      committedAt:
        readCol(r, 'COMMITTED_AT') != null ? String(readCol(r, 'COMMITTED_AT')) : null,
    };
  });
}

interface PendingBarrierState {
  readonly txid: string;
  readonly createdAtMs: number;
  readonly expectedShapes: Set<string>;
  readonly arrivedShapes: Set<string>;
  readonly ops: Array<MultiShapeOperation & { resolvedTable: string }>;
}

/**
 * Create an atomic multi-shape transaction barrier & FK-ordered coalescer (`M36 Item 1`).
 */
export async function createAtomicMultiShapeSync(
  db: MultiShapeDatabaseExecutor,
  options: CreateAtomicMultiShapeSyncOptions,
): Promise<AtomicMultiShapeSyncHandle> {
  if (options.shapes.length === 0) {
    throw new Error('createAtomicMultiShapeSync requires at least one shape definition');
  }
  const barriersTable = safeIdent(options.barriersTable ?? DEFAULT_SHAPE_BARRIERS_TABLE);
  const shapeById = new Map<string, MultiShapeDefinition>();
  const pkByTable = new Map<string, readonly string[]>();

  for (const s of options.shapes) {
    shapeById.set(s.shapeId, s);
    const tbl = safeIdent(s.table);
    if (s.primaryKey && s.primaryKey.length > 0) {
      pkByTable.set(tbl, s.primaryKey.map(safeIdent));
    }
  }

  const fkEdges = options.foreignKeys ?? (await discoverForeignKeyEdges(db));
  const { insertOrder, deleteOrder } = topologicalSortTablesByFk(
    options.shapes.map((s) => s.table),
    fkEdges,
  );
  const insertRank = new Map(insertOrder.map((t, idx) => [t, idx]));
  const deleteRank = new Map(deleteOrder.map((t, idx) => [t, idx]));

  // Discover primary keys for any configured tables without explicit `primaryKey`
  for (const tbl of insertOrder) {
    if (!pkByTable.has(tbl)) {
      const pkRes = await db.query<Record<string, unknown>>(
        `SELECT TRIM(s.RDB$FIELD_NAME) AS KNAME
         FROM RDB$RELATION_CONSTRAINTS c
         JOIN RDB$INDEX_SEGMENTS s ON s.RDB$INDEX_NAME = c.RDB$INDEX_NAME
         WHERE TRIM(c.RDB$RELATION_NAME) = ? AND c.RDB$CONSTRAINT_TYPE = 'PRIMARY KEY'
         ORDER BY s.RDB$FIELD_POSITION`,
        [tbl],
      );
      const discovered = pkRes.rows.map((r) => String(readCol(r, 'KNAME') ?? '').toUpperCase()).filter(Boolean);
      pkByTable.set(tbl, discovered.length > 0 ? discovered : ['ID']);
    }
  }

  const chk = await db.query<Record<string, unknown>>(
    'SELECT COUNT(*) AS CNT FROM RDB$RELATIONS WHERE TRIM(RDB$RELATION_NAME) = ?',
    [barriersTable],
  );
  if (Number(readCol(chk.rows[0] ?? {}, 'CNT') ?? 0) === 0) {
    await execSql(
      db,
      `CREATE TABLE "${barriersTable}" (
        "TX_ID" VARCHAR(64) NOT NULL PRIMARY KEY,
        "SHAPES_CSV" VARCHAR(512) NOT NULL,
        "EXPECTED_COUNT" INTEGER NOT NULL,
        "ARRIVED_COUNT" INTEGER NOT NULL,
        "OP_COUNT" INTEGER NOT NULL,
        "STATUS" VARCHAR(16) NOT NULL,
        "COMMITTED_AT" VARCHAR(40)
      )`,
    );
  }

  const defaultRequired = options.requiredShapes
    ? [...options.requiredShapes]
    : options.shapes.map((s) => s.shapeId);
  const pending = new Map<string, PendingBarrierState>();
  const shapeOffsets = new Map<string, { offset: string; handle?: string }>();
  const listeners = new Set<(ev: AtomicBarrierCommitEvent) => void>();
  let committedBarriers = 0;
  let totalOperationsApplied = 0;

  const applySingleOp = async (
    tx: MultiShapeTxExecutor,
    op: MultiShapeOperation & { resolvedTable: string },
  ): Promise<void> => {
    const tbl = op.resolvedTable;
    const pkCols = pkByTable.get(tbl) ?? ['ID'];
    const rawVals: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(op.value ?? {})) {
      rawVals[safeIdent(k)] = v;
    }
    for (const [k, v] of Object.entries(op.key ?? {})) {
      rawVals[safeIdent(k)] = v;
    }

    if (op.operation === 'delete') {
      const whereParts = pkCols.map((k) => `"${k}" = ?`);
      const whereParams = pkCols.map((k) => rawVals[k] ?? null);
      await execSql(tx, `DELETE FROM "${tbl}" WHERE ${whereParts.join(' AND ')}`, whereParams);
      return;
    }

    if (op.operation === 'insert') {
      const cols = Object.keys(rawVals);
      const vals = cols.map((c) => rawVals[c] ?? null);
      await execSql(
        tx,
        `UPDATE OR INSERT INTO "${tbl}" (${cols.map((c) => `"${c}"`).join(', ')}) ` +
          `VALUES (${cols.map(() => '?').join(', ')}) MATCHING (${pkCols.map((k) => `"${k}"`).join(', ')})`,
        vals,
      );
      return;
    }

    const nonPkCols = Object.keys(rawVals).filter((c) => !pkCols.includes(c));
    if (nonPkCols.length === 0) return;
    const setSql = nonPkCols.map((c) => `"${c}" = ?`).join(', ');
    const whereSql = pkCols.map((k) => `"${k}" = ?`).join(' AND ');
    await execSql(tx, `UPDATE "${tbl}" SET ${setSql} WHERE ${whereSql}`, [
      ...nonPkCols.map((c) => rawVals[c] ?? null),
      ...pkCols.map((k) => rawVals[k] ?? null),
    ]);
  };

  const commitBarrierInternal = async (
    state: PendingBarrierState,
  ): Promise<AtomicBarrierCommitEvent> => {
    pending.delete(state.txid);

    // Order operations so DELETEs run child->parent first, then INSERT/UPDATE run parent->child!
    const deletes = state.ops
      .filter((o) => o.operation === 'delete')
      .sort(
        (a, b) =>
          (deleteRank.get(a.resolvedTable) ?? 999) - (deleteRank.get(b.resolvedTable) ?? 999),
      );
    const upserts = state.ops
      .filter((o) => o.operation !== 'delete')
      .sort(
        (a, b) =>
          (insertRank.get(a.resolvedTable) ?? 999) - (insertRank.get(b.resolvedTable) ?? 999),
      );
    const orderedOps = [...deletes, ...upserts];
    const committedAt = new Date().toISOString();
    const shapesArr = [...state.arrivedShapes];
    const touchedTables = [...new Set(orderedOps.map((o) => o.resolvedTable))];

    const executeBatch = async (tx: MultiShapeTxExecutor) => {
      for (const op of orderedOps) {
        await applySingleOp(tx, op);
      }
      await execSql(
        tx,
        `UPDATE OR INSERT INTO "${barriersTable}"
           ("TX_ID", "SHAPES_CSV", "EXPECTED_COUNT", "ARRIVED_COUNT", "OP_COUNT", "STATUS", "COMMITTED_AT")
         VALUES (?, ?, ?, ?, ?, 'COMMITTED', ?)
         MATCHING ("TX_ID")`,
        [
          state.txid,
          shapesArr.join(','),
          state.expectedShapes.size,
          shapesArr.length,
          orderedOps.length,
          committedAt,
        ],
      );
    };

    if (typeof db.transaction === 'function') {
      await db.transaction(executeBatch);
    } else {
      await executeBatch(db);
    }

    committedBarriers++;
    totalOperationsApplied += orderedOps.length;
    const ev: AtomicBarrierCommitEvent = {
      txid: state.txid,
      shapes: shapesArr,
      appliedOperations: orderedOps.length,
      tableOrder: touchedTables,
      committedAt,
    };
    for (const fn of listeners) fn(ev);
    return ev;
  };

  const handle: AtomicMultiShapeSyncHandle = {
    barriersTable,
    insertTableOrder: insertOrder,
    deleteTableOrder: deleteOrder,

    async stageShapeBatch(shapeId, batch) {
      const shapeDef = shapeById.get(shapeId);
      if (!shapeDef) {
        throw new Error(`Unknown shapeId "${shapeId}"`);
      }
      const txidStr = String(batch.txid);
      let state = pending.get(txidStr);
      if (!state) {
        state = {
          txid: txidStr,
          createdAtMs: Date.now(),
          expectedShapes: new Set(batch.expectedShapes ?? defaultRequired),
          arrivedShapes: new Set(),
          ops: [],
        };
        pending.set(txidStr, state);
      } else if (batch.expectedShapes) {
        for (const s of batch.expectedShapes) state.expectedShapes.add(s);
      }

      state.arrivedShapes.add(shapeId);
      const defaultTbl = safeIdent(shapeDef.table);
      for (const op of batch.operations) {
        state.ops.push({
          ...op,
          resolvedTable: op.table ? safeIdent(op.table) : defaultTbl,
        });
      }

      const allExpectedArrived = [...state.expectedShapes].every((s) =>
        state!.arrivedShapes.has(s),
      );

      if (allExpectedArrived || batch.forceCommit) {
        const commitEvent = await commitBarrierInternal(state);
        return { committed: true, commitEvent };
      }

      await execSql(
        db,
        `UPDATE OR INSERT INTO "${barriersTable}"
           ("TX_ID", "SHAPES_CSV", "EXPECTED_COUNT", "ARRIVED_COUNT", "OP_COUNT", "STATUS", "COMMITTED_AT")
         VALUES (?, ?, ?, ?, ?, 'PENDING', NULL)
         MATCHING ("TX_ID")`,
        [
          state.txid,
          [...state.arrivedShapes].join(','),
          state.expectedShapes.size,
          state.arrivedShapes.size,
          state.ops.length,
        ],
      );
      return { committed: false };
    },

    async flushBarrier(txid) {
      const state = pending.get(String(txid));
      if (!state) return null;
      return commitBarrierInternal(state);
    },

    async flushAllPending() {
      const events: AtomicBarrierCommitEvent[] = [];
      for (const state of [...pending.values()]) {
        events.push(await commitBarrierInternal(state));
      }
      return events;
    },

    async pullShapesOnce() {
      const fetchFn = options.fetch ?? globalThis.fetch;
      const byTxid = new Map<
        string,
        Map<string, MultiShapeOperation[]>
      >();

      for (const s of options.shapes) {
        if (!s.url) continue;
        const cur = shapeOffsets.get(s.shapeId) ?? { offset: '-1' };
        const u = new URL(s.url, 'http://localhost');
        u.searchParams.set('table', s.table);
        u.searchParams.set('offset', cur.offset);
        if (cur.handle) u.searchParams.set('handle', cur.handle);
        for (const [k, v] of Object.entries(s.params ?? {})) {
          u.searchParams.set(k, v);
        }

        const res = await fetchFn(u.toString());
        if (!res.ok) continue;
        const nextHandle = res.headers.get('electric-handle') ?? cur.handle;
        const nextOffset = res.headers.get('electric-offset') ?? cur.offset;
        shapeOffsets.set(s.shapeId, { offset: nextOffset, handle: nextHandle });

        const messages = (await res.json()) as Array<{
          headers?: { operation?: string; txids?: Array<string | number> };
          key?: string;
          value?: Record<string, unknown>;
        }>;

        for (const msg of messages) {
          const opName = msg.headers?.operation;
          if (opName !== 'insert' && opName !== 'update' && opName !== 'delete') continue;
          const txid = String(msg.headers?.txids?.[0] ?? `snap_${nextOffset}`);
          let shapeMap = byTxid.get(txid);
          if (!shapeMap) {
            shapeMap = new Map();
            byTxid.set(txid, shapeMap);
          }
          let list = shapeMap.get(s.shapeId);
          if (!list) {
            list = [];
            shapeMap.set(s.shapeId, list);
          }
          list.push({
            table: s.table,
            operation: opName,
            value: msg.value ?? {},
          });
        }
      }

      const committed: AtomicBarrierCommitEvent[] = [];
      for (const [txid, shapeMap] of byTxid.entries()) {
        const participatingShapes = [...shapeMap.keys()];
        for (const [shapeId, ops] of shapeMap.entries()) {
          const out = await handle.stageShapeBatch(shapeId, {
            txid,
            operations: ops,
            expectedShapes: participatingShapes,
          });
          if (out.committed && out.commitEvent) {
            committed.push(out.commitEvent);
          }
        }
      }
      return committed;
    },

    listBarriers() {
      return fetchPersistedShapeBarriers(db, barriersTable);
    },

    onCommit(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    stats() {
      return {
        pendingBarriers: pending.size,
        committedBarriers,
        totalOperationsApplied,
      };
    },
  };

  return handle;
}
