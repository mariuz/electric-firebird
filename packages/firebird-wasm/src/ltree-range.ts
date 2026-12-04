/**
 * ltree-range.ts – PostgreSQL `ltree` Hierarchical Materialized Path Labels
 * (`createLtreeIndex`, `FB_LTREE_INDEX$`, `lquery` Wildcards, `lca`, `subpath`, `nlevel`)
 * & Range / Calendar Exclusion Constraints (`createRangeExclusionIndex`, `FB_EXCLUSION_INDEX$`)
 * (`M34 Item 3`).
 */

import type { QueryParams, QueryResult, Row } from './types';

export const DEFAULT_LTREE_INDEX_TABLE = 'FB_LTREE_INDEX$';
export const DEFAULT_EXCLUSION_INDEX_TABLE = 'FB_EXCLUSION_INDEX$';
export const EXCLUSION_VIOLATION_EXCEPTION = 'FB_EXCL_VIOLATION$';

export interface LtreeRangeDatabase {
  query<T extends Row = Row>(sql: string, params?: QueryParams): Promise<QueryResult<T>>;
  execute?(sql: string, params?: QueryParams): Promise<{ affectedRows: number }>;
  exec?(sql: string, params?: QueryParams): Promise<unknown>;
  onQuery?: (listener: (event: { sql: string; params?: unknown }) => void) => () => void;
  registerFunction?: (
    name: string,
    options: { args: string[]; returns: string; deterministic?: boolean },
    fn: (...args: unknown[]) => unknown,
  ) => Promise<unknown>;
}

// ---------------------------------------------------------------------------
// 1. PostgreSQL `ltree` Path Algebra & `lquery` Pattern Engine
// ---------------------------------------------------------------------------

export function splitLtree(path: string): string[] {
  const trimmed = path.trim();
  if (!trimmed) return [];
  return trimmed.split('.').filter(Boolean);
}

/** `nlevel(ltree)` — number of labels in path (`'Org.Eng.Db'` -> `3`). */
export function ltreeNlevel(path: string): number {
  return splitLtree(path).length;
}

/** `subpath(ltree, offset [, len])` — slice of labels supporting negative offsets. */
export function ltreeSubpath(path: string, offset: number, len?: number): string {
  const parts = splitLtree(path);
  const start = offset < 0 ? Math.max(0, parts.length + offset) : offset;
  const end =
    len === undefined
      ? parts.length
      : len < 0
        ? Math.max(start, parts.length + len)
        : start + len;
  return parts.slice(start, end).join('.');
}

/** `lca(ltree[])` — lowest common ancestor prefix of two or more `ltree` paths. */
export function ltreeLca(paths: readonly string[]): string | null {
  if (paths.length === 0) return null;
  const splitAll = paths.map(splitLtree);
  const first = splitAll[0]!;
  const common: string[] = [];
  for (let i = 0; i < first.length; i++) {
    const lbl = first[i]!;
    if (splitAll.every((arr) => arr[i] === lbl)) {
      common.push(lbl);
    } else {
      break;
    }
  }
  return common.join('.');
}

/** `anc @> desc` — returns `true` if `ancestor` is an ancestor of (or equal to) `descendant`. */
export function ltreeIsAncestor(ancestor: string, descendant: string): boolean {
  const a = splitLtree(ancestor);
  const d = splitLtree(descendant);
  if (a.length > d.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== d[i]) return false;
  }
  return true;
}

/** `desc <@ anc` — returns `true` if `descendant` is a descendant of (or equal to) `ancestor`. */
export const ltreeIsDescendant = (descendant: string, ancestor: string): boolean =>
  ltreeIsAncestor(ancestor, descendant);

interface LqueryToken {
  readonly kind: 'star' | 'label';
  readonly min: number;
  readonly max: number;
  readonly negated?: boolean;
  readonly alternatives?: ReadonlyArray<{ prefix: boolean; caseInsensitive: boolean; text: string }>;
}

