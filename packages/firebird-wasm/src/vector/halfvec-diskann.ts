/**
 * vector/halfvec-diskann.ts – `pgvector` IEEE-754 16-bit `HALFVEC` (`float16`),
 * Matryoshka (`MRL`) Two-Pass Funnel Search & `Vamana` Filtered-DiskANN Graph Index
 * (`FB_DISKANN_INDEX$`) (`M37 Item 4`).
 */

import type { QueryParams, QueryResult, Row } from '../types';

export const DEFAULT_DISKANN_META_TABLE = 'FB_DISKANN_INDEX$';
export const DEFAULT_DISKANN_NODES_TABLE = 'FB_DISKANN_NODES$';

const f32Scratch = new Float32Array(1);
const u32Scratch = new Uint32Array(f32Scratch.buffer);

/** Convert a JS number into IEEE-754 binary16 (`uint16`) bits (`M37 Item 4`). */
export function float32ToFloat16Bits(val: number): number {
  f32Scratch[0] = val;
  const x = u32Scratch[0]!;
  const sign = (x >>> 16) & 0x8000;
  const exp = (x >>> 23) & 0xff;
  const mant = x & 0x7fffff;

  if (exp === 0xff) {
    // Inf or NaN
    return sign | 0x7c00 | (mant ? 0x0200 : 0);
  }
  const newExp = exp - 127 + 15;
  if (newExp >= 31) {
    return sign | 0x7c00; // overflow -> +-Infinity
  }
  if (newExp <= 0) {
    if (newExp < -10) return sign; // underflow -> +-0
    const subMant = (mant | 0x800000) >>> (1 - newExp + 13);
    return sign | subMant;
  }
  return sign | (newExp << 10) | (mant >>> 13);
}

/** Convert IEEE-754 binary16 (`uint16`) bits back to a `float32` JS number (`M37 Item 4`). */
export function float16BitsToFloat32(bits: number): number {
  const sign = (bits & 0x8000) << 16;
  const exp = (bits >>> 10) & 0x1f;
  const mant = bits & 0x03ff;

  if (exp === 0) {
    if (mant === 0) {
      u32Scratch[0] = sign;
      return f32Scratch[0]!;
    }
    // Subnormal binary16
    let m = mant;
    let e = -14;
    while ((m & 0x0400) === 0) {
      m <<= 1;
      e--;
    }
    m &= 0x03ff;
    u32Scratch[0] = sign | ((e + 127) << 23) | (m << 13);
    return f32Scratch[0]!;
  }
  if (exp === 31) {
    u32Scratch[0] = sign | 0x7f800000 | (mant << 13);
    return f32Scratch[0]!;
  }
  u32Scratch[0] = sign | ((exp - 15 + 127) << 23) | (mant << 13);
  return f32Scratch[0]!;
}

/** Encode a dense vector into packed little-endian IEEE-754 `HALFVEC` (`2 * dim` bytes) (`M37 Item 4`). */
export function encodeHalfVec(vec: Float32Array | readonly number[]): Uint8Array {
  const buf = new ArrayBuffer(vec.length * 2);
  const dv = new DataView(buf);
  for (let i = 0; i < vec.length; i++) {
    dv.setUint16(i * 2, float32ToFloat16Bits(vec[i] ?? 0), true);
  }
  return new Uint8Array(buf);
}

/** Decode packed `HALFVEC` bytes into a `Float32Array` (`M37 Item 4`). */
export function decodeHalfVec(bytes: Uint8Array): Float32Array {
  const dim = Math.floor(bytes.byteLength / 2);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = new Float32Array(dim);
  for (let i = 0; i < dim; i++) {
    out[i] = float16BitsToFloat32(dv.getUint16(i * 2, true));
  }
  return out;
}

export function parseHalfVec(literal: string): Uint8Array {
  const trimmed = literal.trim();
  if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) {
    throw new Error(`Invalid halfvec literal: "${literal}"`);
  }
  const inner = trimmed.slice(1, -1).trim();
  if (!inner) return new Uint8Array(0);
  const nums = inner.split(',').map((s) => Number(s.trim()));
  return encodeHalfVec(nums);
}

