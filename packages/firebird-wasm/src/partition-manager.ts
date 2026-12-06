/**
 * partition-manager.ts – `pg_partman`-Style Declarative Range / List / Hash
 * Table Partitioning, PSQL View Trigger Routing, Retention Drops & Compile-Time
 * `WHERE` Partition Pruning (`createPartitionManager`, `FB_PARTITIONS$`) (`M36 Item 3`).
 */

import type { QueryParams, QueryResult, Row } from './types';

export const DEFAULT_PARTITIONS_TABLE = 'FB_PARTITIONS$';
export const PARTITION_UNMATCHED_EXCEPTION = 'FB_PART_UNMATCHED$';

export type PartitionStrategy = 'range' | 'list' | 'hash';

export interface PartitionDatabaseExecutor {
  query<T extends Row = Row>(sql: string, params?: QueryParams): Promise<QueryResult<T>>;
  execute?(sql: string, params?: QueryParams): Promise<{ affectedRows: number }>;
  exec?(sql: string, params?: QueryParams): Promise<unknown>;
}

export interface PartitionColumnDef {
  readonly name: string;
  readonly type: string;
  readonly primaryKey?: boolean;
  readonly notNull?: boolean;
}

export type PartitionBoundSpec =
  | {
      readonly kind: 'range';
      /** Inclusive lower bound (`col >= lowerBound`). */
      readonly lowerBound: number | string;
      /** Exclusive upper bound (`col < upperBound`). */
      readonly upperBound: number | string;
    }
  | {
      readonly kind: 'list';
      readonly values: ReadonlyArray<number | string>;
    }
  | {
      readonly kind: 'hash';
      readonly modulus: number;
      readonly remainder: number;
    };

export interface ChildPartitionInput {
  readonly childTable: string;
  readonly bound: PartitionBoundSpec;
}

export interface CreatePartitionedTableOptions {
  readonly table: string;
  readonly columns: readonly PartitionColumnDef[];
  readonly partitionBy: {
    readonly strategy: PartitionStrategy;
    readonly column: string;
  };
  readonly partitions?: readonly ChildPartitionInput[];
}

export interface PersistedPartitionInfo {
  readonly parentTable: string;
  readonly childTable: string;
  readonly strategy: PartitionStrategy;
  readonly partitionColumn: string;
  readonly bound: PartitionBoundSpec;
  readonly boundSummary: string;
  readonly attached: boolean;
  readonly columns: readonly PartitionColumnDef[];
  readonly createdAt: string;
}

export interface PrunedSelectPlan {
  readonly sql: string;
  readonly scannedPartitions: readonly string[];
  readonly prunedPartitions: readonly string[];
}

export interface PartitionManagerHandle {
  readonly catalogTable: string;
  createPartitionedTable(spec: CreatePartitionedTableOptions): Promise<PersistedPartitionInfo[]>;
  addPartition(parentTable: string, partition: ChildPartitionInput): Promise<PersistedPartitionInfo>;
  premakeRangePartitions(
    parentTable: string,
    options: {
      readonly start: number;
      readonly step: number;
      readonly count: number;
      readonly namePrefix?: string;
    },
  ): Promise<PersistedPartitionInfo[]>;
  detachPartition(parentTable: string, childTable: string): Promise<void>;
  dropExpiredPartitions(
    parentTable: string,
    options: { readonly beforeUpperBound: number | string },
  ): Promise<{ readonly droppedPartitions: readonly string[] }>;
  planPrunedSelect(parentTable: string, sql: string): Promise<PrunedSelectPlan>;
  queryPruned<T extends Row = Row>(
    parentTable: string,
    sql: string,
    params?: QueryParams,
  ): Promise<QueryResult<T> & { readonly scannedPartitions: readonly string[]; readonly prunedPartitions: readonly string[] }>;
  listPartitions(parentTable?: string): Promise<PersistedPartitionInfo[]>;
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

function sqlLiteral(val: number | string): string {
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) throw new Error(`Invalid numeric partition bound: ${val}`);
    return String(val);
  }
  return `'${String(val).replace(/'/g, "''")}'`;
}

