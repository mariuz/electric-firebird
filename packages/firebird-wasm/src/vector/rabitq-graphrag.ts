/**
 * rabitq-graphrag.ts – `pgvector` Binary Quantization (`BITVEC`) + SIGMOD 2024
 * `RaBitQ` (`32x` Compression with Corrective Norm/Angle Estimators & Two-Stage
 * Rescoring) & Modularity-Based Louvain `GraphRAG` Community Summarization
 * (`M38 Item 4`).
 */

import type { QueryParams, QueryResult, Row } from '../types';
import { encodeHalfVec, decodeHalfVec } from './halfvec-diskann';
import { cosineDistance, decodeVector, l2Distance, type VectorInput } from './index';

export const DEFAULT_RABITQ_INDEX_TABLE = 'FB_RABITQ_INDEX$';
export const DEFAULT_GRAPH_COMMUNITIES_TABLE = 'FB_GRAPH_COMMUNITIES$';

export interface RaBitQDatabaseExecutor {
  query<T extends Row = Row>(sql: string, params?: QueryParams): Promise<QueryResult<T>>;
  execute?(sql: string, params?: QueryParams): Promise<{ affectedRows: number }>;
  exec?(sql: string, params?: QueryParams): Promise<unknown>;
}

async function runExec(
  db: RaBitQDatabaseExecutor,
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

const POPCOUNT_LUT = (() => {
  const lut = new Uint8Array(256);
  for (let i = 0; i < 256; i++) {
    let v = i;
    let c = 0;
    while (v !== 0) {
      v &= v - 1;
      c += 1;
    }
    lut[i] = c;
  }
  return lut;
})();

function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes).toString('base64');
  }
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