export function formatHalfVec(bytes: Uint8Array): string {
  const f32 = decodeHalfVec(bytes);
  const parts = Array.from(f32, (v) => String(Number(v.toPrecision(5))));
  return `[${parts.join(',')}]`;
}

export function halfVecDotProduct(a: Uint8Array, b: Uint8Array): number {
  const dim = Math.min(Math.floor(a.byteLength / 2), Math.floor(b.byteLength / 2));
  const dvA = new DataView(a.buffer, a.byteOffset, a.byteLength);
  const dvB = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let sum = 0;
  for (let i = 0; i < dim; i++) {
    sum +=
      float16BitsToFloat32(dvA.getUint16(i * 2, true)) *
      float16BitsToFloat32(dvB.getUint16(i * 2, true));
  }
  return sum;
}

export function halfVecL2Distance(a: Uint8Array, b: Uint8Array): number {
  const dim = Math.min(Math.floor(a.byteLength / 2), Math.floor(b.byteLength / 2));
  const dvA = new DataView(a.buffer, a.byteOffset, a.byteLength);
  const dvB = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let sq = 0;
  for (let i = 0; i < dim; i++) {
    const d =
      float16BitsToFloat32(dvA.getUint16(i * 2, true)) -
      float16BitsToFloat32(dvB.getUint16(i * 2, true));
    sq += d * d;
  }
  return Math.sqrt(sq);
}

export function halfVecCosineDistance(a: Uint8Array, b: Uint8Array): number {
  const dim = Math.min(Math.floor(a.byteLength / 2), Math.floor(b.byteLength / 2));
  const dvA = new DataView(a.buffer, a.byteOffset, a.byteLength);
  const dvB = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < dim; i++) {
    const va = float16BitsToFloat32(dvA.getUint16(i * 2, true));
    const vb = float16BitsToFloat32(dvB.getUint16(i * 2, true));
    dot += va * vb;
    na += va * va;
    nb += vb * vb;
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom === 0 ? 1 : 1 - dot / denom;
}

function prefixCosineDistance(
  a: Float32Array,
  b: Float32Array,
  dims: number,
): number {
  const len = Math.min(dims, a.length, b.length);
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < len; i++) {
    const va = a[i]!;
    const vb = b[i]!;
    dot += va * vb;
    na += va * va;
    nb += vb * vb;
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom === 0 ? 1 : 1 - dot / denom;
}

export interface MatryoshkaSearchHit {
  readonly id: string | number;
  readonly distance: number;
  readonly coarseDistance: number;
}

export interface MatryoshkaIndexHandle {
  readonly size: number;
  readonly shortlistDims: number;
  readonly fullDims: number;
  upsert(id: string | number, vector: Float32Array | readonly number[]): void;
  remove(id: string | number): boolean;
  search(
    query: Float32Array | readonly number[],
    options?: { k?: number; oversampleFactor?: number; shortlistDims?: number },
  ): MatryoshkaSearchHit[];
}

/**
 * Two-pass Matryoshka Representation Learning (`MRL`) funnel index storing `HALFVEC` embeddings,
 * shortlisting on `shortlistDims` prefix slices and reranking at `fullDims` (`M37 Item 4`).
 */
