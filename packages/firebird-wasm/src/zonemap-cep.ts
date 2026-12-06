/**
 * zonemap-cep.ts – Columnar Min/Max Zone Maps, Parquet Split-Block Bloom
 * Filters (`SBBF`), SQL:2016 `MATCH_RECOGNIZE` Complex Event Processing (`CEP`),
 * & `GROUPING SETS` / `CUBE` / `ROLLUP` SQL Rewriter (`M38 Item 2`).
 */

import type { QueryParams, QueryResult, Row } from './types';

export const DEFAULT_ZONEMAP_INDEX_TABLE = 'FB_ZONEMAP_INDEX$';

export interface ZoneMapDatabaseExecutor {
  query<T extends Row = Row>(sql: string, params?: QueryParams): Promise<QueryResult<T>>;
  execute?(sql: string, params?: QueryParams): Promise<{ affectedRows: number }>;
  exec?(sql: string, params?: QueryParams): Promise<unknown>;
}

async function runExec(
  db: ZoneMapDatabaseExecutor,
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

// ============================================================================
// 1. Apache Parquet-Compatible 8-Word Split-Block Bloom Filter (SBBF)
// ============================================================================

/** Official Apache Parquet Split-Block Bloom Filter 8 odd salt constants. */
const PARQUET_SBBF_SALT = new Uint32Array([
  0x47b6137b,
  0x44974d91,
  0x8824ad5b,
  0xa2b7289d,
  0x705495c7,
  0x2df1424b,
  0x9efc4947,
  0x5c6bfb31,
]);

function hash64Parts(value: string | number | boolean): [number, number] {
  const str = typeof value === 'string' ? `s:${value}` : `v:${String(value)}`;
  let h1 = 0x9e3779b1;
  let h2 = 0x85ebca77;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x85ebca6b) >>> 0;
    h1 = ((h1 << 13) | (h1 >>> 19)) >>> 0;
    h2 = Math.imul(h2 ^ (c + i), 0xc2b2ae3d) >>> 0;
    h2 = ((h2 << 17) | (h2 >>> 15)) >>> 0;
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 0x85ebca6b) >>> 0;
  h2 = Math.imul(h2 ^ (h2 >>> 13), 0xc2b2ae35) >>> 0;
  return [h1 >>> 0, h2 >>> 0];
}

export class SplitBlockBloomFilter {
  /** Each block is 8 x uint32 (32 bytes = 256 bits). */
  private readonly words: Uint32Array;
  readonly blockCount: number;

  constructor(expectedItems = 256, bitsPerItem = 10, existingWords?: Uint32Array) {
    if (existingWords) {
      if (existingWords.length === 0 || existingWords.length % 8 !== 0) {
        throw new Error('SplitBlockBloomFilter words length must be a positive multiple of 8');
      }
      this.words = existingWords;
      this.blockCount = existingWords.length / 8;
      return;
    }
    const rawBlocks = Math.max(1, Math.ceil((Math.max(1, expectedItems) * bitsPerItem) / 256));
    // Next power of 2 for fast block selection
    let pow2 = 1;
    while (pow2 < rawBlocks) pow2 <<= 1;
    this.blockCount = pow2;
    this.words = new Uint32Array(this.blockCount * 8);
  }

  add(value: string | number | boolean): void {
    const [low, high] = hash64Parts(value);
    const blockIdx = high & (this.blockCount - 1);
    const base = blockIdx * 8;
    for (let i = 0; i < 8; i++) {
      const bitPos = (Math.imul(low, PARQUET_SBBF_SALT[i]!) >>> 27) & 31;
      this.words[base + i]! |= 1 << bitPos;
    }
  }

  mightContain(value: string | number | boolean): boolean {
    const [low, high] = hash64Parts(value);
    const blockIdx = high & (this.blockCount - 1);
    const base = blockIdx * 8;
    for (let i = 0; i < 8; i++) {
      const bitPos = (Math.imul(low, PARQUET_SBBF_SALT[i]!) >>> 27) & 31;
      if ((this.words[base + i]! & (1 << bitPos)) === 0) {
        return false;
      }
    }
    return true;
  }