function formatBoundSummary(bound: PartitionBoundSpec): string {
  if (bound.kind === 'range') {
    return `[${bound.lowerBound}, ${bound.upperBound})`;
  }
  if (bound.kind === 'list') {
    return `IN (${bound.values.join(', ')})`;
  }
  return `MOD ${bound.modulus} = ${bound.remainder}`;
}

async function execDdl(
  db: PartitionDatabaseExecutor,
  sql: string,
  params?: QueryParams,
): Promise<void> {
  // Always prefer `db.exec` for scripts (such as `SET TERM ^ ;`) when present on FirebirdBrowser
  if (!params && typeof db.exec === 'function') {
    await db.exec(sql);
    return;
  }
  if (typeof db.execute === 'function') {
    await db.execute(sql, params);
    return;
  }
  if (typeof db.exec === 'function') {
    await db.exec(sql, params);
    return;
  }
  await db.query(sql, params);
}

function buildBoundPsqlCondition(colIdent: string, bound: PartitionBoundSpec): string {
  if (bound.kind === 'range') {
    return `(NEW."${colIdent}" >= ${sqlLiteral(bound.lowerBound)} AND NEW."${colIdent}" < ${sqlLiteral(bound.upperBound)})`;
  }
  if (bound.kind === 'list') {
    const listLits = bound.values.map(sqlLiteral).join(', ');
    return `(NEW."${colIdent}" IN (${listLits}))`;
  }
  return `(MOD(ABS(HASH(NEW."${colIdent}")), ${bound.modulus}) = ${bound.remainder})`;
}

function compareValues(a: number | string, b: number | string): number {
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  const na = Number(a);
  const nb = Number(b);
  if (!Number.isNaN(na) && !Number.isNaN(nb) && typeof a !== 'string') {
    return na - nb;
  }
  return String(a).localeCompare(String(b));
}

function parseSqlScalarToken(raw: string): number | string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  const num = Number(trimmed);
  if (!Number.isNaN(num)) return num;
  return trimmed;
}

function rangePartitionOverlapsPredicate(
  bound: Extract<PartitionBoundSpec, { kind: 'range' }>,
  col: string,
  whereClause: string,
): boolean {
  const colRe = `(?:"${col}"|${col})`;

  // 1. BETWEEN low AND high (inclusive `[low, high]`)
  const betweenRe = new RegExp(
    `\\b${colRe}\\s+BETWEEN\\s+('[^']*'|[-+]?\\d+(?:\\.\\d+)?)\\s+AND\\s+('[^']*'|[-+]?\\d+(?:\\.\\d+)?)`,
    'i',
  );
  const bm = betweenRe.exec(whereClause);
  if (bm) {
    const qLow = parseSqlScalarToken(bm[1]!);
    const qHigh = parseSqlScalarToken(bm[2]!);
    // Partition [lower, upper) overlaps [qLow, qHigh] iff lower <= qHigh && upper > qLow
    if (compareValues(bound.lowerBound, qHigh) > 0) return false;
    if (compareValues(bound.upperBound, qLow) <= 0) return false;
  }

  // 2. Binary comparisons `col OP literal`
  const cmpRe = new RegExp(
    `${colRe}\\s*(=|>=|>|<=|<)\\s*('[^']*'|[-+]?\\d+(?:\\.\\d+)?)`,
    'gi',
  );
  for (let m = cmpRe.exec(whereClause); m !== null; m = cmpRe.exec(whereClause)) {
    const op = m[1]!;
    const val = parseSqlScalarToken(m[2]!);
    if (op === '=') {
      if (compareValues(val, bound.lowerBound) < 0 || compareValues(val, bound.upperBound) >= 0) {
        return false;
      }
    } else if (op === '>') {
      // Needs values > val; partition max is < upperBound -> if upperBound <= val + eps (at least upperBound <= val), disjoint
      if (compareValues(bound.upperBound, val) <= 0) return false;
    } else if (op === '>=') {
      if (compareValues(bound.upperBound, val) <= 0) return false;
    } else if (op === '<') {
      if (compareValues(bound.lowerBound, val) >= 0) return false;
    } else if (op === '<=') {
      if (compareValues(bound.lowerBound, val) > 0) return false;
    }
  }

  return true;
}