export function createMatryoshkaIndex(options: {
  fullDims: number;
  shortlistDims?: number;
}): MatryoshkaIndexHandle {
  const fullDims = options.fullDims;
  const defaultShortDims = Math.max(
    2,
    Math.min(fullDims, options.shortlistDims ?? Math.max(4, Math.floor(fullDims / 4))),
  );
  const store = new Map<string | number, Uint8Array>();

  return {
    get size() {
      return store.size;
    },
    shortlistDims: defaultShortDims,
    fullDims,

    upsert(id, vector) {
      store.set(id, encodeHalfVec(vector));
    },

    remove(id) {
      return store.delete(id);
    },

    search(query, sOpts = {}) {
      const k = Math.max(1, sOpts.k ?? 10);
      const factor = Math.max(1, sOpts.oversampleFactor ?? 4);
      const shortDims = Math.min(fullDims, sOpts.shortlistDims ?? defaultShortDims);
      const qArr = query instanceof Float32Array ? query : new Float32Array(query);

      // Pass 1: fast prefix slice scan over leading `shortDims`
      const coarse: Array<{ id: string | number; coarseDist: number; fullVec: Float32Array }> = [];
      for (const [id, hv] of store.entries()) {
        const fullVec = decodeHalfVec(hv);
        coarse.push({
          id,
          coarseDist: prefixCosineDistance(qArr, fullVec, shortDims),
          fullVec,
        });
      }
      coarse.sort((a, b) => a.coarseDist - b.coarseDist);
      const shortlisted = coarse.slice(0, Math.min(coarse.length, k * factor));

      // Pass 2: exact full-dimensionality rerank
      const reranked: MatryoshkaSearchHit[] = shortlisted.map((c) => ({
        id: c.id,
        coarseDistance: c.coarseDist,
        distance: prefixCosineDistance(qArr, c.fullVec, fullDims),
      }));
      reranked.sort((a, b) => a.distance - b.distance);
      return reranked.slice(0, k);
    },
  };
}

export interface DiskAnnDatabaseExecutor {
  query<T extends Row = Row>(sql: string, params?: QueryParams): Promise<QueryResult<T>>;
  execute?(sql: string, params?: QueryParams): Promise<{ affectedRows: number }>;
  exec?(sql: string, params?: QueryParams): Promise<unknown>;
}

export interface PersistedDiskAnnSummary {
  readonly name: string;
  readonly dimensions: number;
  readonly maxDegree: number;
  readonly alpha: number;
  readonly nodeCount: number;
  readonly updatedAt: string;
}

export interface DiskAnnSearchHit {
  readonly id: string;
  readonly distance: number;
  readonly labels: Readonly<Record<string, string | number | boolean>>;
}

export interface DiskAnnIndexHandle {
  readonly name: string;
  readonly size: number;
  readonly maxDegree: number;
  readonly alpha: number;
  upsert(
    id: string | number,
    vector: Float32Array | readonly number[],
    labels?: Record<string, string | number | boolean>,
  ): Promise<void>;
  search(
    query: Float32Array | readonly number[],
    options?: {
      k?: number;
      searchListSize?: number;
      filter?: Readonly<Record<string, string | number | boolean>>;
    },
  ): DiskAnnSearchHit[];
}

interface VamanaNode {
  readonly id: string;
  vec: Float32Array;
  halfBytes: Uint8Array;
  labels: Record<string, string | number | boolean>;
  neighbors: Set<string>;
}

function l2DistSq(a: Float32Array, b: Float32Array): number {
  const len = Math.min(a.length, b.length);
  let sq = 0;
  for (let i = 0; i < len; i++) {
    const d = a[i]! - b[i]!;
    sq += d * d;
  }
  return sq;
}

function matchesLabelFilter(
  nodeLabels: Record<string, string | number | boolean>,
  filter?: Readonly<Record<string, string | number | boolean>>,
): boolean {
  if (!filter) return true;
  for (const [k, v] of Object.entries(filter)) {
    if (nodeLabels[k] !== v) return false;
  }
  return true;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.byteLength; i++) out += bytes[i]!.toString(16).padStart(2, '0');
  return out;
}

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.byteLength; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function readCol(row: Record<string, unknown>, col: string): unknown {
  if (col in row) return row[col];
  const u = col.toUpperCase();
  if (u in row) return row[u];
  return row[col.toLowerCase()];
}

