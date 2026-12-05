/**
 * olap-sketches.ts – Mergeable Probabilistic OLAP Data Sketches:
 * `HyperLogLog` (`postgresql-hll`), `Count-Min Sketch` & `T-Digest` Streaming Quantiles
 * (`createSketchStore`, `FB_SKETCHES$`, `registerSketchFunctions`) (`M35 Item 5`).
 */

import type {
  JsFunctionHandler,
  QueryParams,
  QueryResult,
  RegisterFunctionOptions,
  RegisteredRoutine,
  Row,
} from './types';

function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  }
  let s = '';
  for (let i = 0; i < bytes.byteLength; i++) s += String.fromCharCode(bytes[i]!);
  return btoa(s);
}

function base64ToBytes(b64: string): Uint8Array {
  if (typeof Buffer !== 'undefined') {
    const buf = Buffer.from(b64, 'base64');
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export const DEFAULT_SKETCHES_TABLE = 'FB_SKETCHES$';

const textEnc = new TextEncoder();

/** Fast 64-bit FNV-1a + SplitMix64 finalizer producing two well-distributed 32-bit words. */
function hash64Parts(value: string | number | bigint | Uint8Array): [number, number] {
  const bytes =
    value instanceof Uint8Array ? value : textEnc.encode(String(value));
  let h = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask64 = 0xffffffffffffffffn;
  for (let i = 0; i < bytes.byteLength; i++) {
    h = ((h ^ BigInt(bytes[i]!)) * prime) & mask64;
  }
  // SplitMix64 avalanche
  h = ((h ^ (h >> 30n)) * 0xbf58476d1ce4e5b9n) & mask64;
  h = ((h ^ (h >> 27n)) * 0x94d049bb133111ebn) & mask64;
  h = (h ^ (h >> 31n)) & mask64;
  const hi = Number((h >> 32n) & 0xffffffffn) >>> 0;
  const lo = Number(h & 0xffffffffn) >>> 0;
  return [hi, lo];
}

function clz64(hi: number, lo: number, maxBits: number): number {
  let zeros = 0;
  for (let bit = maxBits - 1; bit >= 0; bit--) {
    const word = bit >= 32 ? hi : lo;
    const shift = bit >= 32 ? bit - 32 : bit;
    if (((word >>> shift) & 1) !== 0) break;
    zeros++;
  }
  return zeros;
}

export interface HyperLogLog {
  readonly precision: number;
  readonly registerCount: number;
  readonly registers: Uint8Array;
  add(value: string | number | bigint | Uint8Array): void;
  cardinality(): number;
  merge(other: HyperLogLog): void;
  toJSON(): string;
}

function hllAlpha(m: number): number {
  if (m === 16) return 0.673;
  if (m === 32) return 0.697;
  if (m === 64) return 0.709;
  return 0.7213 / (1 + 1.079 / m);
}

/**
 * Create a mergeable `HyperLogLog` distinct-cardinality estimator (`M35 Item 5`).
 */
export function createHyperLogLog(options?: {
  precision?: number;
  registers?: Uint8Array;
}): HyperLogLog {
  const p = Math.min(16, Math.max(4, options?.precision ?? 12));
  const m = 1 << p;
  const registers =
    options?.registers && options.registers.length === m
      ? new Uint8Array(options.registers)
      : new Uint8Array(m);
  const remBits = 64 - p;

  return {
    precision: p,
    registerCount: m,
    registers,

    add(value) {
      const [hi, lo] = hash64Parts(value);
      const bucket = hi >>> (32 - p);
      // Clear top `p` bits in `hi` when counting remaining leading zeros
      const maskedHi = p === 32 ? 0 : hi & ((1 << (32 - p)) - 1);
      const rho = clz64(maskedHi, lo, remBits) + 1;
      if (rho > registers[bucket]!) {
        registers[bucket] = rho;
      }
    },

    cardinality() {
      let harmonicSum = 0;
      let zeroRegs = 0;
      for (let i = 0; i < m; i++) {
        const v = registers[i]!;
        if (v === 0) zeroRegs++;
        harmonicSum += Math.pow(2, -v);
      }
      let est = hllAlpha(m) * m * m * (1 / harmonicSum);
      if (est <= 2.5 * m && zeroRegs > 0) {
        // Small-range LinearCounting correction
        est = m * Math.log(m / zeroRegs);
      }
      return Math.round(est);
    },

    merge(other) {
      if (other.precision !== p) {
        throw new Error(`Cannot merge HLL precision ${other.precision} into ${p}`);
      }
      for (let i = 0; i < m; i++) {
        if (other.registers[i]! > registers[i]!) {
          registers[i] = other.registers[i]!;
        }
      }
    },

    toJSON() {
      return JSON.stringify({
        kind: 'hll',
        p,
        b64: bytesToBase64(registers),
      });
    },
  };
}

export function deserializeHyperLogLog(json: string): HyperLogLog {
  const parsed = JSON.parse(json) as { p: number; b64?: string; r?: number[] };
  return createHyperLogLog({
    precision: parsed.p,
    registers: parsed.b64 ? base64ToBytes(parsed.b64) : new Uint8Array(parsed.r ?? []),
  });
}

export interface CountMinSketch {
  readonly depth: number;
  readonly width: number;
  readonly totalCount: number;
  add(item: string | number, count?: number): void;
  estimate(item: string | number): number;
  merge(other: CountMinSketch): void;
  toJSON(): string;
}

/**
 * Create a mergeable `Count-Min Sketch` heavy-hitter frequency estimator (`M35 Item 5`).
 */
export function createCountMinSketch(options?: {
  depth?: number;
  width?: number;
  table?: Uint32Array;
  totalCount?: number;
}): CountMinSketch {
  const depth = Math.max(1, options?.depth ?? 4);
  const width = Math.max(8, options?.width ?? 512);
  const table =
    options?.table && options.table.length === depth * width
      ? new Uint32Array(options.table)
      : new Uint32Array(depth * width);
  let totalCount = options?.totalCount ?? 0;

  return {
    depth,
    width,
    get totalCount() {
      return totalCount;
    },

    add(item, count = 1) {
      const inc = Math.max(0, Math.floor(count));
      if (inc === 0) return;
      totalCount += inc;
      const [h1, h2] = hash64Parts(item);
      for (let d = 0; d < depth; d++) {
        const idx = ((h1 + Math.imul(d + 1, h2)) >>> 0) % width;
        table[d * width + idx]! += inc;
      }
    },

    estimate(item) {
      const [h1, h2] = hash64Parts(item);
      let minVal = Infinity;
      for (let d = 0; d < depth; d++) {
        const idx = ((h1 + Math.imul(d + 1, h2)) >>> 0) % width;
        const v = table[d * width + idx]!;
        if (v < minVal) minVal = v;
      }
      return minVal === Infinity ? 0 : minVal;
    },

    merge(other) {
      if (other.depth !== depth || other.width !== width) {
        throw new Error('CountMinSketch dimensions must match for merge');
      }
      const otherParsed = JSON.parse(other.toJSON()) as { t: number[]; total: number };
      for (let i = 0; i < table.length; i++) {
        table[i]! += otherParsed.t[i] ?? 0;
      }
      totalCount += otherParsed.total;
    },

    toJSON() {
      return JSON.stringify({
        kind: 'cms',
        d: depth,
        w: width,
        total: totalCount,
        t: Array.from(table),
      });
    },
  };
}

export function deserializeCountMinSketch(json: string): CountMinSketch {
  const parsed = JSON.parse(json) as { d: number; w: number; total: number; t: number[] };
  return createCountMinSketch({
    depth: parsed.d,
    width: parsed.w,
    totalCount: parsed.total,
    table: new Uint32Array(parsed.t),
  });
}

export interface TDigestCentroid {
  mean: number;
  weight: number;
}

export interface TDigest {
  readonly compression: number;
  readonly totalWeight: number;
  readonly centroidCount: number;
  add(value: number, weight?: number): void;
  quantile(q: number): number;
  cdf(x: number): number;
  merge(other: TDigest): void;
  centroids(): readonly TDigestCentroid[];
  toJSON(): string;
}

function kScale(q: number, compression: number): number {
  const clamped = Math.min(1, Math.max(0, q));
  return (compression / (2 * Math.PI)) * Math.asin(2 * clamped - 1);
}

/**
 * Create a mergeable `T-Digest` streaming quantile estimator (`p50`/`p95`/`p99`) (`M35 Item 5`).
 */
export function createTDigest(options?: {
  compression?: number;
  centroids?: readonly TDigestCentroid[];
  min?: number;
  max?: number;
}): TDigest {
  const compression = Math.max(10, options?.compression ?? 100);
  let centroids: TDigestCentroid[] = (options?.centroids ?? []).map((c) => ({ ...c }));
  let totalWeight = centroids.reduce((s, c) => s + c.weight, 0);
  let minVal = options?.min ?? (centroids.length > 0 ? centroids[0]!.mean : Infinity);
  let maxVal =
    options?.max ?? (centroids.length > 0 ? centroids[centroids.length - 1]!.mean : -Infinity);
  let unmerged: TDigestCentroid[] = [];
  const bufferLimit = Math.max(64, Math.floor(compression * 4));

  const compress = () => {
    if (unmerged.length === 0 && centroids.length <= compression) return;
    const all = [...centroids, ...unmerged];
    unmerged = [];
    if (all.length <= 1) {
      centroids = all;
      totalWeight = all[0]?.weight ?? 0;
      return;
    }
    all.sort((a, b) => a.mean - b.mean);
    const total = all.reduce((s, c) => s + c.weight, 0);
    totalWeight = total;

    const merged: TDigestCentroid[] = [];
    let cur: TDigestCentroid = { ...all[0]! };
    let weightSoFar = 0;
    let kLimit = kScale(0, compression) + 1;

    for (let i = 1; i < all.length; i++) {
      const next = all[i]!;
      const proposedWeight = cur.weight + next.weight;
      const qEnd = (weightSoFar + proposedWeight) / total;
      if (kScale(qEnd, compression) <= kLimit) {
        cur.mean = (cur.mean * cur.weight + next.mean * next.weight) / proposedWeight;
        cur.weight = proposedWeight;
      } else {
        merged.push(cur);
        weightSoFar += cur.weight;
        kLimit = kScale(weightSoFar / total, compression) + 1;
        cur = { ...next };
      }
    }
    merged.push(cur);
    centroids = merged;
  };

  return {
    compression,
    get totalWeight() {
      compress();
      return totalWeight;
    },
    get centroidCount() {
      compress();
      return centroids.length;
    },

    add(value, weight = 1) {
      if (!Number.isFinite(value) || weight <= 0) return;
      if (value < minVal) minVal = value;
      if (value > maxVal) maxVal = value;
      unmerged.push({ mean: value, weight });
      totalWeight += weight;
      if (unmerged.length >= bufferLimit) compress();
    },

    quantile(q) {
      compress();
      if (centroids.length === 0) return NaN;
      if (q <= 0 || centroids.length === 1) return centroids.length === 1 ? centroids[0]!.mean : minVal;
      if (q >= 1) return maxVal;

      const index = q * totalWeight;
      if (index < centroids[0]!.weight / 2) {
        return (
          minVal +
          ((2 * index) / centroids[0]!.weight) * (centroids[0]!.mean - minVal)
        );
      }

      let cumulative = 0;
      for (let i = 0; i < centroids.length - 1; i++) {
        const c1 = centroids[i]!;
        const c2 = centroids[i + 1]!;
        const mid1 = cumulative + c1.weight / 2;
        const mid2 = cumulative + c1.weight + c2.weight / 2;
        if (index >= mid1 && index <= mid2) {
          const frac = mid2 === mid1 ? 0.5 : (index - mid1) / (mid2 - mid1);
          return c1.mean + frac * (c2.mean - c1.mean);
        }
        cumulative += c1.weight;
      }

      const last = centroids[centroids.length - 1]!;
      const rem = totalWeight - index;
      if (rem <= last.weight / 2) {
        return maxVal - ((2 * rem) / last.weight) * (maxVal - last.mean);
      }
      return last.mean;
    },

    cdf(x) {
      compress();
      if (centroids.length === 0) return NaN;
      if (x <= minVal) return 0;
      if (x >= maxVal) return 1;
      let cumulative = 0;
      for (let i = 0; i < centroids.length; i++) {
        const c = centroids[i]!;
        if (x < c.mean) {
          if (i === 0) {
            return ((x - minVal) / Math.max(1e-12, c.mean - minVal)) * (c.weight / 2 / totalWeight);
          }
          const prev = centroids[i - 1]!;
          const prevMid = cumulative - prev.weight / 2;
          const curMid = cumulative + c.weight / 2;
          const frac = (x - prev.mean) / Math.max(1e-12, c.mean - prev.mean);
          return (prevMid + frac * (curMid - prevMid)) / totalWeight;
        }
        cumulative += c.weight;
      }
      return 1;
    },

    merge(other) {
      const otherList = other.centroids();
      for (const c of otherList) {
        this.add(c.mean, c.weight);
      }
      compress();
    },

    centroids() {
      compress();
      return centroids.map((c) => ({ ...c }));
    },

    toJSON() {
      compress();
      return JSON.stringify({
        kind: 'tdigest',
        compression,
        min: Number.isFinite(minVal) ? minVal : null,
        max: Number.isFinite(maxVal) ? maxVal : null,
        c: centroids,
      });
    },
  };
}

export function deserializeTDigest(json: string): TDigest {
  const parsed = JSON.parse(json) as {
    compression: number;
    min: number | null;
    max: number | null;
    c: TDigestCentroid[];
  };
  return createTDigest({
    compression: parsed.compression,
    centroids: parsed.c,
    min: parsed.min ?? Infinity,
    max: parsed.max ?? -Infinity,
  });
}

export interface SketchDatabaseExecutor {
  query<T extends Row = Row>(sql: string, params?: QueryParams): Promise<QueryResult<T>>;
  execute?(sql: string, params?: QueryParams): Promise<{ affectedRows: number }>;
  exec?(sql: string, params?: QueryParams): Promise<unknown>;
  registerFunction?: (
    name: string,
    optionsOrHandler: RegisterFunctionOptions | JsFunctionHandler,
    maybeHandler?: JsFunctionHandler,
  ) => Promise<RegisteredRoutine> | RegisteredRoutine;
}

export type PersistedSketchKind = 'hll' | 'cms' | 'tdigest';

export interface PersistedSketchSummary {
  readonly name: string;
  readonly kind: PersistedSketchKind;
  readonly estimateSummary: string;
  readonly totalUpdates: number;
  readonly updatedAt: string;
}

export interface SketchStoreHandle {
  readonly tableName: string;
  upsertHll(name: string, hll: HyperLogLog, updates?: number): Promise<void>;
  getHll(name: string): Promise<HyperLogLog | null>;
  upsertCms(name: string, cms: CountMinSketch): Promise<void>;
  getCms(name: string): Promise<CountMinSketch | null>;
  upsertTDigest(name: string, digest: TDigest): Promise<void>;
  getTDigest(name: string): Promise<TDigest | null>;
  listSketches(): Promise<PersistedSketchSummary[]>;
}

function readCol(row: Record<string, unknown>, col: string): unknown {
  if (col in row) return row[col];
  const u = col.toUpperCase();
  if (u in row) return row[u];
  return row[col.toLowerCase()];
}

async function execSkSql(
  db: SketchDatabaseExecutor,
  sql: string,
  params?: QueryParams,
): Promise<void> {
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

/**
 * Inspect persisted probabilistic OLAP sketches in `FB_SKETCHES$` (`M35 Item 5`).
 */
export async function fetchPersistedSketches(
  db: SketchDatabaseExecutor,
  tableName = DEFAULT_SKETCHES_TABLE,
): Promise<PersistedSketchSummary[]> {
  const chk = await db.query<Record<string, unknown>>(
    'SELECT COUNT(*) AS CNT FROM RDB$RELATIONS WHERE TRIM(RDB$RELATION_NAME) = ?',
    [tableName],
  );
  if (Number(readCol(chk.rows[0] ?? {}, 'CNT') ?? 0) === 0) return [];

  const res = await db.query<Record<string, unknown>>(
    `SELECT "SKETCH_NAME", "SKETCH_KIND", "ESTIMATE_SUMMARY", "TOTAL_UPDATES", "UPDATED_AT"
     FROM "${tableName}"
     ORDER BY "SKETCH_NAME"`,
  );
  return res.rows.map((r) => {
    const k = String(readCol(r, 'SKETCH_KIND') ?? 'hll');
    return {
      name: String(readCol(r, 'SKETCH_NAME') ?? ''),
      kind: k === 'cms' || k === 'tdigest' ? k : 'hll',
      estimateSummary: String(readCol(r, 'ESTIMATE_SUMMARY') ?? ''),
      totalUpdates: Number(readCol(r, 'TOTAL_UPDATES') ?? 0),
      updatedAt: String(readCol(r, 'UPDATED_AT') ?? ''),
    };
  });
}

/**
 * Create a durable store for `HyperLogLog`, `Count-Min Sketch`, and `T-Digest` sketches (`M35 Item 5`).
 */
export async function createSketchStore(
  db: SketchDatabaseExecutor,
  options?: { tableName?: string },
): Promise<SketchStoreHandle> {
  const tableName = options?.tableName ?? DEFAULT_SKETCHES_TABLE;
  const chk = await db.query<Record<string, unknown>>(
    'SELECT COUNT(*) AS CNT FROM RDB$RELATIONS WHERE TRIM(RDB$RELATION_NAME) = ?',
    [tableName],
  );
  if (Number(readCol(chk.rows[0] ?? {}, 'CNT') ?? 0) === 0) {
    await execSkSql(
      db,
      `CREATE TABLE "${tableName}" (
        "SKETCH_NAME" VARCHAR(128) NOT NULL PRIMARY KEY,
        "SKETCH_KIND" VARCHAR(24) NOT NULL,
        "ESTIMATE_SUMMARY" VARCHAR(255) NOT NULL,
        "TOTAL_UPDATES" BIGINT DEFAULT 0 NOT NULL,
        "STATE_JSON" BLOB SUB_TYPE TEXT NOT NULL,
        "UPDATED_AT" VARCHAR(40) NOT NULL
      )`,
    );
  }

  const saveRow = async (
    name: string,
    kind: PersistedSketchKind,
    summary: string,
    updates: number,
    json: string,
  ) => {
    await execSkSql(
      db,
      `UPDATE OR INSERT INTO "${tableName}"
         ("SKETCH_NAME", "SKETCH_KIND", "ESTIMATE_SUMMARY", "TOTAL_UPDATES", "STATE_JSON", "UPDATED_AT")
       VALUES (?, ?, ?, ?, ?, ?)
       MATCHING ("SKETCH_NAME")`,
      [name, kind, summary, updates, json, new Date().toISOString()],
    );
  };

  const loadJson = async (name: string, expectedKind: PersistedSketchKind): Promise<string | null> => {
    const res = await db.query<Record<string, unknown>>(
      `SELECT "SKETCH_KIND", "STATE_JSON" FROM "${tableName}" WHERE "SKETCH_NAME" = ?`,
      [name],
    );
    if (res.rows.length === 0) return null;
    const row = res.rows[0]!;
    if (String(readCol(row, 'SKETCH_KIND') ?? '') !== expectedKind) return null;
    return String(readCol(row, 'STATE_JSON') ?? '');
  };

  return {
    tableName,
    async upsertHll(name, hll, updates = hll.cardinality()) {
      await saveRow(
        name,
        'hll',
        `distinct≈${hll.cardinality()} (p=${hll.precision})`,
        updates,
        hll.toJSON(),
      );
    },
    async getHll(name) {
      const json = await loadJson(name, 'hll');
      return json ? deserializeHyperLogLog(json) : null;
    },
    async upsertCms(name, cms) {
      await saveRow(
        name,
        'cms',
        `events=${cms.totalCount} (${cms.depth}x${cms.width})`,
        cms.totalCount,
        cms.toJSON(),
      );
    },
    async getCms(name) {
      const json = await loadJson(name, 'cms');
      return json ? deserializeCountMinSketch(json) : null;
    },
    async upsertTDigest(name, digest) {
      const p50 = Number(digest.quantile(0.5).toFixed(2));
      const p95 = Number(digest.quantile(0.95).toFixed(2));
      const p99 = Number(digest.quantile(0.99).toFixed(2));
      await saveRow(
        name,
        'tdigest',
        `p50=${p50}, p95=${p95}, p99=${p99}`,
        Math.round(digest.totalWeight),
        digest.toJSON(),
      );
    },
    async getTDigest(name) {
      const json = await loadJson(name, 'tdigest');
      return json ? deserializeTDigest(json) : null;
    },
    listSketches() {
      return fetchPersistedSketches(db, tableName);
    },
  };
}

/**
 * Register SQL UDR functions `HLL_CARDINALITY`, `CMS_ESTIMATE`, and `TDIGEST_QUANTILE` (`M35 Item 5`).
 */
export async function registerSketchFunctions(
  db: Pick<SketchDatabaseExecutor, 'registerFunction'>,
): Promise<RegisteredRoutine[]> {
  if (typeof db.registerFunction !== 'function') return [];
  const routines: RegisteredRoutine[] = [];
  routines.push(
    await db.registerFunction(
      'HLL_CARDINALITY',
      { args: ['VARCHAR(8000)'], returns: 'INTEGER', deterministic: true },
      (stateJson) => {
        if (typeof stateJson !== 'string' || !stateJson) return 0;
        return deserializeHyperLogLog(stateJson).cardinality();
      },
    ),
  );
  routines.push(
    await db.registerFunction(
      'CMS_ESTIMATE',
      { args: ['VARCHAR(8000)', 'VARCHAR(255)'], returns: 'INTEGER', deterministic: true },
      (stateJson, item) => {
        if (typeof stateJson !== 'string' || !stateJson) return 0;
        return deserializeCountMinSketch(stateJson).estimate(String(item ?? ''));
      },
    ),
  );
  routines.push(
    await db.registerFunction(
      'TDIGEST_QUANTILE',
      {
        args: ['VARCHAR(8000)', 'DOUBLE PRECISION'],
        returns: 'DOUBLE PRECISION',
        deterministic: true,
      },
      (stateJson, q) => {
        if (typeof stateJson !== 'string' || !stateJson) return 0;
        return deserializeTDigest(stateJson).quantile(Number(q ?? 0.5));
      },
    ),
  );
  return routines;
}