/**
 * Rewrite a `SELECT ... FROM <parentTable> [WHERE ...]` query with compile-time partition pruning (`M36 Item 3`).
 */
export function rewritePartitionedSelect(
  rawSql: string,
  parentTable: string,
  partitions: readonly PersistedPartitionInfo[],
): PrunedSelectPlan {
  const parent = safeIdent(parentTable);
  const attached = partitions.filter((p) => p.parentTable === parent && p.attached);
  if (attached.length === 0) {
    return {
      sql: rawSql,
      scannedPartitions: [],
      prunedPartitions: [],
    };
  }

  const partCol = attached[0]!.partitionColumn;
  const whereMatch = /\bWHERE\s+([\s\S]+?)(?:\bGROUP\s+BY\b|\bORDER\s+BY\b|\bROWS\b|\bFETCH\b|$)/i.exec(
    rawSql,
  );
  const whereClause = whereMatch ? whereMatch[1]! : '';

  const scanned: string[] = [];
  const pruned: string[] = [];

  for (const p of attached) {
    let keep = true;
    if (whereClause) {
      if (p.bound.kind === 'range') {
        keep = rangePartitionOverlapsPredicate(p.bound, partCol, whereClause);
      } else if (p.bound.kind === 'list') {
        const eqRe = new RegExp(`(?:"${partCol}"|${partCol})\\s*=\\s*('[^']*'|[-+]?\\d+(?:\\.\\d+)?)`, 'i');
        const em = eqRe.exec(whereClause);
        if (em) {
          const val = parseSqlScalarToken(em[1]!);
          keep = p.bound.values.some((v) => String(v) === String(val));
        }
      }
    }
    if (keep) scanned.push(p.childTable);
    else pruned.push(p.childTable);
  }

  const fromRe = new RegExp(`\\bFROM\\s+(?:"${parent}"|${parent})\\b`, 'i');
  if (scanned.length === 0) {
    const firstChild = attached[0]!.childTable;
    const emptySub = `(SELECT * FROM "${firstChild}" WHERE 1 = 0) AS "${parent}"`;
    return {
      sql: rawSql.replace(fromRe, `FROM ${emptySub}`),
      scannedPartitions: [],
      prunedPartitions: pruned,
    };
  }

  if (scanned.length === 1) {
    return {
      sql: rawSql.replace(fromRe, `FROM "${scanned[0]!}" AS "${parent}"`),
      scannedPartitions: scanned,
      prunedPartitions: pruned,
    };
  }

  const unionSub = `(${scanned.map((c) => `SELECT * FROM "${c}"`).join(' UNION ALL ')}) AS "${parent}"`;
  return {
    sql: rawSql.replace(fromRe, `FROM ${unionSub}`),
    scannedPartitions: scanned,
    prunedPartitions: pruned,
  };
}

/**
 * Inspect persisted declarative partitions registered in `FB_PARTITIONS$` (`M36 Item 3`).
 */
export async function fetchPersistedPartitions(
  db: Pick<PartitionDatabaseExecutor, 'query'>,
  catalogTable = DEFAULT_PARTITIONS_TABLE,
  parentFilter?: string,
): Promise<PersistedPartitionInfo[]> {
  const tbl = safeIdent(catalogTable);
  const chk = await db.query<Record<string, unknown>>(
    'SELECT COUNT(*) AS CNT FROM RDB$RELATIONS WHERE TRIM(RDB$RELATION_NAME) = ?',
    [tbl],
  );
  if (Number(readCol(chk.rows[0] ?? {}, 'CNT') ?? 0) === 0) return [];

  const sql = parentFilter
    ? `SELECT * FROM "${tbl}" WHERE "PARENT_TABLE" = ? ORDER BY "PARENT_TABLE", "CREATED_AT", "CHILD_TABLE"`
    : `SELECT * FROM "${tbl}" ORDER BY "PARENT_TABLE", "CREATED_AT", "CHILD_TABLE"`;
  const params = parentFilter ? [safeIdent(parentFilter)] : undefined;
  const res = await db.query<Record<string, unknown>>(sql, params);

  return res.rows.map((r) => {
    const bound = JSON.parse(String(readCol(r, 'BOUND_JSON') ?? '{}')) as PartitionBoundSpec;
    const cols = JSON.parse(
      String(readCol(r, 'COLUMNS_JSON') ?? '[]'),
    ) as PartitionColumnDef[];
    const strat = String(readCol(r, 'STRATEGY') ?? 'range') as PartitionStrategy;
    return {
      parentTable: String(readCol(r, 'PARENT_TABLE') ?? ''),
      childTable: String(readCol(r, 'CHILD_TABLE') ?? ''),
      strategy: strat,
      partitionColumn: String(readCol(r, 'PARTITION_COL') ?? ''),
      bound,
      boundSummary: formatBoundSummary(bound),
      attached: Number(readCol(r, 'ATTACHED') ?? 0) === 1,
      columns: cols,
      createdAt: String(readCol(r, 'CREATED_AT') ?? ''),
    };
  });
}