async function execDaSql(
  db: DiskAnnDatabaseExecutor,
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

export async function fetchPersistedDiskAnnIndexes(
  db: Pick<DiskAnnDatabaseExecutor, 'query'>,
  metaTable = DEFAULT_DISKANN_META_TABLE,
): Promise<PersistedDiskAnnSummary[]> {
  const chk = await db.query<Record<string, unknown>>(
    'SELECT COUNT(*) AS CNT FROM RDB$RELATIONS WHERE TRIM(RDB$RELATION_NAME) = ?',
    [metaTable],
  );
  if (Number(readCol(chk.rows[0] ?? {}, 'CNT') ?? 0) === 0) return [];

  const res = await db.query<Record<string, unknown>>(
    `SELECT "INDEX_NAME", "DIMENSIONS", "MAX_DEGREE", "ALPHA_VAL", "NODE_COUNT", "UPDATED_AT"
     FROM "${metaTable}" ORDER BY "INDEX_NAME"`,
  );
  return res.rows.map((r) => ({
    name: String(readCol(r, 'INDEX_NAME') ?? ''),
    dimensions: Number(readCol(r, 'DIMENSIONS') ?? 0),
    maxDegree: Number(readCol(r, 'MAX_DEGREE') ?? 16),
    alpha: Number(readCol(r, 'ALPHA_VAL') ?? 1.2),
    nodeCount: Number(readCol(r, 'NODE_COUNT') ?? 0),
    updatedAt: String(readCol(r, 'UPDATED_AT') ?? ''),
  }));
}

/**
 * Create a `Vamana` (`alpha`-RNG robust-pruned) Filtered-DiskANN graph index persisted
 * in `FB_DISKANN_INDEX$` (`M37 Item 4`).
 */
export async function createDiskAnnIndex(
  db: DiskAnnDatabaseExecutor,
  options: {
    name: string;
    dimensions: number;
    maxDegree?: number;
    alpha?: number;
    searchListSize?: number;
    metaTable?: string;
    nodesTable?: string;
  },
): Promise<DiskAnnIndexHandle> {
  const metaTable = options.metaTable ?? DEFAULT_DISKANN_META_TABLE;
  const nodesTable = options.nodesTable ?? DEFAULT_DISKANN_NODES_TABLE;
  const maxDegree = Math.max(4, options.maxDegree ?? 16);
  const alpha = Math.max(1.0, options.alpha ?? 1.2);
  const defaultL = Math.max(maxDegree, options.searchListSize ?? 32);

  const mChk = await db.query<Record<string, unknown>>(
    'SELECT COUNT(*) AS CNT FROM RDB$RELATIONS WHERE TRIM(RDB$RELATION_NAME) = ?',
    [metaTable],
  );
  if (Number(readCol(mChk.rows[0] ?? {}, 'CNT') ?? 0) === 0) {
    await execDaSql(
      db,
      `CREATE TABLE "${metaTable}" (
        "INDEX_NAME" VARCHAR(128) NOT NULL PRIMARY KEY,
        "DIMENSIONS" INTEGER NOT NULL,
        "MAX_DEGREE" INTEGER NOT NULL,
        "ALPHA_VAL" DOUBLE PRECISION NOT NULL,
        "NODE_COUNT" INTEGER DEFAULT 0 NOT NULL,
        "UPDATED_AT" VARCHAR(40) NOT NULL
      )`,
    );
  }

  const nChk = await db.query<Record<string, unknown>>(
    'SELECT COUNT(*) AS CNT FROM RDB$RELATIONS WHERE TRIM(RDB$RELATION_NAME) = ?',
    [nodesTable],
  );
  if (Number(readCol(nChk.rows[0] ?? {}, 'CNT') ?? 0) === 0) {
    await execDaSql(
      db,
      `CREATE TABLE "${nodesTable}" (
        "INDEX_NAME" VARCHAR(128) NOT NULL,
        "DOC_ID" VARCHAR(128) NOT NULL,
        "HALFVEC_HEX" BLOB SUB_TYPE TEXT NOT NULL,
        "LABELS_JSON" VARCHAR(1024) NOT NULL,
        "NEIGHBORS_JSON" BLOB SUB_TYPE TEXT NOT NULL,
        PRIMARY KEY ("INDEX_NAME", "DOC_ID")
      )`,
    );
  }

  const nodes = new Map<string, VamanaNode>();
  const labelMedoids = new Map<string, string>();
  let globalMedoid: string | null = null;

  // Rehydrate persisted Vamana graph if present
  const existing = await db.query<Record<string, unknown>>(
    `SELECT * FROM "${nodesTable}" WHERE "INDEX_NAME" = ?`,
    [options.name],
  );
  for (const r of existing.rows) {
    const id = String(readCol(r, 'DOC_ID') ?? '');
    const halfBytes = hexToBytes(String(readCol(r, 'HALFVEC_HEX') ?? ''));
    const vec = decodeHalfVec(halfBytes);
    const labels = JSON.parse(String(readCol(r, 'LABELS_JSON') ?? '{}')) as Record<
      string,
      string | number | boolean
    >;
    const nbrs = JSON.parse(String(readCol(r, 'NEIGHBORS_JSON') ?? '[]')) as string[];
    nodes.set(id, { id, vec, halfBytes, labels, neighbors: new Set(nbrs) });
    if (!globalMedoid) globalMedoid = id;
    for (const [lk, lv] of Object.entries(labels)) {
      const tag = `${lk}=${String(lv)}`;
      if (!labelMedoids.has(tag)) labelMedoids.set(tag, id);
    }
  }

  const syncMeta = async () => {
    await execDaSql(
      db,
      `UPDATE OR INSERT INTO "${metaTable}"
         ("INDEX_NAME", "DIMENSIONS", "MAX_DEGREE", "ALPHA_VAL", "NODE_COUNT", "UPDATED_AT")
       VALUES (?, ?, ?, ?, ?, ?)
       MATCHING ("INDEX_NAME")`,
      [options.name, options.dimensions, maxDegree, alpha, nodes.size, new Date().toISOString()],
    );
  };
  await syncMeta();

  const saveNode = async (n: VamanaNode) => {
    await execDaSql(
      db,
      `UPDATE OR INSERT INTO "${nodesTable}"
         ("INDEX_NAME", "DOC_ID", "HALFVEC_HEX", "LABELS_JSON", "NEIGHBORS_JSON")
       VALUES (?, ?, ?, ?, ?)
       MATCHING ("INDEX_NAME", "DOC_ID")`,
      [
        options.name,
        n.id,
        bytesToHex(n.halfBytes),
        JSON.stringify(n.labels),
        JSON.stringify([...n.neighbors]),
      ],
    );
  };

  /** Vamana `alpha`-RNG `RobustPrune` diversity neighbor selection. */
  const robustPrune = (pNode: VamanaNode, candidateIds: Iterable<string>): Set<string> => {
    const cands: Array<{ id: string; distSq: number }> = [];
    const seen = new Set<string>([pNode.id]);
    for (const cid of candidateIds) {
      if (seen.has(cid)) continue;
      const cNode = nodes.get(cid);
      if (!cNode) continue;
      seen.add(cid);
      cands.push({ id: cid, distSq: l2DistSq(pNode.vec, cNode.vec) });
    }
    cands.sort((a, b) => a.distSq - b.distSq);

    const alphaSq = alpha * alpha;
    const selected = new Set<string>();

    while (cands.length > 0 && selected.size < maxDegree) {
      const pStar = cands.shift()!;
      selected.add(pStar.id);
      const pStarNode = nodes.get(pStar.id)!;

      for (let i = cands.length - 1; i >= 0; i--) {
        const other = cands[i]!;
        const otherNode = nodes.get(other.id)!;
        const dStarOtherSq = l2DistSq(pStarNode.vec, otherNode.vec);
        // Keep `other` if it shares a filter label with `pNode` not covered yet, else apply alpha-RNG rule
        const sharesLabel = Object.entries(pNode.labels).some(
          ([k, v]) => otherNode.labels[k] === v && pStarNode.labels[k] !== v,
        );
        if (!sharesLabel && alphaSq * dStarOtherSq <= other.distSq) {
          cands.splice(i, 1);
        }
      }
    }
    return selected;
  };

  /** Filtered-DiskANN greedy beam search returning `{ visitedIds, matchingSorted }`. */
  const greedyBeamSearch = (
    queryVec: Float32Array,
    listSize: number,
    filter?: Readonly<Record<string, string | number | boolean>>,
  ): { visited: string[]; results: Array<{ node: VamanaNode; distSq: number }> } => {
    if (nodes.size === 0) return { visited: [], results: [] };

    const seeds = new Set<string>();
    if (globalMedoid && nodes.has(globalMedoid)) seeds.add(globalMedoid);
    if (filter) {
      for (const [fk, fv] of Object.entries(filter)) {
        const lm = labelMedoids.get(`${fk}=${String(fv)}`);
        if (lm && nodes.has(lm)) seeds.add(lm);
      }
      // Ensure at least one matching entry point if medoid map missed multi-key combination
      for (const [id, n] of nodes.entries()) {
        if (matchesLabelFilter(n.labels, filter)) {
          seeds.add(id);
          if (seeds.size >= 4) break;
        }
      }
    }

    const visitedSet = new Set<string>();
    const frontier: Array<{ id: string; distSq: number; expanded: boolean }> = [];

    for (const sid of seeds) {
      const sn = nodes.get(sid);
      if (!sn) continue;
      frontier.push({ id: sid, distSq: l2DistSq(queryVec, sn.vec), expanded: false });
    }

    for (let step = 0; step < nodes.size + 1; step++) {
      frontier.sort((a, b) => a.distSq - b.distSq);
      if (frontier.length > listSize * 2) frontier.length = listSize * 2;
      const next = frontier.find((f) => !f.expanded);
      if (!next) break;
      next.expanded = true;
      visitedSet.add(next.id);

      const curNode = nodes.get(next.id);
      if (!curNode) continue;
      for (const nbrId of curNode.neighbors) {
        if (visitedSet.has(nbrId) || frontier.some((f) => f.id === nbrId)) continue;
        const nbrNode = nodes.get(nbrId);
        if (!nbrNode) continue;
        // Traverse matching nodes eagerly and non-matching bridge nodes within beam budget
        if (!filter || matchesLabelFilter(nbrNode.labels, filter) || frontier.length < listSize) {
          frontier.push({
            id: nbrId,
            distSq: l2DistSq(queryVec, nbrNode.vec),
            expanded: false,
          });
        }
      }
    }

    const matching: Array<{ node: VamanaNode; distSq: number }> = [];
    for (const id of visitedSet) {
      const n = nodes.get(id)!;
      if (matchesLabelFilter(n.labels, filter)) {
        matching.push({ node: n, distSq: l2DistSq(queryVec, n.vec) });
      }
    }
    matching.sort((a, b) => a.distSq - b.distSq);
    return { visited: [...visitedSet], results: matching };
  };

  return {
    name: options.name,
    maxDegree,
    alpha,
    get size() {
      return nodes.size;
    },

    async upsert(id, vector, labels = {}) {
      const docId = String(id);
      const halfBytes = encodeHalfVec(vector);
      const vec = decodeHalfVec(halfBytes);
      const node: VamanaNode = {
        id: docId,
        vec,
        halfBytes,
        labels: { ...labels },
        neighbors: new Set(),
      };

      const { visited } = greedyBeamSearch(vec, defaultL);
      nodes.set(docId, node);
      if (!globalMedoid) globalMedoid = docId;
      for (const [lk, lv] of Object.entries(labels)) {
        const tag = `${lk}=${String(lv)}`;
        if (!labelMedoids.has(tag)) labelMedoids.set(tag, docId);
      }

      if (visited.length > 0) {
        node.neighbors = robustPrune(node, visited);
        for (const nbrId of node.neighbors) {
          const nbr = nodes.get(nbrId);
          if (!nbr) continue;
          nbr.neighbors.add(docId);
          if (nbr.neighbors.size > maxDegree) {
            nbr.neighbors = robustPrune(nbr, nbr.neighbors);
          }
          await saveNode(nbr);
        }
      }

      await saveNode(node);
      await syncMeta();
    },

    search(query, sOpts = {}) {
      const k = Math.max(1, sOpts.k ?? 10);
      const listSize = Math.max(k * 2, sOpts.searchListSize ?? defaultL);
      const qVec = decodeHalfVec(encodeHalfVec(query));
      const { results } = greedyBeamSearch(qVec, listSize, sOpts.filter);
      return results.slice(0, k).map((r) => ({
        id: r.node.id,
        distance: Math.sqrt(r.distSq),
        labels: r.node.labels,
      }));
    },
  };
}