  toBytes(): Uint8Array {
    const out = new Uint8Array(4 + this.words.byteLength);
    const view = new DataView(out.buffer);
    view.setUint32(0, 0x53424246, false); // 'SBBF'
    for (let i = 0; i < this.words.length; i++) {
      view.setUint32(4 + i * 4, this.words[i]!, true);
    }
    return out;
  }

  toBase64(): string {
    const bytes = this.toBytes();
    if (typeof Buffer !== 'undefined') {
      return Buffer.from(bytes).toString('base64');
    }
    let bin = '';
    for (const b of bytes) bin += String.fromCharCode(b);
    return btoa(bin);
  }

  static fromBytes(bytes: Uint8Array): SplitBlockBloomFilter {
    if (bytes.byteLength < 36 || (bytes.byteLength - 4) % 32 !== 0) {
      throw new Error(`Invalid SBBF byte length: ${bytes.byteLength}`);
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (view.getUint32(0, false) !== 0x53424246) {
      throw new Error('Missing SBBF magic header');
    }
    const wordLen = (bytes.byteLength - 4) / 4;
    const words = new Uint32Array(wordLen);
    for (let i = 0; i < wordLen; i++) {
      words[i] = view.getUint32(4 + i * 4, true);
    }
    return new SplitBlockBloomFilter(1, 10, words);
  }

  static fromBase64(b64: string): SplitBlockBloomFilter {
    if (typeof Buffer !== 'undefined') {
      return SplitBlockBloomFilter.fromBytes(new Uint8Array(Buffer.from(b64, 'base64')));
    }
    const raw = atob(b64);
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    return SplitBlockBloomFilter.fromBytes(bytes);
  }
}

// ============================================================================
// 2. Columnar Min/Max/Null Zone Maps & Bloom Data-Skipping Index
// ============================================================================

export interface ZoneMapColumnStats {
  readonly min: number | string | null;
  readonly max: number | string | null;
  readonly nullCount: number;
  readonly bloomBase64?: string;
}

export interface ZoneMapChunkMeta {
  readonly chunkId: number;
  readonly pkMin: number | string;
  readonly pkMax: number | string;
  readonly rowCount: number;
  readonly columns: Readonly<Record<string, ZoneMapColumnStats>>;
}

export interface ZoneMapPredicate {
  readonly column: string;
  readonly op: '=' | '<' | '<=' | '>' | '>=' | 'BETWEEN' | 'IS NULL' | 'IS NOT NULL';
  readonly value?: number | string;
  readonly highValue?: number | string;
}

export interface ZoneMapQueryResult<T extends Row = Row> {
  readonly rows: T[];
  readonly totalChunks: number;
  readonly scannedChunks: number;
  readonly skippedChunks: number;
  readonly prunedRatio: number;
}

export interface ZoneMapIndexHandle {
  readonly indexName: string;
  readonly tableName: string;
  readonly pkColumn: string;
  rebuild(): Promise<ZoneMapChunkMeta[]>;
  pruneChunks(predicates: readonly ZoneMapPredicate[]): Promise<{
    matchingChunks: ZoneMapChunkMeta[];
    totalChunks: number;
    skippedChunks: number;
  }>;
  queryPruned<T extends Row = Row>(
    predicates: readonly ZoneMapPredicate[],
  ): Promise<ZoneMapQueryResult<T>>;
}

function compareScalar(a: number | string, b: number | string): number {
  if (typeof a === 'number' && typeof b === 'number') {
    return a === b ? 0 : a < b ? -1 : 1;
  }
  const na = Number(a);
  const nb = Number(b);
  if (!Number.isNaN(na) && !Number.isNaN(nb) && typeof a !== 'string') {
    return na === nb ? 0 : na < nb ? -1 : 1;
  }
  const sa = String(a);
  const sb = String(b);
  return sa === sb ? 0 : sa < sb ? -1 : 1;
}

function chunkCanMatch(chunk: ZoneMapChunkMeta, pred: ZoneMapPredicate): boolean {
  const col = pred.column.toUpperCase();
  const stats = chunk.columns[col];
  if (!stats) return true; // Unindexed column cannot be pruned safely

  if (pred.op === 'IS NULL') {
    return stats.nullCount > 0;
  }
  if (pred.op === 'IS NOT NULL') {
    return stats.nullCount < chunk.rowCount;
  }
  if (stats.min === null || stats.max === null) {
    return false; // Chunk is 100% NULLs
  }
  const v = pred.value!;
  if (pred.op === '=') {
    if (compareScalar(v, stats.min) < 0 || compareScalar(v, stats.max) > 0) {
      return false;
    }
    if (stats.bloomBase64) {
      const bf = SplitBlockBloomFilter.fromBase64(stats.bloomBase64);
      if (!bf.mightContain(v)) return false;
    }
    return true;
  }
  if (pred.op === '<') return compareScalar(stats.min, v) < 0;
  if (pred.op === '<=') return compareScalar(stats.min, v) <= 0;
  if (pred.op === '>') return compareScalar(stats.max, v) > 0;
  if (pred.op === '>=') return compareScalar(stats.max, v) >= 0;
  if (pred.op === 'BETWEEN') {
    const hi = pred.highValue!;
    return compareScalar(stats.max, v) >= 0 && compareScalar(stats.min, hi) <= 0;
  }
  return true;
}

export async function createZoneMapIndex(
  db: ZoneMapDatabaseExecutor,
  options: {
    readonly name: string;
    readonly tableName: string;
    readonly pkColumn?: string;
    readonly columns: readonly string[];
    readonly bloomColumns?: readonly string[];
    readonly chunkSize?: number;
    readonly catalogTable?: string;
  },
): Promise<ZoneMapIndexHandle> {
  const indexName = assertIdent(options.name, 'zone map index');
  const tableName = assertIdent(options.tableName, 'table');
  const pkColumn = assertIdent(options.pkColumn ?? 'ID', 'pkColumn');
  const trackedCols = options.columns.map((c) => assertIdent(c, 'column'));
  const bloomSet = new Set((options.bloomColumns ?? []).map((c) => assertIdent(c, 'bloomColumn')));
  const chunkSize = Math.max(1, Math.floor(options.chunkSize ?? 64));
  const catalogTable = assertIdent(options.catalogTable ?? DEFAULT_ZONEMAP_INDEX_TABLE, 'catalog');

  const check = await db.query<{ CNT: number }>(
    `SELECT COUNT(*) AS CNT FROM RDB$RELATIONS WHERE TRIM(RDB$RELATION_NAME) = ?`,
    [catalogTable],
  );
  if (Number(check.rows[0]?.CNT ?? 0) === 0) {
    await runExec(
      db,
      `CREATE TABLE ${catalogTable} (
        INDEX_NAME VARCHAR(64) NOT NULL,
        CHUNK_ID INTEGER NOT NULL,
        TABLE_NAME VARCHAR(64) NOT NULL,
        PK_COLUMN VARCHAR(64) NOT NULL,
        PK_MIN VARCHAR(128) NOT NULL,
        PK_MAX VARCHAR(128) NOT NULL,
        CHUNK_ROWS INTEGER NOT NULL,
        STATS_JSON BLOB SUB_TYPE TEXT NOT NULL,
        PRIMARY KEY (INDEX_NAME, CHUNK_ID)
      )`,
    );
  }

  async function loadChunks(): Promise<ZoneMapChunkMeta[]> {
    const res = await db.query<{
      CHUNK_ID: number;
      PK_MIN: string;
      PK_MAX: string;
      CHUNK_ROWS: number;
      STATS_JSON: string;
    }>(
      `SELECT CHUNK_ID, PK_MIN, PK_MAX, CHUNK_ROWS, STATS_JSON FROM ${catalogTable} WHERE INDEX_NAME = ? ORDER BY CHUNK_ID ASC`,
      [indexName],
    );
    return res.rows.map((r) => {
      const pkMinRaw = String(r.PK_MIN);
      const pkMaxRaw = String(r.PK_MAX);
      const pkMin = /^-?\d+(\.\d+)?$/.test(pkMinRaw) ? Number(pkMinRaw) : pkMinRaw;
      const pkMax = /^-?\d+(\.\d+)?$/.test(pkMaxRaw) ? Number(pkMaxRaw) : pkMaxRaw;
      return {
        chunkId: Number(r.CHUNK_ID),
        pkMin,
        pkMax,
        rowCount: Number(r.CHUNK_ROWS),
        columns: JSON.parse(String(r.STATS_JSON)) as Record<string, ZoneMapColumnStats>,
      };
    });
  }

  const handle: ZoneMapIndexHandle = {
    indexName,
    tableName,
    pkColumn,

    async rebuild() {
      await runExec(db, `DELETE FROM ${catalogTable} WHERE INDEX_NAME = ?`, [indexName]);
      const selectCols = Array.from(new Set([pkColumn, ...trackedCols])).join(', ');
      const allRes = await db.query<Row>(
        `SELECT ${selectCols} FROM ${tableName} ORDER BY ${pkColumn} ASC`,
      );
      const chunks: ZoneMapChunkMeta[] = [];

      for (let offset = 0, chunkId = 0; offset < allRes.rows.length; offset += chunkSize, chunkId++) {
        const slice = allRes.rows.slice(offset, offset + chunkSize);
        const firstPk = slice[0]![pkColumn] as number | string;
        const lastPk = slice[slice.length - 1]![pkColumn] as number | string;
        const colStats: Record<string, ZoneMapColumnStats> = {};

        for (const col of trackedCols) {
          let minVal: number | string | null = null;
          let maxVal: number | string | null = null;
          let nullCount = 0;
          const bf = bloomSet.has(col) ? new SplitBlockBloomFilter(slice.length, 10) : null;

          for (const r of slice) {
            const raw = r[col];
            if (raw === null || raw === undefined) {
              nullCount += 1;
              continue;
            }
            const scalar = typeof raw === 'number' ? raw : String(raw);
            if (minVal === null || compareScalar(scalar, minVal) < 0) minVal = scalar;
            if (maxVal === null || compareScalar(scalar, maxVal) > 0) maxVal = scalar;
            bf?.add(scalar);
          }

          colStats[col] = {
            min: minVal,
            max: maxVal,
            nullCount,
            ...(bf ? { bloomBase64: bf.toBase64() } : {}),
          };
        }

        const meta: ZoneMapChunkMeta = {
          chunkId,
          pkMin: firstPk,
          pkMax: lastPk,
          rowCount: slice.length,
          columns: colStats,
        };
        chunks.push(meta);

        await runExec(
          db,
          `INSERT INTO ${catalogTable}
            (INDEX_NAME, CHUNK_ID, TABLE_NAME, PK_COLUMN, PK_MIN, PK_MAX, CHUNK_ROWS, STATS_JSON)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            indexName,
            chunkId,
            tableName,
            pkColumn,
            String(firstPk),
            String(lastPk),
            slice.length,
            JSON.stringify(colStats),
          ],
        );
      }

      return chunks;
    },

    async pruneChunks(predicates) {
      const allChunks = await loadChunks();
      const matchingChunks = allChunks.filter((ch) =>
        predicates.every((p) => chunkCanMatch(ch, p)),
      );
      return {
        matchingChunks,
        totalChunks: allChunks.length,
        skippedChunks: allChunks.length - matchingChunks.length,
      };
    },

    async queryPruned<T extends Row = Row>(
      predicates: readonly ZoneMapPredicate[],
    ): Promise<ZoneMapQueryResult<T>> {
      const { matchingChunks, totalChunks, skippedChunks } = await handle.pruneChunks(predicates);
      if (matchingChunks.length === 0) {
        return {
          rows: [],
          totalChunks,
          scannedChunks: 0,
          skippedChunks,
          prunedRatio: totalChunks > 0 ? 1 : 0,
        };
      }

      const rangeDisjuncts: string[] = [];
      const params: unknown[] = [];
      for (const ch of matchingChunks) {
        rangeDisjuncts.push(`(${pkColumn} >= ? AND ${pkColumn} <= ?)`);
        params.push(ch.pkMin, ch.pkMax);
      }

      const predClauses: string[] = [];
      for (const p of predicates) {
        const col = assertIdent(p.column, 'predicate column');
        if (p.op === 'IS NULL' || p.op === 'IS NOT NULL') {
          predClauses.push(`${col} ${p.op}`);
        } else if (p.op === 'BETWEEN') {
          predClauses.push(`${col} BETWEEN ? AND ?`);
          params.push(p.value, p.highValue);
        } else {
          predClauses.push(`${col} ${p.op} ?`);
          params.push(p.value);
        }
      }

      const whereSql = [
        `(${rangeDisjuncts.join(' OR ')})`,
        ...predClauses,
      ].join(' AND ');

      const res = await db.query<T>(
        `SELECT * FROM ${tableName} WHERE ${whereSql} ORDER BY ${pkColumn} ASC`,
        params,
      );

      return {
        rows: res.rows,
        totalChunks,
        scannedChunks: matchingChunks.length,
        skippedChunks,
        prunedRatio: totalChunks > 0 ? skippedChunks / totalChunks : 0,
      };
    },
  };

  await handle.rebuild();
  return handle;
}

// ============================================================================
// 3. SQL:2016 MATCH_RECOGNIZE Complex Event Processing (CEP) & GROUPING SETS
// ============================================================================

export interface PatternAtom {
  readonly symbol: string;
  readonly quantifier: '1' | '+' | '*' | '?';
}

export interface MatchRecognizeContext<T extends Row = Row> {
  readonly matchedByVar: Readonly<Record<string, readonly T[]>>;
  readonly allMatched: readonly T[];
  readonly matchNumber: number;
}

export interface MatchRecognizeOptions<T extends Row = Row, M extends Row = Row> {
  readonly sourceSql: string;
  readonly params?: QueryParams;
  readonly partitionBy?: readonly string[];
  readonly orderBy?: ReadonlyArray<{ column: string; direction?: 'ASC' | 'DESC' }>;
  /** Pattern string such as `'A B+ C'` or `'START DOWN+ UP+'`. */
  readonly pattern: string;
  readonly afterMatchSkip?: 'PAST LAST ROW' | 'TO NEXT ROW';
  readonly define: Readonly<
    Record<
      string,
      (
        row: T,
        state: {
          readonly prev: T | undefined;
          readonly matchedByVar: Readonly<Record<string, readonly T[]>>;
          readonly allMatched: readonly T[];
        },
      ) => boolean
    >
  >;
  readonly measures: (ctx: MatchRecognizeContext<T>) => M;
}

export function parsePatternAtoms(pattern: string): PatternAtom[] {
  const tokens = pattern
    .trim()
    .replace(/^\(|\)$/g, '')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (tokens.length === 0) {
    throw new Error('MATCH_RECOGNIZE pattern cannot be empty');
  }
  return tokens.map((tok) => {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)([+*?])?$/.exec(tok);
    if (!m) {
      throw new Error(`Unsupported MATCH_RECOGNIZE pattern token: "${tok}"`);
    }
    return {
      symbol: m[1]!.toUpperCase(),
      quantifier: (m[2] as '+' | '*' | '?' | undefined) ?? '1',
    };
  });
}

function matchAtomsAt<T extends Row>(
  rows: readonly T[],
  rowIdx: number,
  atoms: readonly PatternAtom[],
  atomIdx: number,
  defineMap: Readonly<
    Record<
      string,
      (
        row: T,
        state: {
          readonly prev: T | undefined;
          readonly matchedByVar: Readonly<Record<string, readonly T[]>>;
          readonly allMatched: readonly T[];
        },
      ) => boolean
    >
  >,
  matchedByVar: Record<string, T[]>,
  allMatched: T[],
): { endIdx: number; matchedByVar: Record<string, T[]>; allMatched: T[] } | null {
  if (atomIdx >= atoms.length) {
    return { endIdx: rowIdx, matchedByVar, allMatched };
  }

  const atom = atoms[atomIdx]!;
  const pred = defineMap[atom.symbol] ?? (() => true);

  const cloneVars = (src: Record<string, T[]>): Record<string, T[]> => {
    const out: Record<string, T[]> = {};
    for (const [k, v] of Object.entries(src)) out[k] = [...v];
    return out;
  };

  if (atom.quantifier === '1') {
    if (rowIdx >= rows.length) return null;
    const r = rows[rowIdx]!;
    const prev = rowIdx > 0 ? rows[rowIdx - 1] : undefined;
    if (!pred(r, { prev, matchedByVar, allMatched })) return null;
    const nextVars = cloneVars(matchedByVar);
    (nextVars[atom.symbol] ??= []).push(r);
    return matchAtomsAt(
      rows,
      rowIdx + 1,
      atoms,
      atomIdx + 1,
      defineMap,
      nextVars,
      [...allMatched, r],
    );
  }

  const minCount = atom.quantifier === '+' ? 1 : 0;
  const maxAllowed = atom.quantifier === '?' ? 1 : rows.length - rowIdx;

  // Collect greedy matching prefix up to maxAllowed, then backtrack if needed so following atoms match
  const stepStates: Array<{
    count: number;
    vars: Record<string, T[]>;
    all: T[];
  }> = [];

  if (minCount === 0) {
    stepStates.push({ count: 0, vars: cloneVars(matchedByVar), all: [...allMatched] });
  }

  let curVars = cloneVars(matchedByVar);
  let curAll = [...allMatched];

  for (let c = 1; c <= maxAllowed && rowIdx + c - 1 < rows.length; c++) {
    const idx = rowIdx + c - 1;
    const r = rows[idx]!;
    const prev = idx > 0 ? rows[idx - 1] : undefined;
    if (!pred(r, { prev, matchedByVar: curVars, allMatched: curAll })) {
      break;
    }
    curVars = cloneVars(curVars);
    (curVars[atom.symbol] ??= []).push(r);
    curAll = [...curAll, r];
    if (c >= minCount) {
      stepStates.push({ count: c, vars: curVars, all: curAll });
    }
  }

  // Greedy preference (SQL:2016 default): try longest quantifier consumption first
  for (let s = stepStates.length - 1; s >= 0; s--) {
    const st = stepStates[s]!;
    const tail = matchAtomsAt(
      rows,
      rowIdx + st.count,
      atoms,
      atomIdx + 1,
      defineMap,
      st.vars,
      st.all,
    );
    if (tail) return tail;
  }

  return null;
}

export async function executeMatchRecognize<T extends Row = Row, M extends Row = Row>(
  db: ZoneMapDatabaseExecutor,
  options: MatchRecognizeOptions<T, M>,
): Promise<Array<M & Record<string, unknown>>> {
  const atoms = parsePatternAtoms(options.pattern);
  const normDefine: Record<
    string,
    (
      row: T,
      state: {
        readonly prev: T | undefined;
        readonly matchedByVar: Readonly<Record<string, readonly T[]>>;
        readonly allMatched: readonly T[];
      },
    ) => boolean
  > = {};
  for (const [k, fn] of Object.entries(options.define)) {
    normDefine[k.toUpperCase()] = fn;
  }

  const res = await db.query<T>(options.sourceSql, options.params);
  const partCols = (options.partitionBy ?? []).map((c) => c.toUpperCase());
  const orderCols = (options.orderBy ?? []).map((o) => ({
    col: o.column.toUpperCase(),
    desc: o.direction === 'DESC',
  }));

  const partitions = new Map<string, T[]>();
  for (const row of res.rows) {
    const key = partCols.map((c) => JSON.stringify(row[c] ?? null)).join('|');
    let list = partitions.get(key);
    if (!list) {
      list = [];
      partitions.set(key, list);
    }
    list.push(row);
  }

  const skipMode = options.afterMatchSkip ?? 'PAST LAST ROW';
  const results: Array<M & Record<string, unknown>> = [];

  for (const partRows of partitions.values()) {
    if (orderCols.length > 0) {
      partRows.sort((a, b) => {
        for (const o of orderCols) {
          const va = a[o.col] as number | string;
          const vb = b[o.col] as number | string;
          const cmp = compareScalar(va, vb);
          if (cmp !== 0) return o.desc ? -cmp : cmp;
        }
        return 0;
      });
    }

    let i = 0;
    let matchNumber = 0;
    while (i < partRows.length) {
      const m = matchAtomsAt(partRows, i, atoms, 0, normDefine, {}, []);
      if (!m || m.allMatched.length === 0) {
        i += 1;
        continue;
      }
      matchNumber += 1;
      const partValues: Record<string, unknown> = {};
      for (const pc of partCols) {
        partValues[pc] = m.allMatched[0]![pc];
      }
      const measured = options.measures({
        matchedByVar: m.matchedByVar,
        allMatched: m.allMatched,
        matchNumber,
      });
      results.push({ ...partValues, ...measured });
      i = skipMode === 'TO NEXT ROW' ? i + 1 : Math.max(i + 1, m.endIdx);
    }
  }

  return results;
}

/**
 * Compile `GROUP BY GROUPING SETS (...)`, `GROUP BY ROLLUP (...)`, and
 * `GROUP BY CUBE (...)` into Firebird 5.0 `UNION ALL` queries (`M38 Item 2`).
 */
export function rewriteGroupingSetsSql(sql: string): string {
  const trimmed = sql.trim().replace(/;+\s*$/, '');
  const m =
    /^SELECT\s+([\s\S]+?)\s+FROM\s+([\s\S]+?)\s+GROUP\s+BY\s+(GROUPING\s+SETS|ROLLUP|CUBE)\s*\(([\s\S]+?)\)(?:\s+ORDER\s+BY\s+([\s\S]+))?$/i.exec(
      trimmed,
    );
  if (!m) return sql;

  const selectListRaw = m[1]!.trim();
  const fromAndWhere = m[2]!.trim();
  const mode = m[3]!.replace(/\s+/g, ' ').toUpperCase();
  const groupSpec = m[4]!.trim();
  const orderByTail = m[5]?.trim();

  // Split top-level SELECT expressions
  const selectParts: string[] = [];
  let cur = '';
  let depth = 0;
  for (const ch of selectListRaw) {
    if (ch === '(') depth += 1;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    if (ch === ',' && depth === 0) {
      if (cur.trim()) selectParts.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) selectParts.push(cur.trim());

  const sets: string[][] = [];
  if (mode === 'GROUPING SETS') {
    // Parse e.g. `(REGION, TIER), (REGION), ()`
    const tupleRegex = /\(([^)]*)\)/g;
    let tm: RegExpExecArray | null;
    while ((tm = tupleRegex.exec(groupSpec)) !== null) {
      const cols = tm[1]!
        .split(',')
        .map((c) => c.trim().toUpperCase())
        .filter(Boolean);
      sets.push(cols);
    }
  } else {
    const cols = groupSpec
      .split(',')
      .map((c) => c.trim().toUpperCase())
      .filter(Boolean);
    if (mode === 'ROLLUP') {
      for (let len = cols.length; len >= 0; len--) {
        sets.push(cols.slice(0, len));
      }
    } else {
      // CUBE: all 2^N subsets
      const total = 1 << cols.length;
      for (let mask = total - 1; mask >= 0; mask--) {
        const sub: string[] = [];
        for (let b = 0; b < cols.length; b++) {
          if ((mask & (1 << (cols.length - 1 - b))) !== 0) {
            sub.push(cols[b]!);
          }
        }
        sets.push(sub);
      }
    }
  }

  if (sets.length === 0) return sql;

  const allDimCols = new Set<string>();
  for (const s of sets) for (const c of s) allDimCols.add(c);

  const branches = sets.map((activeSet) => {
    const active = new Set(activeSet);
    const proj = selectParts.map((expr) => {
      const bareCol = /^([A-Za-z_][A-Za-z0-9_$]*)(?:\s+AS\s+([A-Za-z_][A-Za-z0-9_$]*))?$/i.exec(
        expr,
      );
      if (bareCol) {
        const colName = bareCol[1]!.toUpperCase();
        const alias = (bareCol[2] ?? bareCol[1]!).toUpperCase();
        if (allDimCols.has(colName) && !active.has(colName)) {
          return `CAST(NULL AS VARCHAR(128)) AS ${alias}`;
        }
        if (allDimCols.has(colName)) {
          return `CAST(${colName} AS VARCHAR(128)) AS ${alias}`;
        }
      }
      return expr;
    });
    const groupClause = activeSet.length > 0 ? ` GROUP BY ${activeSet.join(', ')}` : '';
    return `SELECT ${proj.join(', ')} FROM ${fromAndWhere}${groupClause}`;
  });

  const unionSql = branches.join(' UNION ALL ');
  if (orderByTail) {
    return `SELECT * FROM (${unionSql}) "_GS" ORDER BY ${orderByTail}`;
  }
  return unionSql;
}