function base64ToBytes(b64: string): Uint8Array {
  if (typeof Buffer !== 'undefined') {
    return new Uint8Array(Buffer.from(b64, 'base64'));
  }
  const raw = atob(b64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

// ============================================================================
// 1. pgvector-Compatible BITVEC Codec & Popcount Distances
// ============================================================================

const BITVEC_MAGIC = 0x42564543; // 'BVEC'

export interface DecodedBitVec {
  readonly dimensions: number;
  readonly packedBits: Uint8Array;
}

/**
 * Encode a numeric embedding (`bit = 1` iff `v[i] > 0`) or `'10110...'` bitstring
 * into a dimension-tagged `BVEC` binary buffer (`8`-byte header + `ceil(D/8)` bytes).
 */
export function encodeBitVec(input: VectorInput | string): Uint8Array {
  if (typeof input === 'string' && /^[01]+$/.test(input.trim())) {
    return parseBitVec(input.trim());
  }
  const f32 = decodeVector(input as VectorInput);
  const dims = f32.length;
  const payloadLen = Math.ceil(dims / 8);
  const out = new Uint8Array(8 + payloadLen);
  const view = new DataView(out.buffer);
  view.setUint32(0, BITVEC_MAGIC, false);
  view.setUint32(4, dims, true);
  for (let i = 0; i < dims; i++) {
    if (f32[i]! > 0) {
      out[8 + (i >>> 3)]! |= 1 << (i & 7);
    }
  }
  return out;
}

export function decodeBitVec(bytes: Uint8Array): DecodedBitVec {
  if (bytes.byteLength < 8) {
    throw new RangeError(`BITVEC buffer too short (${bytes.byteLength} bytes)`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, false) !== BITVEC_MAGIC) {
    throw new Error('Invalid BITVEC header magic');
  }
  const dimensions = view.getUint32(4, true);
  const expectedBytes = Math.ceil(dimensions / 8);
  if (bytes.byteLength !== 8 + expectedBytes) {
    throw new RangeError(
      `BITVEC payload mismatch: expected ${expectedBytes} bytes for ${dimensions} bits`,
    );
  }
  return {
    dimensions,
    packedBits: bytes.slice(8),
  };
}

export function parseBitVec(bitString: string): Uint8Array {
  const clean = bitString.trim();
  if (!/^[01]+$/.test(clean)) {
    throw new Error(`Invalid bitstring literal: "${bitString}"`);
  }
  const dims = clean.length;
  const payloadLen = Math.ceil(dims / 8);
  const out = new Uint8Array(8 + payloadLen);
  const view = new DataView(out.buffer);
  view.setUint32(0, BITVEC_MAGIC, false);
  view.setUint32(4, dims, true);
  for (let i = 0; i < dims; i++) {
    if (clean.charCodeAt(i) === 49) {
      out[8 + (i >>> 3)]! |= 1 << (i & 7);
    }
  }
  return out;
}

export function formatBitVec(bytes: Uint8Array): string {
  const { dimensions, packedBits } = decodeBitVec(bytes);
  let out = '';
  for (let i = 0; i < dimensions; i++) {
    const bit = (packedBits[i >>> 3]! >>> (i & 7)) & 1;
    out += bit === 1 ? '1' : '0';
  }
  return out;
}

export function bitVecHammingDistance(a: Uint8Array, b: Uint8Array): number {
  const da = decodeBitVec(a);
  const db = decodeBitVec(b);
  if (da.dimensions !== db.dimensions) {
    throw new RangeError(`BITVEC dimension mismatch: ${da.dimensions} vs ${db.dimensions}`);
  }
  let dist = 0;
  for (let i = 0; i < da.packedBits.length; i++) {
    dist += POPCOUNT_LUT[da.packedBits[i]! ^ db.packedBits[i]!]!;
  }
  return dist;
}

export function bitVecJaccardDistance(a: Uint8Array, b: Uint8Array): number {
  const da = decodeBitVec(a);
  const db = decodeBitVec(b);
  if (da.dimensions !== db.dimensions) {
    throw new RangeError(`BITVEC dimension mismatch: ${da.dimensions} vs ${db.dimensions}`);
  }
  let inter = 0;
  let union = 0;
  for (let i = 0; i < da.packedBits.length; i++) {
    const ba = da.packedBits[i]!;
    const bb = db.packedBits[i]!;
    inter += POPCOUNT_LUT[ba & bb]!;
    union += POPCOUNT_LUT[ba | bb]!;
  }
  if (union === 0) return 0;
  return 1 - inter / union;
}

// ============================================================================
// 2. SIGMOD 2024 RaBitQ Randomized 1-Bit Quantizer & Asymmetric Rescorer
// ============================================================================

/**
 * Deterministic Fast Orthogonal Randomized Hadamard / Givens Rotation (`O(D log D)`).
 * Preserves Euclidean norms & inner products (`||P x||_2 == ||x||_2`, `<P x, P y> == <x, y>`)
 * while spreading coordinate energy across all dimensions!
 */
function createOrthogonalRotator(dimensions: number, seed = 0x52414251) {
  let state = seed >>> 0;
  const nextRand = (): number => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x100000000;
  };

  // 3 rounds of random Rademacher sign flips + pairwise Givens rotations
  const rounds: Array<{
    signs: Int8Array;
    pairs: Array<[number, number, number, number]>;
  }> = [];

  for (let r = 0; r < 3; r++) {
    const signs = new Int8Array(dimensions);
    for (let i = 0; i < dimensions; i++) {
      signs[i] = nextRand() < 0.5 ? -1 : 1;
    }
    // Fisher-Yates permutation to pair coordinates for orthogonal 2x2 Givens blocks
    const perm = Array.from({ length: dimensions }, (_, idx) => idx);
    for (let i = dimensions - 1; i > 0; i--) {
      const j = Math.floor(nextRand() * (i + 1));
      const tmp = perm[i]!;
      perm[i] = perm[j]!;
      perm[j] = tmp;
    }
    const pairs: Array<[number, number, number, number]> = [];
    for (let i = 0; i + 1 < dimensions; i += 2) {
      const theta = nextRand() * Math.PI * 2;
      pairs.push([perm[i]!, perm[i + 1]!, Math.cos(theta), Math.sin(theta)]);
    }
    rounds.push({ signs, pairs });
  }

  return function rotate(vec: Float32Array): Float32Array {
    const out = new Float32Array(vec);
    for (const round of rounds) {
      for (let i = 0; i < dimensions; i++) {
        out[i] *= round.signs[i]!;
      }
      for (const [i, j, c, s] of round.pairs) {
        const xi = out[i]!;
        const xj = out[j]!;
        out[i] = c * xi - s * xj;
        out[j] = s * xi + c * xj;
      }
    }
    return out;
  };
}

export interface RaBitQSearchHit {
  readonly id: string | number;
  readonly distance: number;
  readonly estimatedDistance: number;
  readonly metadata?: Record<string, unknown>;
}

export interface RaBitQIndexHandle {
  readonly indexName: string;
  readonly dimensions: number;
  readonly compressionRatio: number;
  addBatch(
    items: ReadonlyArray<{
      readonly id: string | number;
      readonly vector: VectorInput;
      readonly metadata?: Record<string, unknown>;
    }>,
  ): Promise<number>;
  search(
    query: VectorInput,
    options?: {
      readonly k?: number;
      readonly metric?: 'l2' | 'cosine';
      readonly oversampleFactor?: number;
      readonly rescore?: boolean;
    },
  ): Promise<RaBitQSearchHit[]>;
  count(): Promise<number>;
}

interface RaBitQEntry {
  id: string | number;
  packedBits: Uint8Array;
  residualNorm: number;
  correctiveDot: number;
  halfVecBytes: Uint8Array | null;
  metadata?: Record<string, unknown>;
}

export async function createRaBitQIndex(
  db: RaBitQDatabaseExecutor,
  options: {
    readonly name: string;
    readonly dimensions: number;
    readonly seed?: number;
    readonly storeHalfVecForRescore?: boolean;
    readonly indexTable?: string;
  },
): Promise<RaBitQIndexHandle> {
  const indexName = assertIdent(options.name, 'RaBitQ index');
  const dimensions = options.dimensions;
  if (dimensions <= 0) throw new RangeError('dimensions must be >= 1');
  const seed = options.seed ?? 0x52414251;
  const storeHalfVec = options.storeHalfVecForRescore ?? true;
  const indexTable = assertIdent(options.indexTable ?? DEFAULT_RABITQ_INDEX_TABLE, 'index table');

  const rotate = createOrthogonalRotator(dimensions, seed);
  const invSqrtD = 1 / Math.sqrt(dimensions);
  const byteLen = Math.ceil(dimensions / 8);

  const check = await db.query<{ CNT: number }>(
    `SELECT COUNT(*) AS CNT FROM RDB$RELATIONS WHERE TRIM(RDB$RELATION_NAME) = ?`,
    [indexTable],
  );
  if (Number(check.rows[0]?.CNT ?? 0) === 0) {
    await runExec(
      db,
      `CREATE TABLE ${indexTable} (
        INDEX_NAME VARCHAR(64) NOT NULL,
        ITEM_ID VARCHAR(128) NOT NULL,
        DIMS INTEGER NOT NULL,
        CENTROID_B64 BLOB SUB_TYPE TEXT NOT NULL,
        BITS_B64 VARCHAR(4096) NOT NULL,
        RESIDUAL_NORM DOUBLE PRECISION NOT NULL,
        CORRECTIVE_DOT DOUBLE PRECISION NOT NULL,
        HALFVEC_B64 BLOB SUB_TYPE TEXT,
        META_JSON BLOB SUB_TYPE TEXT,
        PRIMARY KEY (INDEX_NAME, ITEM_ID)
      )`,
    );
  }

  let centroid: Float32Array = new Float32Array(dimensions);
  const entries = new Map<string, RaBitQEntry>();

  // Hydrate existing persisted entries if reopening an existing index
  const persisted = await db.query<{
    ITEM_ID: string;
    CENTROID_B64: string;
    BITS_B64: string;
    RESIDUAL_NORM: number;
    CORRECTIVE_DOT: number;
    HALFVEC_B64: string | null;
    META_JSON: string | null;
  }>(
    `SELECT ITEM_ID, CENTROID_B64, BITS_B64, RESIDUAL_NORM, CORRECTIVE_DOT, HALFVEC_B64, META_JSON
     FROM ${indexTable} WHERE INDEX_NAME = ?`,
    [indexName],
  );
  for (const r of persisted.rows) {
    if (r.CENTROID_B64) {
      centroid = decodeHalfVec(base64ToBytes(String(r.CENTROID_B64)));
    }
    const rawId = String(r.ITEM_ID);
    const parsedId = /^-?\d+$/.test(rawId) ? Number(rawId) : rawId;
    entries.set(rawId, {
      id: parsedId,
      packedBits: base64ToBytes(String(r.BITS_B64)),
      residualNorm: Number(r.RESIDUAL_NORM),
      correctiveDot: Number(r.CORRECTIVE_DOT),
      halfVecBytes: r.HALFVEC_B64 ? base64ToBytes(String(r.HALFVEC_B64)) : null,
      metadata: r.META_JSON ? (JSON.parse(String(r.META_JSON)) as Record<string, unknown>) : undefined,
    });
  }

  function quantizeOne(f32: Float32Array, curCentroid: Float32Array): {
    packedBits: Uint8Array;
    residualNorm: number;
    correctiveDot: number;
  } {
    const residual = new Float32Array(dimensions);
    let norm2 = 0;
    for (let i = 0; i < dimensions; i++) {
      const d = f32[i]! - curCentroid[i]!;
      residual[i] = d;
      norm2 += d * d;
    }
    const residualNorm = Math.sqrt(norm2);
    const packedBits = new Uint8Array(byteLen);
    if (residualNorm < 1e-12) {
      return { packedBits, residualNorm: 0, correctiveDot: 1 };
    }

    const rotated = rotate(residual);
    let sumAbsUnit = 0;
    for (let i = 0; i < dimensions; i++) {
      const u = rotated[i]! / residualNorm;
      sumAbsUnit += Math.abs(u);
      if (u >= 0) {
        packedBits[i >>> 3]! |= 1 << (i & 7);
      }
    }
    // <o_bar, u> = (1 / sqrt(D)) * sum_i |u_i|
    const correctiveDot = Math.max(1e-6, invSqrtD * sumAbsUnit);
    return { packedBits, residualNorm, correctiveDot };
  }

  return {
    indexName,
    dimensions,
    compressionRatio: (dimensions * 4) / Math.max(1, byteLen),

    async addBatch(items) {
      if (items.length === 0) return 0;

      // If index was empty, initialize centroid to mean of first batch (SIGMOD 2024 RaBitQ centering)
      if (entries.size === 0) {
        const mean = new Float32Array(dimensions);
        for (const it of items) {
          const v = decodeVector(it.vector);
          if (v.length !== dimensions) {
            throw new RangeError(`Expected ${dimensions} dims, got ${v.length}`);
          }
          for (let d = 0; d < dimensions; d++) mean[d] += v[d]!;
        }
        for (let d = 0; d < dimensions; d++) mean[d] /= items.length;
        centroid = mean;
      }

      const centroidB64 = bytesToBase64(encodeHalfVec(centroid));

      for (const it of items) {
        const v = decodeVector(it.vector);
        if (v.length !== dimensions) {
          throw new RangeError(`Expected ${dimensions} dims, got ${v.length}`);
        }
        const q = quantizeOne(v, centroid);
        const hvBytes = storeHalfVec ? encodeHalfVec(v) : null;
        const key = String(it.id);
        entries.set(key, {
          id: it.id,
          packedBits: q.packedBits,
          residualNorm: q.residualNorm,
          correctiveDot: q.correctiveDot,
          halfVecBytes: hvBytes,
          metadata: it.metadata,
        });

        await runExec(
          db,
          `UPDATE OR INSERT INTO ${indexTable}
            (INDEX_NAME, ITEM_ID, DIMS, CENTROID_B64, BITS_B64, RESIDUAL_NORM, CORRECTIVE_DOT, HALFVEC_B64, META_JSON)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           MATCHING (INDEX_NAME, ITEM_ID)`,
          [
            indexName,
            key,
            dimensions,
            centroidB64,
            bytesToBase64(q.packedBits),
            q.residualNorm,
            q.correctiveDot,
            hvBytes ? bytesToBase64(hvBytes) : null,
            it.metadata ? JSON.stringify(it.metadata) : null,
          ],
        );
      }

      return items.length;
    },

    async search(queryInput, searchOpts = {}) {
      const k = Math.max(1, searchOpts.k ?? 5);
      const metric = searchOpts.metric ?? 'cosine';
      const oversample = Math.max(1, searchOpts.oversampleFactor ?? 4);
      const useRescore = searchOpts.rescore ?? storeHalfVec;

      const qVec = decodeVector(queryInput);
      if (qVec.length !== dimensions) {
        throw new RangeError(`Query dimension mismatch: expected ${dimensions}, got ${qVec.length}`);
      }

      const qResidual = new Float32Array(dimensions);
      let qResNorm2 = 0;
      for (let i = 0; i < dimensions; i++) {
        const d = qVec[i]! - centroid[i]!;
        qResidual[i] = d;
        qResNorm2 += d * d;
      }
      const qRotated = rotate(qResidual);

      // Stage 1: Asymmetric RaBitQ estimator over 1-bit codes (`<o_bar, q_r>`)
      const stage1: Array<{ entry: RaBitQEntry; estDist: number }> = [];
      for (const entry of entries.values()) {
        let signedSum = 0;
        const bits = entry.packedBits;
        for (let i = 0; i < dimensions; i++) {
          const sign = ((bits[i >>> 3]! >>> (i & 7)) & 1) === 1 ? 1 : -1;
          signedSum += sign * qRotated[i]!;
        }
        const oBarDotQr = invSqrtD * signedSum;
        const estResidualDot =
          entry.residualNorm === 0
            ? 0
            : entry.residualNorm * (oBarDotQr / entry.correctiveDot);
        const estSqL2 = Math.max(
          0,
          entry.residualNorm * entry.residualNorm + qResNorm2 - 2 * estResidualDot,
        );
        const estDist = Math.sqrt(estSqL2);
        stage1.push({ entry, estDist });
      }

      stage1.sort((a, b) => a.estDist - b.estDist);
      const pool = stage1.slice(0, Math.max(k, k * oversample));

      // Stage 2: Exact HALFVEC rescoring on oversampled shortlist if enabled
      const hits: RaBitQSearchHit[] = pool.map(({ entry, estDist }) => {
        let finalDist = estDist;
        if (useRescore && entry.halfVecBytes) {
          const approxVec = decodeHalfVec(entry.halfVecBytes);
          finalDist =
            metric === 'cosine' ? cosineDistance(qVec, approxVec) : l2Distance(qVec, approxVec);
        }
        return {
          id: entry.id,
          distance: finalDist,
          estimatedDistance: estDist,
          ...(entry.metadata ? { metadata: entry.metadata } : {}),
        };
      });

      hits.sort((a, b) => a.distance - b.distance);
      return hits.slice(0, k);
    },

    async count() {
      return entries.size;
    },
  };
}

// ============================================================================
// 3. GraphRAG Louvain Community Detection & Global/Local Search
// ============================================================================

export interface GraphRagEntityInput {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly embedding?: VectorInput;
}

export interface GraphRagEdgeInput {
  readonly source: string;
  readonly target: string;
  readonly relation: string;
  readonly weight?: number;
}

export interface GraphCommunityReport {
  readonly communityId: string;
  readonly title: string;
  readonly memberIds: readonly string[];
  readonly keyRelations: readonly string[];
  readonly summary: string;
  readonly modularityScore: number;
}

export interface GraphRagGlobalHit {
  readonly community: GraphCommunityReport;
  readonly score: number;
}

export interface GraphRagLocalHit {
  readonly entityId: string;
  readonly label: string;
  readonly description: string;
  readonly neighbors: readonly string[];
  readonly communityId: string | null;
  readonly communitySummary: string | null;
  readonly score: number;
}

export interface GraphRagEngineHandle {
  ingestGraph(
    entities: readonly GraphRagEntityInput[],
    edges: readonly GraphRagEdgeInput[],
  ): Promise<GraphCommunityReport[]>;
  listCommunities(): Promise<GraphCommunityReport[]>;
  globalSearch(
    query: { readonly text?: string; readonly embedding?: VectorInput },
    options?: { readonly topCommunities?: number },
  ): Promise<GraphRagGlobalHit[]>;
  localSearch(
    query: { readonly text?: string; readonly embedding?: VectorInput },
    options?: { readonly topEntities?: number },
  ): Promise<GraphRagLocalHit[]>;
}

function lexicalOverlapScore(queryText: string, docText: string): number {
  const qTokens = queryText
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 2);
  if (qTokens.length === 0) return 0;
  const dTokens = new Set(
    docText
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((t) => t.length >= 2),
  );
  let hits = 0;
  for (const t of qTokens) {
    if (dTokens.has(t)) hits += 1;
  }
  return hits / qTokens.length;
}

