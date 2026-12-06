/**
 * roaring-asof.ts – `pg_roaringbitmap` Compressed 32-bit Hybrid Roaring Bitmaps
 * (`ArrayContainer` / `BitmapContainer` / RLE `RunContainer` in `FB_ROARING_BITMAPS$`)
 * & DuckDB-Style `ASOF JOIN` (`LEFT JOIN LATERAL` rewriter + tolerance sweep) and
 * `POSITIONAL JOIN` (`M37 Item 2`).
 */

import type {
  JsFunctionHandler,
  QueryParams,
  QueryResult,
  RegisterFunctionOptions,
  RegisteredRoutine,
  Row,
} from './types';

export const DEFAULT_ROARING_BITMAPS_TABLE = 'FB_ROARING_BITMAPS$';

const ARRAY_MAX_CARDINALITY = 4096;

type ChunkContainer =
  | { kind: 'array'; values: Uint16Array }
  | { kind: 'bitmap'; words: Uint32Array; cardinality: number }
  | { kind: 'run'; runs: Uint16Array; cardinality: number }; // pairs: [start, lenMinus1]

function popcount32(x: number): number {
  let v = x - ((x >>> 1) & 0x55555555);
  v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
  return (((v + (v >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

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

function binarySearchU16(arr: Uint16Array, target: number): number {
  let lo = 0;
  let hi = arr.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const v = arr[mid]!;
    if (v === target) return mid;
    if (v < target) lo = mid + 1;
    else hi = mid - 1;
  }
  return ~lo;
}

function containerToSortedU16(c: ChunkContainer): Uint16Array {
  if (c.kind === 'array') return c.values;
  if (c.kind === 'bitmap') {
    const out = new Uint16Array(c.cardinality);
    let pos = 0;
    for (let w = 0; w < 2048; w++) {
      let word = c.words[w]!;
      while (word !== 0) {
        const tz = 31 - Math.clz32(word & -word);
        out[pos++] = (w << 5) | tz;
        word &= word - 1;
      }
    }
    return out;
  }
  const out = new Uint16Array(c.cardinality);
  let pos = 0;
  for (let i = 0; i < c.runs.length; i += 2) {
    const start = c.runs[i]!;
    const len = c.runs[i + 1]! + 1;
    for (let k = 0; k < len; k++) out[pos++] = start + k;
  }
  return out;
}

function optimizeFromSortedU16(sorted: Uint16Array): ChunkContainer | null {
  const n = sorted.length;
  if (n === 0) return null;

  // Count RLE runs
  let runCount = 1;
  for (let i = 1; i < n; i++) {
    if (sorted[i]! !== sorted[i - 1]! + 1) runCount++;
  }

  const runBytes = 2 + runCount * 4;
  const arrayBytes = n <= ARRAY_MAX_CARDINALITY ? n * 2 : Infinity;
  const bitmapBytes = 8192;

  if (runBytes < arrayBytes && runBytes < bitmapBytes) {
    const runs = new Uint16Array(runCount * 2);
    let rIdx = 0;
    let runStart = sorted[0]!;
    let prev = runStart;
    for (let i = 1; i < n; i++) {
      const cur = sorted[i]!;
      if (cur === prev + 1) {
        prev = cur;
      } else {
        runs[rIdx++] = runStart;
        runs[rIdx++] = prev - runStart;
        runStart = cur;
        prev = cur;
      }
    }
    runs[rIdx++] = runStart;
    runs[rIdx++] = prev - runStart;
    return { kind: 'run', runs, cardinality: n };
  }

  if (n <= ARRAY_MAX_CARDINALITY) {
    return { kind: 'array', values: sorted };
  }

  const words = new Uint32Array(2048);
  for (let i = 0; i < n; i++) {
    const v = sorted[i]!;
    words[v >>> 5]! |= 1 << (v & 31);
  }
  return { kind: 'bitmap', words, cardinality: n };
}

function containerHas(c: ChunkContainer, lo: number): boolean {
  if (c.kind === 'array') return binarySearchU16(c.values, lo) >= 0;
  if (c.kind === 'bitmap') return (c.words[lo >>> 5]! & (1 << (lo & 31))) !== 0;
  for (let i = 0; i < c.runs.length; i += 2) {
    const start = c.runs[i]!;
    const end = start + c.runs[i + 1]!;
    if (lo < start) return false;
    if (lo <= end) return true;
  }
  return false;
}

function containerCardinality(c: ChunkContainer): number {
  return c.kind === 'array' ? c.values.length : c.cardinality;
}

function intersectSortedU16(a: Uint16Array, b: Uint16Array): Uint16Array {
  const out = new Uint16Array(Math.min(a.length, b.length));
  let i = 0;
  let j = 0;
  let k = 0;
  while (i < a.length && j < b.length) {
    const va = a[i]!;
    const vb = b[j]!;
    if (va === vb) {
      out[k++] = va;
      i++;
      j++;
    } else if (va < vb) i++;
    else j++;
  }
  return out.subarray(0, k);
}

function unionSortedU16(a: Uint16Array, b: Uint16Array): Uint16Array {
  const out = new Uint16Array(a.length + b.length);
  let i = 0;
  let j = 0;
  let k = 0;
  while (i < a.length && j < b.length) {
    const va = a[i]!;
    const vb = b[j]!;
    if (va === vb) {
      out[k++] = va;
      i++;
      j++;
    } else if (va < vb) {
      out[k++] = va;
      i++;
    } else {
      out[k++] = vb;
      j++;
    }
  }
  while (i < a.length) out[k++] = a[i++]!;
  while (j < b.length) out[k++] = b[j++]!;
  return out.subarray(0, k);
}

function xorSortedU16(a: Uint16Array, b: Uint16Array): Uint16Array {
  const out = new Uint16Array(a.length + b.length);
  let i = 0;
  let j = 0;
  let k = 0;
  while (i < a.length && j < b.length) {
    const va = a[i]!;
    const vb = b[j]!;
    if (va === vb) {
      i++;
      j++;
    } else if (va < vb) {
      out[k++] = va;
      i++;
    } else {
      out[k++] = vb;
      j++;
    }
  }
  while (i < a.length) out[k++] = a[i++]!;
  while (j < b.length) out[k++] = b[j++]!;
  return out.subarray(0, k);
}

function diffSortedU16(a: Uint16Array, b: Uint16Array): Uint16Array {
  const out = new Uint16Array(a.length);
  let i = 0;
  let j = 0;
  let k = 0;
  while (i < a.length && j < b.length) {
    const va = a[i]!;
    const vb = b[j]!;
    if (va === vb) {
      i++;
      j++;
    } else if (va < vb) {
      out[k++] = va;
      i++;
    } else {
      j++;
    }
  }
  while (i < a.length) out[k++] = a[i++]!;
  return out.subarray(0, k);
}

export interface RoaringContainerStats {
  readonly arrayChunks: number;
  readonly bitmapChunks: number;
  readonly runChunks: number;
  readonly serializedBytes: number;
}

export interface RoaringBitmap {
  add(value: number): void;
  addRange(startInclusive: number, endExclusive: number): void;
  remove(value: number): boolean;
  has(value: number): boolean;
  cardinality(): number;
  optimize(): void;
  and(other: RoaringBitmap): RoaringBitmap;
  or(other: RoaringBitmap): RoaringBitmap;
  xor(other: RoaringBitmap): RoaringBitmap;
  andNot(other: RoaringBitmap): RoaringBitmap;
  andCardinality(other: RoaringBitmap): number;
  jaccardSimilarity(other: RoaringBitmap): number;
  toArray(): Uint32Array;
  containerStats(): RoaringContainerStats;
  serialize(): Uint8Array;
  toBase64(): string;
}

interface InternalRoaring extends RoaringBitmap {
  readonly _chunks: Map<number, ChunkContainer>;
}

/**
 * Create a 32-bit compressed `RoaringBitmap` with `Array`, `Bitmap`, and RLE `Run` containers (`M37 Item 2`).
 */
export function createRoaringBitmap(initialValues?: Iterable<number>): RoaringBitmap {
  const chunks = new Map<number, ChunkContainer>();

  const setFromSorted = (hi: number, sorted: Uint16Array) => {
    const opt = optimizeFromSortedU16(sorted);
    if (opt) chunks.set(hi, opt);
    else chunks.delete(hi);
  };

  const bm: InternalRoaring = {
    _chunks: chunks,

    add(value) {
      const u = value >>> 0;
      const hi = u >>> 16;
      const lo = u & 0xffff;
      const cur = chunks.get(hi);
      if (!cur) {
        chunks.set(hi, { kind: 'array', values: new Uint16Array([lo]) });
        return;
      }
      if (containerHas(cur, lo)) return;

      if (cur.kind === 'bitmap') {
        cur.words[lo >>> 5]! |= 1 << (lo & 31);
        cur.cardinality++;
        return;
      }
      const arr = containerToSortedU16(cur);
      const idx = ~binarySearchU16(arr, lo);
      const next = new Uint16Array(arr.length + 1);
      next.set(arr.subarray(0, idx), 0);
      next[idx] = lo;
      next.set(arr.subarray(idx), idx + 1);
      if (next.length > ARRAY_MAX_CARDINALITY) {
        setFromSorted(hi, next);
      } else {
        chunks.set(hi, { kind: 'array', values: next });
      }
    },

    addRange(startInclusive, endExclusive) {
      const start = Math.max(0, Math.floor(startInclusive));
      const end = Math.max(start, Math.floor(endExclusive));
      if (start >= end) return;

      let pos = start;
      while (pos < end) {
        const hi = pos >>> 16;
        const chunkEnd = Math.min(end, (hi + 1) * 65536);
        const loStart = pos & 0xffff;
        const loEnd = (chunkEnd - 1) & 0xffff;
        const count = loEnd - loStart + 1;

        const cur = chunks.get(hi);
        if (!cur) {
          const runs = new Uint16Array([loStart, count - 1]);
          chunks.set(hi, { kind: 'run', runs, cardinality: count });
        } else {
          const rangeArr = new Uint16Array(count);
          for (let i = 0; i < count; i++) rangeArr[i] = loStart + i;
          const merged = unionSortedU16(containerToSortedU16(cur), rangeArr);
          setFromSorted(hi, merged);
        }
        pos = chunkEnd;
      }
    },

    remove(value) {
      const u = value >>> 0;
      const hi = u >>> 16;
      const lo = u & 0xffff;
      const cur = chunks.get(hi);
      if (!cur || !containerHas(cur, lo)) return false;

      if (cur.kind === 'bitmap') {
        cur.words[lo >>> 5]! &= ~(1 << (lo & 31));
        cur.cardinality--;
        if (cur.cardinality <= ARRAY_MAX_CARDINALITY) {
          setFromSorted(hi, containerToSortedU16(cur));
        }
        return true;
      }
      const arr = containerToSortedU16(cur);
      const idx = binarySearchU16(arr, lo);
      if (idx < 0) return false;
      const next = new Uint16Array(arr.length - 1);
      next.set(arr.subarray(0, idx), 0);
      next.set(arr.subarray(idx + 1), idx);
      setFromSorted(hi, next);
      return true;
    },

    has(value) {
      const u = value >>> 0;
      const cur = chunks.get(u >>> 16);
      return cur ? containerHas(cur, u & 0xffff) : false;
    },

    cardinality() {
      let sum = 0;
      for (const c of chunks.values()) sum += containerCardinality(c);
      return sum;
    },

    optimize() {
      for (const [hi, c] of [...chunks.entries()]) {
        setFromSorted(hi, containerToSortedU16(c));
      }
    },

    and(other) {
      const oChunks = (other as InternalRoaring)._chunks;
      const out = createRoaringBitmap() as InternalRoaring;
      for (const [hi, ca] of chunks.entries()) {
        const cb = oChunks.get(hi);
        if (!cb) continue;
        if (ca.kind === 'bitmap' && cb.kind === 'bitmap') {
          const words = new Uint32Array(2048);
          let card = 0;
          for (let w = 0; w < 2048; w++) {
            const v = ca.words[w]! & cb.words[w]!;
            words[w] = v;
            card += popcount32(v);
          }
          if (card > ARRAY_MAX_CARDINALITY) {
            out._chunks.set(hi, { kind: 'bitmap', words, cardinality: card });
          } else if (card > 0) {
            const opt = optimizeFromSortedU16(
              containerToSortedU16({ kind: 'bitmap', words, cardinality: card }),
            );
            if (opt) out._chunks.set(hi, opt);
          }
        } else {
          const opt = optimizeFromSortedU16(
            intersectSortedU16(containerToSortedU16(ca), containerToSortedU16(cb)),
          );
          if (opt) out._chunks.set(hi, opt);
        }
      }
      return out;
    },

    or(other) {
      const oChunks = (other as InternalRoaring)._chunks;
      const out = createRoaringBitmap() as InternalRoaring;
      const allKeys = new Set([...chunks.keys(), ...oChunks.keys()]);
      for (const hi of allKeys) {
        const ca = chunks.get(hi);
        const cb = oChunks.get(hi);
        if (ca && !cb) {
          out._chunks.set(hi, optimizeFromSortedU16(containerToSortedU16(ca))!);
        } else if (!ca && cb) {
          out._chunks.set(hi, optimizeFromSortedU16(containerToSortedU16(cb))!);
        } else if (ca && cb) {
          const opt = optimizeFromSortedU16(
            unionSortedU16(containerToSortedU16(ca), containerToSortedU16(cb)),
          );
          if (opt) out._chunks.set(hi, opt);
        }
      }
      return out;
    },

    xor(other) {
      const oChunks = (other as InternalRoaring)._chunks;
      const out = createRoaringBitmap() as InternalRoaring;
      const allKeys = new Set([...chunks.keys(), ...oChunks.keys()]);
      for (const hi of allKeys) {
        const ca = chunks.get(hi);
        const cb = oChunks.get(hi);
        if (ca && !cb) {
          out._chunks.set(hi, optimizeFromSortedU16(containerToSortedU16(ca))!);
        } else if (!ca && cb) {
          out._chunks.set(hi, optimizeFromSortedU16(containerToSortedU16(cb))!);
        } else if (ca && cb) {
          const opt = optimizeFromSortedU16(
            xorSortedU16(containerToSortedU16(ca), containerToSortedU16(cb)),
          );
          if (opt) out._chunks.set(hi, opt);
        }
      }
      return out;
    },

    andNot(other) {
      const oChunks = (other as InternalRoaring)._chunks;
      const out = createRoaringBitmap() as InternalRoaring;
      for (const [hi, ca] of chunks.entries()) {
        const cb = oChunks.get(hi);
        if (!cb) {
          out._chunks.set(hi, optimizeFromSortedU16(containerToSortedU16(ca))!);
        } else {
          const opt = optimizeFromSortedU16(
            diffSortedU16(containerToSortedU16(ca), containerToSortedU16(cb)),
          );
          if (opt) out._chunks.set(hi, opt);
        }
      }
      return out;
    },

    andCardinality(other) {
      return bm.and(other).cardinality();
    },

    jaccardSimilarity(other) {
      const inter = bm.andCardinality(other);
      const union = bm.cardinality() + other.cardinality() - inter;
      return union === 0 ? 1 : inter / union;
    },

    toArray() {
      const total = bm.cardinality();
      const out = new Uint32Array(total);
      const sortedKeys = [...chunks.keys()].sort((a, b) => a - b);
      let pos = 0;
      for (const hi of sortedKeys) {
        const prefix = (hi << 16) >>> 0;
        const vals = containerToSortedU16(chunks.get(hi)!);
        for (let i = 0; i < vals.length; i++) {
          out[pos++] = (prefix | vals[i]!) >>> 0;
        }
      }
      return out;
    },

    containerStats() {
      let arrayChunks = 0;
      let bitmapChunks = 0;
      let runChunks = 0;
      for (const c of chunks.values()) {
        if (c.kind === 'array') arrayChunks++;
        else if (c.kind === 'bitmap') bitmapChunks++;
        else runChunks++;
      }
      return {
        arrayChunks,
        bitmapChunks,
        runChunks,
        serializedBytes: bm.serialize().byteLength,
      };
    },

    serialize() {
      // Binary format: `['RB32': 4B][chunkCount: u32LE]` + per-chunk `[hi: u16LE][tag: u8][len: u32LE][payload]`
      const sortedKeys = [...chunks.keys()].sort((a, b) => a - b);
      let totalBytes = 8;
      for (const hi of sortedKeys) {
        const c = chunks.get(hi)!;
        const payloadBytes =
          c.kind === 'array'
            ? c.values.byteLength
            : c.kind === 'bitmap'
              ? 8192
              : c.runs.byteLength;
        totalBytes += 7 + payloadBytes;
      }

      const buf = new ArrayBuffer(totalBytes);
      const u8 = new Uint8Array(buf);
      const dv = new DataView(buf);
      u8.set([0x52, 0x42, 0x33, 0x32], 0); // 'RB32'
      dv.setUint32(4, sortedKeys.length, true);
      let off = 8;

      for (const hi of sortedKeys) {
        const c = chunks.get(hi)!;
        dv.setUint16(off, hi, true);
        if (c.kind === 'array') {
          u8[off + 2] = 1;
          dv.setUint32(off + 3, c.values.length, true);
          off += 7;
          for (let i = 0; i < c.values.length; i++) {
            dv.setUint16(off + i * 2, c.values[i]!, true);
          }
          off += c.values.byteLength;
        } else if (c.kind === 'bitmap') {
          u8[off + 2] = 2;
          dv.setUint32(off + 3, c.cardinality, true);
          off += 7;
          for (let w = 0; w < 2048; w++) {
            dv.setUint32(off + w * 4, c.words[w]!, true);
          }
          off += 8192;
        } else {
          u8[off + 2] = 3;
          dv.setUint32(off + 3, c.runs.length, true);
          off += 7;
          for (let i = 0; i < c.runs.length; i++) {
            dv.setUint16(off + i * 2, c.runs[i]!, true);
          }
          off += c.runs.byteLength;
        }
      }
      return u8;
    },

    toBase64() {
      return bytesToBase64(bm.serialize());
    },
  };

  if (initialValues) {
    for (const v of initialValues) bm.add(v);
    bm.optimize();
  }
  return bm;
}

export function deserializeRoaringBitmap(bytes: Uint8Array): RoaringBitmap {
  if (
    bytes.byteLength < 8 ||
    bytes[0] !== 0x52 ||
    bytes[1] !== 0x42 ||
    bytes[2] !== 0x33 ||
    bytes[3] !== 0x32
  ) {
    throw new Error('Invalid RoaringBitmap header (expected RB32)');
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const chunkCount = dv.getUint32(4, true);
  const out = createRoaringBitmap() as InternalRoaring;
  let off = 8;

  for (let c = 0; c < chunkCount; c++) {
    const hi = dv.getUint16(off, true);
    const tag = bytes[off + 2]!;
    const meta = dv.getUint32(off + 3, true);
    off += 7;

    if (tag === 1) {
      const values = new Uint16Array(meta);
      for (let i = 0; i < meta; i++) values[i] = dv.getUint16(off + i * 2, true);
      off += meta * 2;
      out._chunks.set(hi, { kind: 'array', values });
    } else if (tag === 2) {
      const words = new Uint32Array(2048);
      for (let w = 0; w < 2048; w++) words[w] = dv.getUint32(off + w * 4, true);
      off += 8192;
      out._chunks.set(hi, { kind: 'bitmap', words, cardinality: meta });
    } else if (tag === 3) {
      const runs = new Uint16Array(meta);
      let card = 0;
      for (let i = 0; i < meta; i++) runs[i] = dv.getUint16(off + i * 2, true);
      for (let i = 1; i < meta; i += 2) card += runs[i]! + 1;
      off += meta * 2;
      out._chunks.set(hi, { kind: 'run', runs, cardinality: card });
    } else {
      throw new Error(`Unknown RoaringBitmap container tag: ${tag}`);
    }
  }
  return out;
}

export function roaringFromBase64(b64: string): RoaringBitmap {
  return deserializeRoaringBitmap(base64ToBytes(b64));
}

export interface RoaringDatabaseExecutor {
  query<T extends Row = Row>(sql: string, params?: QueryParams): Promise<QueryResult<T>>;
  execute?(sql: string, params?: QueryParams): Promise<{ affectedRows: number }>;
  exec?(sql: string, params?: QueryParams): Promise<unknown>;
  registerFunction?: (
    name: string,
    optionsOrHandler: RegisterFunctionOptions | JsFunctionHandler,
    maybeHandler?: JsFunctionHandler,
  ) => Promise<RegisteredRoutine> | RegisteredRoutine;
}

export interface PersistedRoaringBitmapSummary {
  readonly name: string;
  readonly cardinality: number;
  readonly containerStats: RoaringContainerStats;
  readonly updatedAt: string;
}

export interface RoaringBitmapStoreHandle {
  readonly tableName: string;
  put(name: string, bitmap: RoaringBitmap): Promise<void>;
  get(name: string): Promise<RoaringBitmap | null>;
  list(): Promise<PersistedRoaringBitmapSummary[]>;
}

function readCol(row: Record<string, unknown>, col: string): unknown {
  if (col in row) return row[col];
  const u = col.toUpperCase();
  if (u in row) return row[u];
  return row[col.toLowerCase()];
}

async function execRbSql(
  db: RoaringDatabaseExecutor,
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

export async function fetchPersistedRoaringBitmaps(
  db: Pick<RoaringDatabaseExecutor, 'query'>,
  tableName = DEFAULT_ROARING_BITMAPS_TABLE,
): Promise<PersistedRoaringBitmapSummary[]> {
  const chk = await db.query<Record<string, unknown>>(
    'SELECT COUNT(*) AS CNT FROM RDB$RELATIONS WHERE TRIM(RDB$RELATION_NAME) = ?',
    [tableName],
  );
  if (Number(readCol(chk.rows[0] ?? {}, 'CNT') ?? 0) === 0) return [];

  const res = await db.query<Record<string, unknown>>(
    `SELECT "BITMAP_NAME", "CARDINALITY", "STATS_JSON", "UPDATED_AT"
     FROM "${tableName}" ORDER BY "BITMAP_NAME"`,
  );
  return res.rows.map((r) => ({
    name: String(readCol(r, 'BITMAP_NAME') ?? ''),
    cardinality: Number(readCol(r, 'CARDINALITY') ?? 0),
    containerStats: JSON.parse(String(readCol(r, 'STATS_JSON') ?? '{}')) as RoaringContainerStats,
    updatedAt: String(readCol(r, 'UPDATED_AT') ?? ''),
  }));
}

export async function createRoaringBitmapStore(
  db: RoaringDatabaseExecutor,
  options?: { tableName?: string },
): Promise<RoaringBitmapStoreHandle> {
  const tableName = options?.tableName ?? DEFAULT_ROARING_BITMAPS_TABLE;
  const chk = await db.query<Record<string, unknown>>(
    'SELECT COUNT(*) AS CNT FROM RDB$RELATIONS WHERE TRIM(RDB$RELATION_NAME) = ?',
    [tableName],
  );
  if (Number(readCol(chk.rows[0] ?? {}, 'CNT') ?? 0) === 0) {
    await execRbSql(
      db,
      `CREATE TABLE "${tableName}" (
        "BITMAP_NAME" VARCHAR(128) NOT NULL PRIMARY KEY,
        "CARDINALITY" BIGINT NOT NULL,
        "STATS_JSON" VARCHAR(512) NOT NULL,
        "PAYLOAD_B64" BLOB SUB_TYPE TEXT NOT NULL,
        "UPDATED_AT" VARCHAR(40) NOT NULL
      )`,
    );
  }

  return {
    tableName,
    async put(name, bitmap) {
      bitmap.optimize();
      const b64 = bitmap.toBase64();
      const stats = bitmap.containerStats();
      await execRbSql(
        db,
        `UPDATE OR INSERT INTO "${tableName}"
           ("BITMAP_NAME", "CARDINALITY", "STATS_JSON", "PAYLOAD_B64", "UPDATED_AT")
         VALUES (?, ?, ?, ?, ?)
         MATCHING ("BITMAP_NAME")`,
        [name, bitmap.cardinality(), JSON.stringify(stats), b64, new Date().toISOString()],
      );
    },
    async get(name) {
      const res = await db.query<Record<string, unknown>>(
        `SELECT "PAYLOAD_B64" FROM "${tableName}" WHERE "BITMAP_NAME" = ?`,
        [name],
      );
      if (res.rows.length === 0) return null;
      return roaringFromBase64(String(readCol(res.rows[0]!, 'PAYLOAD_B64') ?? ''));
    },
    list() {
      return fetchPersistedRoaringBitmaps(db, tableName);
    },
  };
}

/**
 * Register SQL UDRs `RB_CARDINALITY`, `RB_CONTAINS`, `RB_AND_CARDINALITY`, and `RB_OR_CARDINALITY` (`M37 Item 2`).
 */
export async function registerRoaringFunctions(
  db: Pick<RoaringDatabaseExecutor, 'registerFunction'>,
): Promise<RegisteredRoutine[]> {
  if (typeof db.registerFunction !== 'function') return [];
  const out: RegisteredRoutine[] = [];
  out.push(
    await db.registerFunction(
      'RB_CARDINALITY',
      { args: ['VARCHAR(8000)'], returns: 'INTEGER', deterministic: true },
      (b64) => (typeof b64 === 'string' && b64 ? roaringFromBase64(b64).cardinality() : 0),
    ),
  );
  out.push(
    await db.registerFunction(
      'RB_CONTAINS',
      { args: ['VARCHAR(8000)', 'INTEGER'], returns: 'SMALLINT', deterministic: true },
      (b64, val) =>
        typeof b64 === 'string' && b64 && roaringFromBase64(b64).has(Number(val ?? 0)) ? 1 : 0,
    ),
  );
  out.push(
    await db.registerFunction(
      'RB_AND_CARDINALITY',
      { args: ['VARCHAR(8000)', 'VARCHAR(8000)'], returns: 'INTEGER', deterministic: true },
      (a, b) =>
        typeof a === 'string' && typeof b === 'string' && a && b
          ? roaringFromBase64(a).andCardinality(roaringFromBase64(b))
          : 0,
    ),
  );
  out.push(
    await db.registerFunction(
      'RB_OR_CARDINALITY',
      { args: ['VARCHAR(8000)', 'VARCHAR(8000)'], returns: 'INTEGER', deterministic: true },
      (a, b) =>
        typeof a === 'string' && typeof b === 'string' && a && b
          ? roaringFromBase64(a).or(roaringFromBase64(b)).cardinality()
          : 0,
    ),
  );
  return out;
}

/**
 * Rewrite DuckDB-style `ASOF JOIN` into standard Firebird 5.0 `LEFT JOIN LATERAL` (`M37 Item 2`).
 */
export function rewriteAsofJoinSql(rawSql: string): string {
  const re =
    /^(SELECT\s+[\s\S]+?\s+FROM\s+([A-Za-z_][A-Za-z0-9_$]*)(?:\s+(?:AS\s+)?([A-Za-z_][A-Za-z0-9_$]*))?)\s+(LEFT\s+)?ASOF\s+JOIN\s+([A-Za-z_][A-Za-z0-9_$]*)(?:\s+(?:AS\s+)?([A-Za-z_][A-Za-z0-9_$]*))?\s+ON\s+([A-Za-z_][A-Za-z0-9_$.]*)\s*=\s*([A-Za-z_][A-Za-z0-9_$.]*)\s+AND\s+([A-Za-z_][A-Za-z0-9_$.]*)\s*(>=|>|<=|<)\s*([A-Za-z_][A-Za-z0-9_$.]*)([\s\S]*)$/i;
  const m = re.exec(rawSql.trim());
  if (!m) return rawSql;

  const selectFromLeft = m[1]!;
  const isLeft = Boolean(m[4]);
  const rightTable = m[5]!;
  const rightAlias = m[6] ?? rightTable;
  const eqA = m[7]!;
  const eqB = m[8]!;
  const tsLeft = m[9]!;
  const op = m[10]!;
  const tsRight = m[11]!;
  const trailing = m[12] ?? '';

  const rightTsCol = tsRight.includes('.') ? tsRight.split('.').pop()! : tsRight;
  const orderDir = op === '>=' || op === '>' ? 'DESC' : 'ASC';
  const joinKind = isLeft ? 'LEFT JOIN LATERAL' : 'JOIN LATERAL';

  return `${selectFromLeft} ${joinKind} (SELECT FIRST 1 * FROM ${rightTable} ${rightAlias} WHERE ${eqA} = ${eqB} AND ${tsLeft} ${op} ${tsRight} ORDER BY ${rightAlias}.${rightTsCol} ${orderDir}) ${rightAlias} ON 1 = 1${trailing}`;
}

export interface ExecuteAsofJoinOptions {
  readonly leftSql: string;
  readonly rightSql: string;
  readonly onKey: string;
  readonly leftTimeColumn: string;
  readonly rightTimeColumn: string;
  /** `'backward'` matches `right.ts <= left.ts`; `'forward'` matches `right.ts >= left.ts`. @default 'backward' */
  readonly direction?: 'backward' | 'forward';
  /** Optional max time delta (`|left.ts - right.ts| <= tolerance`). */
  readonly tolerance?: number;
  /** Prefix applied to right-hand non-key columns on collision. @default 'RIGHT_' */
  readonly rightPrefix?: string;
}

/**
 * Execute a partitioned binary-search `ASOF JOIN` with optional staleness `tolerance` (`M37 Item 2`).
 */
export async function executeAsofJoin(
  db: Pick<RoaringDatabaseExecutor, 'query'>,
  options: ExecuteAsofJoinOptions,
): Promise<Row[]> {
  const dir = options.direction ?? 'backward';
  const rightPrefix = options.rightPrefix ?? 'RIGHT_';
  const [leftRes, rightRes] = await Promise.all([
    db.query<Row>(options.leftSql),
    db.query<Row>(options.rightSql),
  ]);

  const byKey = new Map<string, Array<{ ts: number; row: Row }>>();
  for (const r of rightRes.rows) {
    const k = String(readCol(r, options.onKey) ?? '');
    const ts = Number(readCol(r, options.rightTimeColumn) ?? NaN);
    if (Number.isNaN(ts)) continue;
    let bucket = byKey.get(k);
    if (!bucket) {
      bucket = [];
      byKey.set(k, bucket);
    }
    bucket.push({ ts, row: r });
  }
  for (const bucket of byKey.values()) {
    bucket.sort((a, b) => a.ts - b.ts);
  }

  const out: Row[] = [];
  for (const lRow of leftRes.rows) {
    const k = String(readCol(lRow, options.onKey) ?? '');
    const lTs = Number(readCol(lRow, options.leftTimeColumn) ?? NaN);
    const bucket = byKey.get(k);
    let matched: Row | null = null;

    if (bucket && bucket.length > 0 && !Number.isNaN(lTs)) {
      let lo = 0;
      let hi = bucket.length - 1;
      if (dir === 'backward') {
        let bestIdx = -1;
        while (lo <= hi) {
          const mid = (lo + hi) >>> 1;
          if (bucket[mid]!.ts <= lTs) {
            bestIdx = mid;
            lo = mid + 1;
          } else {
            hi = mid - 1;
          }
        }
        if (bestIdx >= 0) {
          const cand = bucket[bestIdx]!;
          if (options.tolerance === undefined || lTs - cand.ts <= options.tolerance) {
            matched = cand.row;
          }
        }
      } else {
        let bestIdx = -1;
        while (lo <= hi) {
          const mid = (lo + hi) >>> 1;
          if (bucket[mid]!.ts >= lTs) {
            bestIdx = mid;
            hi = mid - 1;
          } else {
            lo = mid + 1;
          }
        }
        if (bestIdx >= 0) {
          const cand = bucket[bestIdx]!;
          if (options.tolerance === undefined || cand.ts - lTs <= options.tolerance) {
            matched = cand.row;
          }
        }
      }
    }

    const combined: Record<string, unknown> = { ...lRow };
    if (matched) {
      for (const [rk, rv] of Object.entries(matched)) {
        if (rk in combined) combined[`${rightPrefix}${rk}`] = rv;
        else combined[rk] = rv;
      }
    }
    out.push(combined);
  }

  return out;
}

/**
 * Execute a DuckDB-style `POSITIONAL JOIN` zipping rows by 0-based row offset (`M37 Item 2`).
 */
export async function executePositionalJoin(
  db: Pick<RoaringDatabaseExecutor, 'query'>,
  leftSql: string,
  rightSql: string,
  options?: { rightPrefix?: string },
): Promise<Row[]> {
  const rightPrefix = options?.rightPrefix ?? 'RIGHT_';
  const [lRes, rRes] = await Promise.all([db.query<Row>(leftSql), db.query<Row>(rightSql)]);
  const maxLen = Math.max(lRes.rows.length, rRes.rows.length);
  const lCols = lRes.fields.map((f) => f.name);
  const rCols = rRes.fields.map((f) => f.name);

  const out: Row[] = [];
  for (let i = 0; i < maxLen; i++) {
    const lr = lRes.rows[i];
    const rr = rRes.rows[i];
    const row: Record<string, unknown> = {};
    for (const c of lCols) row[c] = lr ? (lr[c] ?? null) : null;
    for (const c of rCols) {
      const targetKey = c in row ? `${rightPrefix}${c}` : c;
      row[targetKey] = rr ? (rr[c] ?? null) : null;
    }
    out.push(row);
  }
  return out;
}