function parseLquery(pattern: string): LqueryToken[] {
  const rawTokens = pattern.trim().split('.').filter(Boolean);
  return rawTokens.map((tok) => {
    if (tok.startsWith('*')) {
      let min = 0;
      let max = Infinity;
      const qMatch = /^\*\{(\d+)?(?:,(\d+)?)?\}$/.exec(tok);
      if (qMatch) {
        if (tok.includes(',')) {
          min = qMatch[1] !== undefined ? Number(qMatch[1]) : 0;
          max = qMatch[2] !== undefined ? Number(qMatch[2]) : Infinity;
        } else if (qMatch[1] !== undefined) {
          min = Number(qMatch[1]);
          max = min;
        }
      }
      return { kind: 'star', min, max };
    }

    const negated = tok.startsWith('!');
    const body = negated ? tok.slice(1) : tok;
    const alts = body.split('|').map((alt) => {
      let clean = alt;
      let prefix = false;
      let caseInsensitive = false;
      if (clean.endsWith('*@') || clean.endsWith('@*')) {
        prefix = true;
        caseInsensitive = true;
        clean = clean.slice(0, -2);
      } else if (clean.endsWith('*')) {
        prefix = true;
        clean = clean.slice(0, -1);
      } else if (clean.endsWith('@')) {
        caseInsensitive = true;
        clean = clean.slice(0, -1);
      }
      return { prefix, caseInsensitive, text: clean };
    });

    return { kind: 'label', min: 1, max: 1, negated, alternatives: alts };
  });
}

function labelMatchesToken(label: string, tok: LqueryToken): boolean {
  const matched = (tok.alternatives ?? []).some((alt) => {
    const a = alt.caseInsensitive ? label.toLowerCase() : label;
    const b = alt.caseInsensitive ? alt.text.toLowerCase() : alt.text;
    return alt.prefix ? a.startsWith(b) : a === b;
  });
  return tok.negated ? !matched : matched;
}

/** `ltree ~ lquery` — match a materialized path against a PostgreSQL `lquery` pattern (`*.Eng.*{1,2}`). */
export function matchesLquery(path: string, lqueryPattern: string): boolean {
  const labels = splitLtree(path);
  const tokens = parseLquery(lqueryPattern);

  const memo = new Map<string, boolean>();
  const step = (li: number, ti: number): boolean => {
    const key = `${li}:${ti}`;
    if (memo.has(key)) return memo.get(key)!;
    let res = false;

    if (ti === tokens.length) {
      res = li === labels.length;
    } else {
      const tok = tokens[ti]!;
      if (tok.kind === 'star') {
        const maxTake = Math.min(tok.max, labels.length - li);
        for (let take = tok.min; take <= maxTake; take++) {
          if (step(li + take, ti + 1)) {
            res = true;
            break;
          }
        }
      } else if (li < labels.length && labelMatchesToken(labels[li]!, tok)) {
        res = step(li + 1, ti + 1);
      }
    }

    memo.set(key, res);
    return res;
  };

  return step(0, 0);
}

/** Register Postgres `ltree` scalar SQL UDRs on `db` (`M34 Item 3`). */
export async function registerLtreeFunctions(db: LtreeRangeDatabase): Promise<void> {
  if (typeof db.registerFunction !== 'function') {
    throw new Error('Database instance does not support registerFunction().');
  }
  await db.registerFunction(
    'LTREE_NLEVEL',
    { args: ['VARCHAR(1024)'], returns: 'INTEGER', deterministic: true },
    (p) => ltreeNlevel(String(p ?? '')),
  );
  await db.registerFunction(
    'LTREE_SUBPATH',
    { args: ['VARCHAR(1024)', 'INTEGER', 'INTEGER'], returns: 'VARCHAR(1024)', deterministic: true },
    (p, off, len) =>
      len === null || len === undefined
        ? ltreeSubpath(String(p ?? ''), Number(off ?? 0))
        : ltreeSubpath(String(p ?? ''), Number(off ?? 0), Number(len)),
  );
  await db.registerFunction(
    'LTREE_LCA',
    { args: ['VARCHAR(1024)', 'VARCHAR(1024)'], returns: 'VARCHAR(1024)', deterministic: true },
    (a, b) => ltreeLca([String(a ?? ''), String(b ?? '')]),
  );
  await db.registerFunction(
    'LTREE_IS_ANCESTOR',
    { args: ['VARCHAR(1024)', 'VARCHAR(1024)'], returns: 'SMALLINT', deterministic: true },
    (anc, desc) => (ltreeIsAncestor(String(anc ?? ''), String(desc ?? '')) ? 1 : 0),
  );
  await db.registerFunction(
    'LTREE_MATCHES',
    { args: ['VARCHAR(1024)', 'VARCHAR(512)'], returns: 'SMALLINT', deterministic: true },
    (p, lq) => (matchesLquery(String(p ?? ''), String(lq ?? '')) ? 1 : 0),
  );
}