/**
 * Deterministic Modularity-Maximizing Louvain Phase-1 Clustering (`Q` optimization).
 */
function runLouvainClustering(
  nodeIds: readonly string[],
  edges: readonly GraphRagEdgeInput[],
): { assignments: Map<string, number>; modularity: number } {
  const n = nodeIds.length;
  const idxOf = new Map<string, number>();
  nodeIds.forEach((id, idx) => idxOf.set(id, idx));

  const adj: Array<Map<number, number>> = Array.from({ length: n }, () => new Map());
  const degree = new Float64Array(n);
  let twoM = 0;

  for (const e of edges) {
    const u = idxOf.get(e.source);
    const v = idxOf.get(e.target);
    if (u === undefined || v === undefined || u === v) continue;
    const w = Math.max(0.01, e.weight ?? 1);
    adj[u]!.set(v, (adj[u]!.get(v) ?? 0) + w);
    adj[v]!.set(u, (adj[v]!.get(u) ?? 0) + w);
    degree[u] += w;
    degree[v] += w;
    twoM += 2 * w;
  }

  const comm = new Int32Array(n);
  const sigmaTot = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    comm[i] = i;
    sigmaTot[i] = degree[i]!;
  }

  if (twoM > 0) {
    for (let pass = 0; pass < 12; pass++) {
      let moved = false;
      for (let i = 0; i < n; i++) {
        const curC = comm[i]!;
        const ki = degree[i]!;
        sigmaTot[curC] -= ki;

        const commWeights = new Map<number, number>();
        commWeights.set(curC, 0);
        for (const [nbr, w] of adj[i]!) {
          const cNbr = comm[nbr]!;
          commWeights.set(cNbr, (commWeights.get(cNbr) ?? 0) + w);
        }

        let bestC = curC;
        let bestGain = -Infinity;
        for (const [candC, kiIn] of commWeights) {
          const gain = kiIn - (sigmaTot[candC]! * ki) / twoM;
          if (gain > bestGain + 1e-12 || (Math.abs(gain - bestGain) <= 1e-12 && candC < bestC)) {
            bestGain = gain;
            bestC = candC;
          }
        }

        comm[i] = bestC;
        sigmaTot[bestC] += ki;
        if (bestC !== curC) moved = true;
      }
      if (!moved) break;
    }
  }

  let modularity = 0;
  if (twoM > 0) {
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < n; j++) {
        if (comm[i] !== comm[j]) continue;
        const aij = adj[i]!.get(j) ?? 0;
        modularity += aij - (degree[i]! * degree[j]!) / twoM;
      }
    }
    modularity /= twoM;
  }

  const assignments = new Map<string, number>();
  for (let i = 0; i < n; i++) {
    assignments.set(nodeIds[i]!, comm[i]!);
  }
  return { assignments, modularity };
}