/**
 * Create a `pg_partman`-style declarative Range / List / Hash partition manager (`M36 Item 3`).
 */
export async function createPartitionManager(
  db: PartitionDatabaseExecutor,
  options?: { catalogTable?: string },
): Promise<PartitionManagerHandle> {
  const catalogTable = safeIdent(options?.catalogTable ?? DEFAULT_PARTITIONS_TABLE);

  const chk = await db.query<Record<string, unknown>>(
    'SELECT COUNT(*) AS CNT FROM RDB$RELATIONS WHERE TRIM(RDB$RELATION_NAME) = ?',
    [catalogTable],
  );
  if (Number(readCol(chk.rows[0] ?? {}, 'CNT') ?? 0) === 0) {
    await execDdl(
      db,
      `CREATE TABLE "${catalogTable}" (
        "PARENT_TABLE" VARCHAR(63) NOT NULL,
        "CHILD_TABLE" VARCHAR(63) NOT NULL,
        "STRATEGY" VARCHAR(16) NOT NULL,
        "PARTITION_COL" VARCHAR(63) NOT NULL,
        "BOUND_JSON" VARCHAR(2048) NOT NULL,
        "COLUMNS_JSON" BLOB SUB_TYPE TEXT NOT NULL,
        "ATTACHED" SMALLINT DEFAULT 1 NOT NULL,
        "CREATED_AT" VARCHAR(40) NOT NULL,
        PRIMARY KEY ("PARENT_TABLE", "CHILD_TABLE")
      )`,
    );
  }

  const exChk = await db.query<Record<string, unknown>>(
    'SELECT COUNT(*) AS CNT FROM RDB$EXCEPTIONS WHERE TRIM(RDB$EXCEPTION_NAME) = ?',
    [PARTITION_UNMATCHED_EXCEPTION],
  );
  if (Number(readCol(exChk.rows[0] ?? {}, 'CNT') ?? 0) === 0) {
    await execDdl(
      db,
      `CREATE EXCEPTION "${PARTITION_UNMATCHED_EXCEPTION}" 'No attached partition matches the inserted partition key'`,
    );
  }

  const parentMetaCache = new Map<
    string,
    {
      strategy: PartitionStrategy;
      partitionColumn: string;
      columns: readonly PartitionColumnDef[];
    }
  >();

  const loadParentMeta = async (parentTable: string) => {
    const parent = safeIdent(parentTable);
    const cached = parentMetaCache.get(parent);
    if (cached) return cached;
    const rows = await fetchPersistedPartitions(db, catalogTable, parent);
    if (rows.length === 0) {
      throw new Error(`Unknown partitioned table: ${parent}`);
    }
    const meta = {
      strategy: rows[0]!.strategy,
      partitionColumn: rows[0]!.partitionColumn,
      columns: rows[0]!.columns,
    };
    parentMetaCache.set(parent, meta);
    return meta;
  };

  const ensureChildTableDdl = async (
    childTable: string,
    columns: readonly PartitionColumnDef[],
    partCol: string,
  ): Promise<void> => {
    const child = safeIdent(childTable);
    const relChk = await db.query<Record<string, unknown>>(
      'SELECT COUNT(*) AS CNT FROM RDB$RELATIONS WHERE TRIM(RDB$RELATION_NAME) = ?',
      [child],
    );
    if (Number(readCol(relChk.rows[0] ?? {}, 'CNT') ?? 0) > 0) return;

    const colDefs = columns.map((c) => {
      const cn = safeIdent(c.name);
      const nn = c.primaryKey || c.notNull ? ' NOT NULL' : '';
      const pk = c.primaryKey ? ' PRIMARY KEY' : '';
      return `"${cn}" ${c.type}${nn}${pk}`;
    });
    await execDdl(db, `CREATE TABLE "${child}" (${colDefs.join(', ')})`);
    await execDdl(db, `CREATE INDEX "IDX_P$${child}" ON "${child}" ("${partCol}")`);
  };

  const rebuildParentViewAndTrigger = async (parentTable: string): Promise<void> => {
    const parent = safeIdent(parentTable);
    const meta = await loadParentMeta(parent);
    const allParts = await fetchPersistedPartitions(db, catalogTable, parent);
    const attached = allParts.filter((p) => p.attached);
    const colNames = meta.columns.map((c) => `"${safeIdent(c.name)}"`);
    const colList = colNames.join(', ');

    let viewBodySql: string;
    if (attached.length === 0) {
      const dummyCols = meta.columns
        .map((c) => `CAST(NULL AS ${c.type}) AS "${safeIdent(c.name)}"`)
        .join(', ');
      viewBodySql = `SELECT ${dummyCols} FROM RDB$DATABASE WHERE 1 = 0`;
    } else {
      viewBodySql = attached
        .map((p) => `SELECT ${colList} FROM "${p.childTable}"`)
        .join(' UNION ALL ');
    }

    await execDdl(db, `CREATE OR ALTER VIEW "${parent}" (${colList}) AS ${viewBodySql}`);

    const newValuesList = meta.columns.map((c) => `NEW."${safeIdent(c.name)}"`).join(', ');
    const branches = attached.map((p, idx) => {
      const kw = idx === 0 ? 'IF' : 'ELSE IF';
      const cond = buildBoundPsqlCondition(meta.partitionColumn, p.bound);
      return `  ${kw} ${cond} THEN\n  BEGIN\n    INSERT INTO "${p.childTable}" (${colList}) VALUES (${newValuesList});\n  END`;
    });

    const bodyBlock =
      branches.length > 0
        ? `${branches.join('\n')}\n  ELSE\n  BEGIN\n    EXCEPTION "${PARTITION_UNMATCHED_EXCEPTION}";\n  END`
        : `  EXCEPTION "${PARTITION_UNMATCHED_EXCEPTION}";`;

    const trgName = `FB_PTRG$${parent}`.slice(0, 31);
    const triggerScript = [
      'SET TERM ^ ;',
      `CREATE OR ALTER TRIGGER "${trgName}" FOR "${parent}" ACTIVE BEFORE INSERT POSITION 0 AS`,
      'BEGIN',
      bodyBlock,
      'END^',
      'SET TERM ; ^',
    ].join('\n');
    await execDdl(db, triggerScript);
  };

  const handle: PartitionManagerHandle = {
    catalogTable,

    async createPartitionedTable(spec) {
      const parent = safeIdent(spec.table);
      const partCol = safeIdent(spec.partitionBy.column);
      const normCols = spec.columns.map((c) => ({
        ...c,
        name: safeIdent(c.name),
      }));
      parentMetaCache.set(parent, {
        strategy: spec.partitionBy.strategy,
        partitionColumn: partCol,
        columns: normCols,
      });

      const initial = spec.partitions ?? [];
      for (const p of initial) {
        const child = safeIdent(p.childTable);
        await ensureChildTableDdl(child, normCols, partCol);
        await execDdl(
          db,
          `UPDATE OR INSERT INTO "${catalogTable}"
             ("PARENT_TABLE", "CHILD_TABLE", "STRATEGY", "PARTITION_COL", "BOUND_JSON", "COLUMNS_JSON", "ATTACHED", "CREATED_AT")
           VALUES (?, ?, ?, ?, ?, ?, 1, ?)
           MATCHING ("PARENT_TABLE", "CHILD_TABLE")`,
          [
            parent,
            child,
            spec.partitionBy.strategy,
            partCol,
            JSON.stringify(p.bound),
            JSON.stringify(normCols),
            new Date().toISOString(),
          ],
        );
      }

      await rebuildParentViewAndTrigger(parent);
      return fetchPersistedPartitions(db, catalogTable, parent);
    },

    async addPartition(parentTable, partition) {
      const parent = safeIdent(parentTable);
      const child = safeIdent(partition.childTable);
      const meta = await loadParentMeta(parent);
      await ensureChildTableDdl(child, meta.columns, meta.partitionColumn);

      await execDdl(
        db,
        `UPDATE OR INSERT INTO "${catalogTable}"
           ("PARENT_TABLE", "CHILD_TABLE", "STRATEGY", "PARTITION_COL", "BOUND_JSON", "COLUMNS_JSON", "ATTACHED", "CREATED_AT")
         VALUES (?, ?, ?, ?, ?, ?, 1, ?)
         MATCHING ("PARENT_TABLE", "CHILD_TABLE")`,
        [
          parent,
          child,
          meta.strategy,
          meta.partitionColumn,
          JSON.stringify(partition.bound),
          JSON.stringify(meta.columns),
          new Date().toISOString(),
        ],
      );
      await rebuildParentViewAndTrigger(parent);
      const list = await fetchPersistedPartitions(db, catalogTable, parent);
      return list.find((p) => p.childTable === child)!;
    },

    async premakeRangePartitions(parentTable, pmOpts) {
      const parent = safeIdent(parentTable);
      const prefix = pmOpts.namePrefix ? safeIdent(pmOpts.namePrefix) : `${parent}_P`;
      const created: PersistedPartitionInfo[] = [];

      for (let i = 0; i < pmOpts.count; i++) {
        const low = pmOpts.start + i * pmOpts.step;
        const high = low + pmOpts.step;
        const childName = `${prefix}${low}`;
        const info = await handle.addPartition(parent, {
          childTable: childName,
          bound: { kind: 'range', lowerBound: low, upperBound: high },
        });
        created.push(info);
      }
      return created;
    },

    async detachPartition(parentTable, childTable) {
      const parent = safeIdent(parentTable);
      const child = safeIdent(childTable);
      await execDdl(
        db,
        `UPDATE "${catalogTable}" SET "ATTACHED" = 0 WHERE "PARENT_TABLE" = ? AND "CHILD_TABLE" = ?`,
        [parent, child],
      );
      await rebuildParentViewAndTrigger(parent);
    },

    async dropExpiredPartitions(parentTable, dropOpts) {
      const parent = safeIdent(parentTable);
      const all = await fetchPersistedPartitions(db, catalogTable, parent);
      const toDrop = all.filter(
        (p) =>
          p.bound.kind === 'range' &&
          compareValues(p.bound.upperBound, dropOpts.beforeUpperBound) <= 0,
      );
      if (toDrop.length === 0) return { droppedPartitions: [] };

      for (const p of toDrop) {
        await execDdl(
          db,
          `DELETE FROM "${catalogTable}" WHERE "PARENT_TABLE" = ? AND "CHILD_TABLE" = ?`,
          [parent, p.childTable],
        );
      }
      await rebuildParentViewAndTrigger(parent);
      for (const p of toDrop) {
        await execDdl(db, `DROP TABLE "${p.childTable}"`);
      }
      return { droppedPartitions: toDrop.map((p) => p.childTable) };
    },

    async planPrunedSelect(parentTable, sql) {
      const parts = await fetchPersistedPartitions(db, catalogTable, parentTable);
      return rewritePartitionedSelect(sql, parentTable, parts);
    },

    async queryPruned<T extends Row = Row>(parentTable: string, sql: string, params?: QueryParams) {
      const plan = await handle.planPrunedSelect(parentTable, sql);
      const res = await db.query<T>(plan.sql, params);
      return {
        ...res,
        scannedPartitions: plan.scannedPartitions,
        prunedPartitions: plan.prunedPartitions,
      };
    },

    listPartitions(parentTable) {
      return fetchPersistedPartitions(db, catalogTable, parentTable);
    },
  };

  return handle;
}