export interface LtreeIndexInfo {
  readonly indexName: string;
  readonly tableName: string;
  readonly columnName: string;
  readonly keyColumn: string;
  readonly nodeCount: number;
  readonly maxDepth: number;
  readonly updatedAtMs: number;
}

export interface CreateLtreeIndexOptions {
  readonly name?: string;
  readonly table: string;
  readonly column: string;
  readonly keyColumn?: string;
  readonly autoSync?: boolean;
  readonly persist?: boolean;
  readonly indexTable?: string;
}

export interface LtreeIndexHandle<T extends Row = Row> {
  readonly name: string;
  readonly table: string;
  readonly column: string;
  ancestorsOf(path: string, options?: { includeSelf?: boolean }): Promise<T[]>;
  descendantsOf(path: string, options?: { includeSelf?: boolean; maxRelativeDepth?: number }): Promise<T[]>;
  matchLquery(pattern: string): Promise<T[]>;
  rebuild(): Promise<LtreeIndexInfo>;
  info(): LtreeIndexInfo;
  dispose(): void;
}

function ltCol(row: Record<string, unknown>, col: string): unknown {
  const u = col.toUpperCase();
  if (u in row) return row[u];
  const l = col.toLowerCase();
  if (l in row) return row[l];
  for (const k of Object.keys(row)) {
    if (k.toUpperCase() === u) return row[k];
  }
  return undefined;
}

async function execLtSql(db: LtreeRangeDatabase, sql: string, params: QueryParams = []): Promise<void> {
  if (typeof db.execute === 'function') await db.execute(sql, params);
  else if (typeof db.exec === 'function') await db.exec(sql, params);
  else await db.query(sql, params);
}

/** Read persisted `FB_LTREE_INDEX$` metadata without mutating schema (`M34 Item 5`). */
export async function fetchPersistedLtreeIndexes(
  db: LtreeRangeDatabase,
  indexTable = DEFAULT_LTREE_INDEX_TABLE,
): Promise<LtreeIndexInfo[]> {
  const tblUpper = indexTable.trim().toUpperCase();
  const chk = await db.query<Record<string, unknown>>(
    'SELECT COUNT(*) AS CNT FROM RDB$RELATIONS WHERE TRIM(RDB$RELATION_NAME) = ?',
    [tblUpper],
  );
  if (Number(ltCol(chk.rows[0] ?? {}, 'CNT') ?? 0) === 0) return [];
  const res = await db.query<Record<string, unknown>>(
    `SELECT "INDEX_NAME", "TABLE_NAME", "COLUMN_NAME", "KEY_COLUMN", "NODE_COUNT", "MAX_DEPTH", "UPDATED_AT_MS"
       FROM "${tblUpper}" ORDER BY "INDEX_NAME" ASC`,
  );
  return res.rows.map((r) => ({
    indexName: String(ltCol(r, 'INDEX_NAME') ?? '').trim(),
    tableName: String(ltCol(r, 'TABLE_NAME') ?? '').trim(),
    columnName: String(ltCol(r, 'COLUMN_NAME') ?? '').trim(),
    keyColumn: String(ltCol(r, 'KEY_COLUMN') ?? 'ID').trim(),
    nodeCount: Number(ltCol(r, 'NODE_COUNT') ?? 0),
    maxDepth: Number(ltCol(r, 'MAX_DEPTH') ?? 0),
    updatedAtMs: Number(ltCol(r, 'UPDATED_AT_MS') ?? 0),
  }));
}