export async function createGraphRagEngine(
  db: RaBitQDatabaseExecutor,
  options: {
    readonly communitiesTable?: string;
    readonly namespace?: string;
  } = {},
): Promise<GraphRagEngineHandle> {
  const commTable = assertIdent(
    options.communitiesTable ?? DEFAULT_GRAPH_COMMUNITIES_TABLE,
    'communities table',
  );
  const namespace = options.namespace ?? 'default';

  const check = await db.query<{ CNT: number }>(
    `SELECT COUNT(*) AS CNT FROM RDB$RELATIONS WHERE TRIM(RDB$RELATION_NAME) = ?`,
    [commTable],
  );
  if (Number(check.rows[0]?.CNT ?? 0) === 0) {
    await runExec(
      db,
      `CREATE TABLE ${commTable} (
        NAMESPACE VARCHAR(64) NOT NULL,
        COMMUNITY_ID VARCHAR(64) NOT NULL,
        TITLE VARCHAR(256) NOT NULL,
        MEMBERS_JSON BLOB SUB_TYPE TEXT NOT NULL,
        RELATIONS_JSON BLOB SUB_TYPE TEXT NOT NULL,
        SUMMARY_TEXT BLOB SUB_TYPE TEXT NOT NULL,
        CENTROID_B64 BLOB SUB_TYPE TEXT,
        MODULARITY_SCORE DOUBLE PRECISION NOT NULL,
        PRIMARY KEY (NAMESPACE, COMMUNITY_ID)
      )`,
    );
  }

  const entitiesMap = new Map<string, GraphRagEntityInput>();
  let graphEdges: GraphRagEdgeInput[] = [];
  const entityToComm = new Map<string, string>();

  const handle: GraphRagEngineHandle = {
    async ingestGraph(entities, edges) {
      entitiesMap.clear();
      entityToComm.clear();
      for (const e of entities) entitiesMap.set(e.id, e);
      graphEdges = [...edges];

      const sortedIds = [...entitiesMap.keys()].sort();
      const { assignments, modularity } = runLouvainClustering(sortedIds, graphEdges);

      const groups = new Map<number, string[]>();
      for (const id of sortedIds) {
        const rawC = assignments.get(id)!;
        let list = groups.get(rawC);
        if (!list) {
          list = [];
          groups.set(rawC, list);
        }
        list.push(id);
      }

      await runExec(db, `DELETE FROM ${commTable} WHERE NAMESPACE = ?`, [namespace]);

      const reports: GraphCommunityReport[] = [];
      let idx = 1;
      for (const memberIds of groups.values()) {
        const commId = `comm_${idx++}`;
        for (const m of memberIds) entityToComm.set(m, commId);

        const memberSet = new Set(memberIds);
        const internalEdges = graphEdges.filter(
          (e) => memberSet.has(e.source) && memberSet.has(e.target),
        );
        const keyRelations = internalEdges.map(
          (e) => `${e.source} -[${e.relation}]-> ${e.target}`,
        );
        const memberEntities = memberIds.map((id) => entitiesMap.get(id)!);
        const title = memberEntities.map((e) => e.label).slice(0, 3).join(' / ');
        const summary =
          `Community (${title}): ` +
          memberEntities.map((e) => `${e.label} (${e.description})`).join('; ') +
          (keyRelations.length > 0 ? `. Key relationships: ${keyRelations.join(', ')}.` : '.');

        // Compute centroid embedding if members carry embeddings
        const vecs = memberEntities
          .filter((e) => e.embedding !== undefined)
          .map((e) => decodeVector(e.embedding!));
        let centroidB64: string | null = null;
        if (vecs.length > 0) {
          const dims = vecs[0]!.length;
          const avg = new Float32Array(dims);
          for (const v of vecs) {
            for (let d = 0; d < dims; d++) avg[d] += v[d]!;
          }
          for (let d = 0; d < dims; d++) avg[d] /= vecs.length;
          centroidB64 = bytesToBase64(encodeHalfVec(avg));
        }

        const report: GraphCommunityReport = {
          communityId: commId,
          title,
          memberIds,
          keyRelations,
          summary,
          modularityScore: modularity,
        };
        reports.push(report);

        await runExec(
          db,
          `INSERT INTO ${commTable}
            (NAMESPACE, COMMUNITY_ID, TITLE, MEMBERS_JSON, RELATIONS_JSON, SUMMARY_TEXT, CENTROID_B64, MODULARITY_SCORE)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            namespace,
            commId,
            title.slice(0, 250),
            JSON.stringify(memberIds),
            JSON.stringify(keyRelations),
            summary,
            centroidB64,
            modularity,
          ],
        );
      }

      return reports;
    },

    async listCommunities() {
      const res = await db.query<{
        COMMUNITY_ID: string;
        TITLE: string;
        MEMBERS_JSON: string;
        RELATIONS_JSON: string;
        SUMMARY_TEXT: string;
        MODULARITY_SCORE: number;
      }>(
        `SELECT COMMUNITY_ID, TITLE, MEMBERS_JSON, RELATIONS_JSON, SUMMARY_TEXT, MODULARITY_SCORE
         FROM ${commTable} WHERE NAMESPACE = ? ORDER BY COMMUNITY_ID ASC`,
        [namespace],
      );
      return res.rows.map((r) => ({
        communityId: String(r.COMMUNITY_ID),
        title: String(r.TITLE),
        memberIds: JSON.parse(String(r.MEMBERS_JSON)) as string[],
        keyRelations: JSON.parse(String(r.RELATIONS_JSON)) as string[],
        summary: String(r.SUMMARY_TEXT),
        modularityScore: Number(r.MODULARITY_SCORE),
      }));
    },

    async globalSearch(query, searchOpts = {}) {
      const topK = Math.max(1, searchOpts.topCommunities ?? 3);
      const res = await db.query<{
        COMMUNITY_ID: string;
        TITLE: string;
        MEMBERS_JSON: string;
        RELATIONS_JSON: string;
        SUMMARY_TEXT: string;
        CENTROID_B64: string | null;
        MODULARITY_SCORE: number;
      }>(
        `SELECT * FROM ${commTable} WHERE NAMESPACE = ?`,
        [namespace],
      );

      const qVec = query.embedding ? decodeVector(query.embedding) : null;
      const scored: GraphRagGlobalHit[] = res.rows.map((r) => {
        const community: GraphCommunityReport = {
          communityId: String(r.COMMUNITY_ID),
          title: String(r.TITLE),
          memberIds: JSON.parse(String(r.MEMBERS_JSON)) as string[],
          keyRelations: JSON.parse(String(r.RELATIONS_JSON)) as string[],
          summary: String(r.SUMMARY_TEXT),
          modularityScore: Number(r.MODULARITY_SCORE),
        };
        let score = 0;
        if (qVec && r.CENTROID_B64) {
          const cVec = decodeHalfVec(base64ToBytes(String(r.CENTROID_B64)));
          score += 0.7 * (1 - cosineDistance(qVec, cVec));
        }
        if (query.text) {
          score += (qVec ? 0.3 : 1.0) * lexicalOverlapScore(query.text, community.summary);
        }
        return { community, score };
      });

      scored.sort((a, b) => b.score - a.score);
      return scored.slice(0, topK);
    },

    async localSearch(query, searchOpts = {}) {
      const topK = Math.max(1, searchOpts.topEntities ?? 5);
      const communities = await handle.listCommunities();
      const commMap = new Map(communities.map((c) => [c.communityId, c]));
      const qVec = query.embedding ? decodeVector(query.embedding) : null;

      const hits: GraphRagLocalHit[] = [];
      for (const entity of entitiesMap.values()) {
        let score = 0;
        if (qVec && entity.embedding) {
          score += 0.7 * (1 - cosineDistance(qVec, decodeVector(entity.embedding)));
        }
        if (query.text) {
          score +=
            (qVec ? 0.3 : 1.0) *
            lexicalOverlapScore(query.text, `${entity.label} ${entity.description}`);
        }
        const neighbors: string[] = [];
        for (const e of graphEdges) {
          if (e.source === entity.id) neighbors.push(`${e.relation}->${e.target}`);
          else if (e.target === entity.id) neighbors.push(`${e.source}->${e.relation}`);
        }
        const commId = entityToComm.get(entity.id) ?? null;
        const commReport = commId ? commMap.get(commId) : undefined;
        hits.push({
          entityId: entity.id,
          label: entity.label,
          description: entity.description,
          neighbors,
          communityId: commId,
          communitySummary: commReport?.summary ?? null,
          score,
        });
      }

      hits.sort((a, b) => b.score - a.score);
      return hits.slice(0, topK);
    },
  };

  return handle;
}