/** Create a persistent hierarchical `ltree` prefix/GiST index (`M34 Item 3`). */
export async function createLtreeIndex<T extends Row = Row>(
  db: LtreeRangeDatabase,
  options: CreateLtreeIndexOptions,
): Promise<LtreeIndexHandle<T>> {
  const tableUpper = options.table.trim().toUpperCase();
  const colUpper = options.column.trim().toUpperCase();
  const keyUpper = (options.keyColumn ?? 'ID').trim().toUpperCase();
  const indexName = options.name ?? `ltree_${tableUpper.toLowerCase()}_${colUpper.toLowerCase()}`;
  const persist = options.persist !== false;
  const metaTbl = (options.indexTable ?? DEFAULT_LTREE_INDEX_TABLE).trim().toUpperCase();

  let pathByKey = new Map<string, string>();
  let rowsByKey = new Map<string, T>();
  let prefixPostings = new Map<string, Set<string>>();
  let maxDepth = 0;
  let updatedAtMs = Date.now();
  let dirty = false;
  let unsub: (() => void) | null = null;

  const rebuild = async (): Promise<LtreeIndexInfo> => {
    const nextPath = new Map<string, string>();
    const nextRows = new Map<string, T>();
    const nextPrefix = new Map<string, Set<string>>();
    let nextMaxDepth = 0;

    const res = await db.query<Record<string, unknown>>(`SELECT * FROM "${tableUpper}"`);
    for (const r of res.rows) {
      const k = ltCol(r, keyUpper);
      const rawPath = ltCol(r, colUpper);
      if (k === null || k === undefined || rawPath === null || rawPath === undefined) continue;
      const keyStr = String(k);
      const pathStr = String(rawPath).trim();
      const parts = splitLtree(pathStr);
      if (parts.length > nextMaxDepth) nextMaxDepth = parts.length;

      nextPath.set(keyStr, pathStr);
      nextRows.set(keyStr, r as T);
      for (let len = 1; len <= parts.length; len++) {
        const pref = parts.slice(0, len).join('.');
        let set = nextPrefix.get(pref);
        if (!set) {
          set = new Set();
          nextPrefix.set(pref, set);
        }
        set.add(keyStr);
      }
    }

    pathByKey = nextPath;
    rowsByKey = nextRows;
    prefixPostings = nextPrefix;
    maxDepth = nextMaxDepth;
    updatedAtMs = Date.now();
    dirty = false;

    if (persist) {
      const chk = await db.query<Record<string, unknown>>(
        'SELECT COUNT(*) AS CNT FROM RDB$RELATIONS WHERE TRIM(RDB$RELATION_NAME) = ?',
        [metaTbl],
      );
      if (Number(ltCol(chk.rows[0] ?? {}, 'CNT') ?? 0) === 0) {
        await execLtSql(
          db,
          `CREATE TABLE "${metaTbl}" (
            "INDEX_NAME" VARCHAR(128) NOT NULL PRIMARY KEY,
            "TABLE_NAME" VARCHAR(64) NOT NULL,
            "COLUMN_NAME" VARCHAR(64) NOT NULL,
            "KEY_COLUMN" VARCHAR(64) NOT NULL,
            "NODE_COUNT" INTEGER NOT NULL,
            "MAX_DEPTH" INTEGER NOT NULL,
            "UPDATED_AT_MS" BIGINT NOT NULL
          )`,
        );
      }
      await execLtSql(
        db,
        `UPDATE OR INSERT INTO "${metaTbl}" (
          "INDEX_NAME", "TABLE_NAME", "COLUMN_NAME", "KEY_COLUMN",
          "NODE_COUNT", "MAX_DEPTH", "UPDATED_AT_MS"
        ) VALUES (?, ?, ?, ?, ?, ?, ?) MATCHING ("INDEX_NAME")`,
        [indexName, tableUpper, colUpper, keyUpper, pathByKey.size, maxDepth, updatedAtMs],
      );
    }

    return {
      indexName,
      tableName: tableUpper,
      columnName: colUpper,
      keyColumn: keyUpper,
      nodeCount: pathByKey.size,
      maxDepth,
      updatedAtMs,
    };
  };

  await rebuild();

  if (options.autoSync !== false && typeof db.onQuery === 'function') {
    unsub = db.onQuery(({ sql }) => {
      if (
        /^\s*(INSERT|UPDATE|DELETE|MERGE)\b/i.test(sql) &&
        sql.toUpperCase().includes(tableUpper)
      ) {
        dirty = true;
      }
    });
  }

  const syncIfDirty = async () => {
    if (dirty) await rebuild();
  };

  return {
    name: indexName,
    table: tableUpper,
    column: colUpper,
    async ancestorsOf(path: string, opts?: { includeSelf?: boolean }): Promise<T[]> {
      await syncIfDirty();
      const includeSelf = opts?.includeSelf !== false;
      const parts = splitLtree(path);
      const out: T[] = [];
      const seen = new Set<string>();
      const limit = includeSelf ? parts.length : Math.max(0, parts.length - 1);
      for (let len = 1; len <= limit; len++) {
        const ancPath = parts.slice(0, len).join('.');
        for (const [k, p] of pathByKey.entries()) {
          if (p === ancPath && !seen.has(k)) {
            seen.add(k);
            out.push(rowsByKey.get(k)!);
          }
        }
      }
      return out;
    },

    async descendantsOf(
      path: string,
      opts?: { includeSelf?: boolean; maxRelativeDepth?: number },
    ): Promise<T[]> {
      await syncIfDirty();
      const includeSelf = opts?.includeSelf !== false;
      const baseDepth = ltreeNlevel(path);
      const cleanPath = splitLtree(path).join('.');
      const keys = prefixPostings.get(cleanPath) ?? new Set<string>();
      const out: T[] = [];
      for (const k of keys) {
        const p = pathByKey.get(k)!;
        if (!includeSelf && p === cleanPath) continue;
        if (opts?.maxRelativeDepth !== undefined && ltreeNlevel(p) - baseDepth > opts.maxRelativeDepth) {
          continue;
        }
        out.push(rowsByKey.get(k)!);
      }
      return out;
    },

    async matchLquery(pattern: string): Promise<T[]> {
      await syncIfDirty();
      const out: T[] = [];
      for (const [k, p] of pathByKey.entries()) {
        if (matchesLquery(p, pattern)) out.push(rowsByKey.get(k)!);
      }
      return out;
    },

    rebuild,
    info: () => ({
      indexName,
      tableName: tableUpper,
      columnName: colUpper,
      keyColumn: keyUpper,
      nodeCount: pathByKey.size,
      maxDepth,
      updatedAtMs,
    }),
    dispose() {
      if (unsub) {
        unsub();
        unsub = null;
      }
    },
  };
}

// ---------------------------------------------------------------------------
// 2. Range Algebra (`int8range` / `tsrange`) & Exclusion Constraints (`M34 Item 3`)
// ---------------------------------------------------------------------------

export interface DataRange {
  readonly lower: number;
  readonly upper: number;
  readonly lowerInc: boolean;
  readonly upperInc: boolean;
}

/** Parse PostgreSQL range literal (`'[10, 20)'`, `'["2026-01-01", "2026-01-05")'`) into numeric/epoch bounds. */
export function parseRange(raw: string): DataRange {
  const trimmed = raw.trim();
  const lowerInc = trimmed.startsWith('[');
  const upperInc = trimmed.endsWith(']');
  if ((!lowerInc && !trimmed.startsWith('(')) || (!upperInc && !trimmed.endsWith(')'))) {
    throw new Error(`Invalid range literal: "${raw}"`);
  }
  const inner = trimmed.slice(1, -1);
  const commaIdx = inner.indexOf(',');
  if (commaIdx < 0) throw new Error(`Invalid range literal: "${raw}"`);
  const parseBound = (s: string): number => {
    const clean = s.trim().replace(/^['"]|['"]$/g, '');
    if (/^-?\d+(\.\d+)?$/.test(clean)) return Number(clean);
    const ts = Date.parse(clean);
    if (!Number.isNaN(ts)) return ts;
    throw new Error(`Cannot parse range bound: "${clean}"`);
  };
  return {
    lower: parseBound(inner.slice(0, commaIdx)),
    upper: parseBound(inner.slice(commaIdx + 1)),
    lowerInc,
    upperInc,
  };
}

/** `a && b` — test whether two intervals overlap. */
export function rangesOverlap(a: DataRange, b: DataRange): boolean {
  const aEndsBeforeB = a.upper < b.lower || (a.upper === b.lower && (!a.upperInc || !b.lowerInc));
  const bEndsBeforeA = b.upper < a.lower || (b.upper === a.lower && (!b.upperInc || !a.lowerInc));
  return !aEndsBeforeB && !bEndsBeforeA;
}

/** `a @> pointOrRange` — test whether `a` contains a scalar or sub-range. */
export function rangeContains(a: DataRange, target: number | DataRange): boolean {
  if (typeof target === 'number') {
    const okLo = a.lowerInc ? target >= a.lower : target > a.lower;
    const okHi = a.upperInc ? target <= a.upper : target < a.upper;
    return okLo && okHi;
  }
  const loOk = target.lower > a.lower || (target.lower === a.lower && (a.lowerInc || !target.lowerInc));
  const hiOk = target.upper < a.upper || (target.upper === a.upper && (a.upperInc || !target.upperInc));
  return loOk && hiOk;
}

/** `a -|- b` — test whether two half-open/closed intervals are directly adjacent without overlapping. */
export function rangesAdjacent(a: DataRange, b: DataRange): boolean {
  return (
    (a.upper === b.lower && a.upperInc !== b.lowerInc) ||
    (b.upper === a.lower && b.upperInc !== a.lowerInc)
  );
}

export interface CreateRangeExclusionIndexOptions {
  readonly name?: string;
  readonly table: string;
  readonly keyColumn?: string;
  /** Equality partition columns (`room_id WITH =`). */
  readonly partitionColumns?: readonly string[];
  readonly lowerColumn: string;
  readonly upperColumn: string;
  /** Interval bound inclusivity (`'[)'` half-open default or `'[]'` closed). @default '[)' */
  readonly bounds?: '[)' | '[]';
  readonly exclusionTable?: string;
}

export interface RangeExclusionIndexHandle {
  readonly name: string;
  readonly table: string;
  findOverlapping(
    partitionMatch: Readonly<Record<string, string | number>>,
    lower: number,
    upper: number,
  ): Promise<Row[]>;
}

/**
 * Install a PostgreSQL `EXCLUDE USING gist (partition WITH =, [lower, upper) WITH &&)`
 * non-overlapping range exclusion constraint enforced by a Firebird PSQL `BEFORE` trigger (`M34 Item 3`).
 */
export async function createRangeExclusionIndex(
  db: LtreeRangeDatabase,
  options: CreateRangeExclusionIndexOptions,
): Promise<RangeExclusionIndexHandle> {
  const tableUpper = options.table.trim().toUpperCase();
  const pkUpper = (options.keyColumn ?? 'ID').trim().toUpperCase();
  const partCols = (options.partitionColumns ?? []).map((c) => c.trim().toUpperCase());
  const loCol = options.lowerColumn.trim().toUpperCase();
  const hiCol = options.upperColumn.trim().toUpperCase();
  const bounds = options.bounds ?? '[)';
  const indexName = options.name ?? `excl_${tableUpper.toLowerCase()}_${loCol.toLowerCase()}`;
  const metaTbl = (options.exclusionTable ?? DEFAULT_EXCLUSION_INDEX_TABLE).trim().toUpperCase();

  // Ensure exception + metadata table
  const exChk = await db.query<Record<string, unknown>>(
    'SELECT COUNT(*) AS CNT FROM RDB$EXCEPTIONS WHERE TRIM(RDB$EXCEPTION_NAME) = ?',
    [EXCLUSION_VIOLATION_EXCEPTION],
  );
  if (Number(ltCol(exChk.rows[0] ?? {}, 'CNT') ?? 0) === 0) {
    await execLtSql(
      db,
      `CREATE EXCEPTION "${EXCLUSION_VIOLATION_EXCEPTION}" 'conflicting key value violates exclusion constraint'`,
    );
  }

  const mChk = await db.query<Record<string, unknown>>(
    'SELECT COUNT(*) AS CNT FROM RDB$RELATIONS WHERE TRIM(RDB$RELATION_NAME) = ?',
    [metaTbl],
  );
  if (Number(ltCol(mChk.rows[0] ?? {}, 'CNT') ?? 0) === 0) {
    await execLtSql(
      db,
      `CREATE TABLE "${metaTbl}" (
        "INDEX_NAME" VARCHAR(128) NOT NULL PRIMARY KEY,
        "TABLE_NAME" VARCHAR(64) NOT NULL,
        "PARTITION_COLS" VARCHAR(512) NOT NULL,
        "LOWER_COL" VARCHAR(64) NOT NULL,
        "UPPER_COL" VARCHAR(64) NOT NULL,
        "BOUNDS" VARCHAR(4) NOT NULL,
        "CREATED_AT_MS" BIGINT NOT NULL
      )`,
    );
  }
  await execLtSql(
    db,
    `UPDATE OR INSERT INTO "${metaTbl}" (
      "INDEX_NAME", "TABLE_NAME", "PARTITION_COLS", "LOWER_COL", "UPPER_COL", "BOUNDS", "CREATED_AT_MS"
    ) VALUES (?, ?, ?, ?, ?, ?, ?) MATCHING ("INDEX_NAME")`,
    [indexName, tableUpper, JSON.stringify(partCols), loCol, hiCol, bounds, Date.now()],
  );

  let h = 0x811c9dc5;
  for (let i = 0; i < indexName.length; i++) {
    h ^= indexName.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  const trigName = `FB_EXCL_TRG$${h.toString(16).padStart(8, '0').toUpperCase()}`;

  const eqPreds = partCols.map((c) => `t."${c}" = NEW."${c}"`);
  const overlapExpr =
    bounds === '[]'
      ? `t."${loCol}" <= NEW."${hiCol}" AND NEW."${loCol}" <= t."${hiCol}"`
      : `t."${loCol}" < NEW."${hiCol}" AND NEW."${loCol}" < t."${hiCol}"`;
  const selfExclude = `IIF(UPDATING, CASE WHEN t."${pkUpper}" = OLD."${pkUpper}" THEN 0 ELSE 1 END, 1) = 1`;
  const whereAll = [...eqPreds, overlapExpr, selfExclude].join(' AND ');

  const ddl = [
    `CREATE OR ALTER TRIGGER "${trigName}" FOR "${tableUpper}"`,
    `ACTIVE BEFORE INSERT OR UPDATE POSITION 2`,
    `AS`,
    `  DECLARE VARIABLE CONFLICT_CNT INTEGER;`,
    `BEGIN`,
    `  SELECT COUNT(*) FROM "${tableUpper}" t WHERE ${whereAll} INTO :CONFLICT_CNT;`,
    `  IF (CONFLICT_CNT > 0) THEN`,
    `    EXCEPTION "${EXCLUSION_VIOLATION_EXCEPTION}" 'conflicting key value violates exclusion constraint "${indexName}"';`,
    `END`,
  ].join('\n');

  if (typeof db.exec === 'function') {
    await db.exec(`SET TERM ^ ;\n${ddl}^\nSET TERM ; ^`);
  } else if (typeof db.execute === 'function') {
    await db.execute(ddl);
  } else {
    await db.query(ddl);
  }

  return {
    name: indexName,
    table: tableUpper,
    async findOverlapping(partMatch, lower, upper): Promise<Row[]> {
      const clauses: string[] = [];
      const params: unknown[] = [];
      for (const [k, v] of Object.entries(partMatch)) {
        clauses.push(`"${k.toUpperCase()}" = ?`);
        params.push(v);
      }
      if (bounds === '[]') {
        clauses.push(`"${loCol}" <= ? AND ? <= "${hiCol}"`);
      } else {
        clauses.push(`"${loCol}" < ? AND ? < "${hiCol}"`);
      }
      params.push(upper, lower);
      const res = await db.query<Row>(
        `SELECT * FROM "${tableUpper}" WHERE ${clauses.join(' AND ')} ORDER BY "${loCol}" ASC`,
        params,
      );
      return res.rows;
    },
  };
}
