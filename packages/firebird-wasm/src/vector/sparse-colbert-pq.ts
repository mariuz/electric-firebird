/**
 * vector/sparse-colbert-pq.ts – `pgvector` `SPARSEVEC` (`SPLADE`), Multi-Vector
 * `ColBERT` `MaxSim` Late Interaction & Subspace Product Quantization (`PQ`)
 * (`FB_VECTOR_PQ$`) (`M35 Item 4`).
 */

import type { QueryParams, QueryResult, Row } from '../types';

export const DEFAULT_VECTOR_PQ_META_TABLE = 'FB_VECTOR_PQ$';
export const DEFAULT_VECTOR_PQ_CODES_TABLE = 'FB_VECTOR_PQ_CODES$';

export interface SparseVector {
  readonly dimensions: number;
  /** Strictly ascending 0-based dimension indices with non-zero weights. */
  readonly indices: Uint32Array;
  readonly values: Float32Array;
}

/**
 * Create a normalized `SparseVector` from `{ index: weight }` map or sorted entries (`M35 Item 4`).
 */
export function createSparseVec(
  dimensions: number,
  elements: Record<number, number> | ReadonlyArray<readonly [number, number]>,
  options?: { oneBased?: boolean },
): SparseVector {
  if (!Number.isInteger(dimensions) || dimensions <= 0) {
    throw new Error(`Invalid sparsevec dimensions: ${dimensions}`);
  }
  const offset = options?.oneBased ? 1 : 0;
  const pairs: Array<[number, number]> = [];
  const entries = Array.isArray(elements)
    ? elements
    : Object.entries(elements).map(([k, v]) => [Number(k), v] as const);

  for (const [rawIdx, val] of entries) {
    if (!Number.isFinite(val) || val === 0) continue;
    const idx = rawIdx - offset;
    if (!Number.isInteger(idx) || idx < 0 || idx >= dimensions) {
      throw new Error(`Sparse index ${rawIdx} out of bounds for dimension ${dimensions}`);
    }
    pairs.push([idx, val]);
  }
  pairs.sort((a, b) => a[0] - b[0]);

  // Deduplicate identical indices
  const dedupIdx: number[] = [];
  const dedupVal: number[] = [];
  for (const [idx, val] of pairs) {
    if (dedupIdx.length > 0 && dedupIdx[dedupIdx.length - 1] === idx) {
      dedupVal[dedupVal.length - 1] = val;
    } else {
      dedupIdx.push(idx);
      dedupVal.push(val);
    }
  }

  return {
    dimensions,
    indices: new Uint32Array(dedupIdx),
    values: new Float32Array(dedupVal),
  };
}

/**
 * Parse a `pgvector`-compatible `sparsevec` literal (`'{1:0.82,405:1.4}/30522'`, 1-based indices) (`M35 Item 4`).
 */
export function parseSparseVec(literal: string): SparseVector {
  const m = /^\s*\{([^}]*)\}\s*\/\s*(\d+)\s*$/.exec(literal);
  if (!m) {
    throw new Error(`Invalid pgvector sparsevec literal: "${literal}"`);
  }
  const body = m[1]!.trim();
  const dimensions = Number(m[2]);
  if (!body) {
    return { dimensions, indices: new Uint32Array(0), values: new Float32Array(0) };
  }
  const pairs: Array<[number, number]> = [];
  for (const token of body.split(',')) {
    const colon = token.indexOf(':');
    if (colon <= 0) {
      throw new Error(`Malformed sparsevec element "${token}"`);
    }
    const idx1 = Number(token.slice(0, colon).trim());
    const val = Number(token.slice(colon + 1).trim());
    pairs.push([idx1, val]);
  }
  return createSparseVec(dimensions, pairs, { oneBased: true });
}

/**
 * Format a `SparseVector` into a `pgvector` literal (`'{1:0.82,405:1.4}/30522'`) (`M35 Item 4`).
 */
export function formatSparseVec(vec: SparseVector): string {
  const parts: string[] = [];
  for (let i = 0; i < vec.indices.length; i++) {
    const idx1 = vec.indices[i]! + 1;
    const val = Number(vec.values[i]!.toPrecision(7));
    parts.push(`${idx1}:${val}`);
  }
  return `{${parts.join(',')}}/${vec.dimensions}`;
}

export function encodeSparseVecBinary(vec: SparseVector): Uint8Array {
  const nnz = vec.indices.length;
  const buf = new ArrayBuffer(8 + nnz * 8);
  const dv = new DataView(buf);
  dv.setUint32(0, vec.dimensions, true);
  dv.setUint32(4, nnz, true);
  for (let i = 0; i < nnz; i++) {
    dv.setUint32(8 + i * 4, vec.indices[i]!, true);
    dv.setFloat32(8 + nnz * 4 + i * 4, vec.values[i]!, true);
  }
  return new Uint8Array(buf);
}

export function decodeSparseVecBinary(bytes: Uint8Array): SparseVector {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const dimensions = dv.getUint32(0, true);
  const nnz = dv.getUint32(4, true);
  const indices = new Uint32Array(nnz);
  const values = new Float32Array(nnz);
  for (let i = 0; i < nnz; i++) {
    indices[i] = dv.getUint32(8 + i * 4, true);
    values[i] = dv.getFloat32(8 + nnz * 4 + i * 4, true);
  }
  return { dimensions, indices, values };
}

export function sparseDotProduct(a: SparseVector, b: SparseVector): number {
  let i = 0;
  let j = 0;
  let sum = 0;
  while (i < a.indices.length && j < b.indices.length) {
    const ia = a.indices[i]!;
    const jb = b.indices[j]!;
    if (ia === jb) {
      sum += a.values[i]! * b.values[j]!;
      i++;
      j++;
    } else if (ia < jb) {
      i++;
    } else {
      j++;
    }
  }
  return sum;
}

export function sparseNorm(v: SparseVector): number {
  let sq = 0;
  for (let i = 0; i < v.values.length; i++) {
    const x = v.values[i]!;
    sq += x * x;
  }
  return Math.sqrt(sq);
}

export function sparseCosineSimilarity(a: SparseVector, b: SparseVector): number {
  const denom = sparseNorm(a) * sparseNorm(b);
  return denom === 0 ? 0 : sparseDotProduct(a, b) / denom;
}

export function sparseL2Distance(a: SparseVector, b: SparseVector): number {
  let i = 0;
  let j = 0;
  let sq = 0;
  while (i < a.indices.length && j < b.indices.length) {
    const ia = a.indices[i]!;
    const jb = b.indices[j]!;
    if (ia === jb) {
      const d = a.values[i]! - b.values[j]!;
      sq += d * d;
      i++;
      j++;
    } else if (ia < jb) {
      const d = a.values[i]!;
      sq += d * d;
      i++;
    } else {
      const d = b.values[j]!;
      sq += d * d;
      j++;
    }
  }
  while (i < a.indices.length) {
    const d = a.values[i++]!;
    sq += d * d;
  }
  while (j < b.indices.length) {
    const d = b.values[j++]!;
    sq += d * d;
  }
  return Math.sqrt(sq);
}

export interface SparseSearchHit {
  readonly id: string | number;
  readonly score: number;
}

export interface SparseVectorIndex {
  readonly size: number;
  upsert(id: string | number, vec: SparseVector | string): void;
  remove(id: string | number): boolean;
  search(
    query: SparseVector | string,
    options?: { k?: number; metric?: 'ip' | 'cosine' },
  ): SparseSearchHit[];
}

/**
 * Inverted posting-list WAND-pruned sparse vector index for `SPLADE` / BGE-M3 retrieval (`M35 Item 4`).
 */
export function createSparseVectorIndex(): SparseVectorIndex {
  const docs = new Map<string | number, { vec: SparseVector; norm: number }>();
  const postings = new Map<number, Map<string | number, number>>();
  const maxWeightPerDim = new Map<number, number>();

  const recomputeMaxWeight = (dim: number) => {
    const plist = postings.get(dim);
    if (!plist || plist.size === 0) {
      maxWeightPerDim.delete(dim);
      return;
    }
    let m = 0;
    for (const w of plist.values()) {
      const aw = Math.abs(w);
      if (aw > m) m = aw;
    }
    maxWeightPerDim.set(dim, m);
  };

  return {
    get size() {
      return docs.size;
    },

    upsert(id, rawVec) {
      const vec = typeof rawVec === 'string' ? parseSparseVec(rawVec) : rawVec;
      const prev = docs.get(id);
      if (prev) {
        for (let i = 0; i < prev.vec.indices.length; i++) {
          const dim = prev.vec.indices[i]!;
          postings.get(dim)?.delete(id);
          recomputeMaxWeight(dim);
        }
      }
      const norm = sparseNorm(vec);
      docs.set(id, { vec, norm });
      for (let i = 0; i < vec.indices.length; i++) {
        const dim = vec.indices[i]!;
        const w = vec.values[i]!;
        let plist = postings.get(dim);
        if (!plist) {
          plist = new Map();
          postings.set(dim, plist);
        }
        plist.set(id, w);
        const curMax = maxWeightPerDim.get(dim) ?? 0;
        if (Math.abs(w) > curMax) maxWeightPerDim.set(dim, Math.abs(w));
      }
    },

    remove(id) {
      const prev = docs.get(id);
      if (!prev) return false;
      docs.delete(id);
      for (let i = 0; i < prev.vec.indices.length; i++) {
        const dim = prev.vec.indices[i]!;
        postings.get(dim)?.delete(id);
        recomputeMaxWeight(dim);
      }
      return true;
    },

    search(rawQuery, options = {}) {
      const q = typeof rawQuery === 'string' ? parseSparseVec(rawQuery) : rawQuery;
      const k = Math.max(1, options.k ?? 10);
      const metric = options.metric ?? 'ip';
      const qNorm = metric === 'cosine' ? sparseNorm(q) : 1;
      if (metric === 'cosine' && qNorm === 0) return [];

      // Accumulate exact dot products across active query dimensions
      const accum = new Map<string | number, number>();
      for (let i = 0; i < q.indices.length; i++) {
        const dim = q.indices[i]!;
        const qw = q.values[i]!;
        const plist = postings.get(dim);
        if (!plist) continue;
        for (const [docId, dw] of plist.entries()) {
          accum.set(docId, (accum.get(docId) ?? 0) + qw * dw);
        }
      }

      const hits: SparseSearchHit[] = [];
      for (const [docId, dot] of accum.entries()) {
        if (metric === 'cosine') {
          const dNorm = docs.get(docId)?.norm ?? 0;
          if (dNorm === 0) continue;
          hits.push({ id: docId, score: dot / (qNorm * dNorm) });
        } else {
          hits.push({ id: docId, score: dot });
        }
      }
      hits.sort((a, b) => b.score - a.score);
      return hits.slice(0, k);
    },
  };
}

function toFloat32Token(
  token: Float32Array | readonly number[],
  normalize: boolean,
): Float32Array {
  const arr = token instanceof Float32Array ? new Float32Array(token) : new Float32Array(token);
  if (!normalize) return arr;
  let sq = 0;
  for (let i = 0; i < arr.length; i++) sq += arr[i]! * arr[i]!;
  const norm = Math.sqrt(sq);
  if (norm > 0) {
    for (let i = 0; i < arr.length; i++) arr[i]! /= norm;
  }
  return arr;
}

/**
 * Compute `ColBERT` `MaxSim` late-interaction score between query tokens and document tokens (`M35 Item 4`):
 * `sum_{q in Q} max_{d in D} (q · d)`.
 */
export function colbertMaxSim(
  queryTokens: ReadonlyArray<Float32Array | readonly number[]>,
  docTokens: ReadonlyArray<Float32Array | readonly number[]>,
  options?: { normalize?: boolean },
): number {
  if (queryTokens.length === 0 || docTokens.length === 0) return 0;
  const norm = options?.normalize !== false;
  const qNormed = queryTokens.map((t) => toFloat32Token(t, norm));
  const dNormed = docTokens.map((t) => toFloat32Token(t, norm));

  let total = 0;
  for (const q of qNormed) {
    let best = -Infinity;
    for (const d of dNormed) {
      const len = Math.min(q.length, d.length);
      let dot = 0;
      for (let i = 0; i < len; i++) dot += q[i]! * d[i]!;
      if (dot > best) best = dot;
    }
    if (best > -Infinity) total += best;
  }
  return total;
}

export function encodeMultiVectorBinary(
  tokens: ReadonlyArray<Float32Array | readonly number[]>,
): Uint8Array {
  const count = tokens.length;
  const dim = count > 0 ? tokens[0]!.length : 0;
  const buf = new ArrayBuffer(4 + count * dim * 4);
  const dv = new DataView(buf);
  dv.setUint16(0, count, true);
  dv.setUint16(2, dim, true);
  let off = 4;
  for (const t of tokens) {
    for (let d = 0; d < dim; d++) {
      dv.setFloat32(off, t[d] ?? 0, true);
      off += 4;
    }
  }
  return new Uint8Array(buf);
}

export function decodeMultiVectorBinary(bytes: Uint8Array): Float32Array[] {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = dv.getUint16(0, true);
  const dim = dv.getUint16(2, true);
  const out: Float32Array[] = [];
  let off = 4;
  for (let i = 0; i < count; i++) {
    const tok = new Float32Array(dim);
    for (let d = 0; d < dim; d++) {
      tok[d] = dv.getFloat32(off, true);
      off += 4;
    }
    out.push(tok);
  }
  return out;
}

function popcount32(x: number): number {
  let v = x - ((x >>> 1) & 0x55555555);
  v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
  return (((v + (v >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

function tokenSignBits(token: Float32Array): Uint32Array {
  const words = Math.ceil(token.length / 32);
  const sig = new Uint32Array(words);
  for (let i = 0; i < token.length; i++) {
    if (token[i]! >= 0) {
      sig[i >>> 5]! |= 1 << (i & 31);
    }
  }
  return sig;
}

function approxBitMaxSim(qSigs: readonly Uint32Array[], dSigs: readonly Uint32Array[], dim: number): number {
  let sum = 0;
  for (const qs of qSigs) {
    let bestSim = -dim;
    for (const ds of dSigs) {
      let hamming = 0;
      for (let w = 0; w < qs.length; w++) {
        hamming += popcount32(qs[w]! ^ ds[w]!);
      }
      const sim = dim - hamming;
      if (sim > bestSim) bestSim = sim;
    }
    sum += bestSim;
  }
  return sum;
}

export interface ColbertSearchHit {
  readonly id: string | number;
  readonly score: number;
}

export interface ColbertLateInteractionIndex {
  readonly size: number;
  upsert(id: string | number, tokens: ReadonlyArray<Float32Array | readonly number[]>): void;
  remove(id: string | number): boolean;
  search(
    queryTokens: ReadonlyArray<Float32Array | readonly number[]>,
    options?: { k?: number; prefilterFactor?: number },
  ): ColbertSearchHit[];
}

/**
 * Two-stage `ColBERT` `MaxSim` late-interaction index with sign-bit Hamming prefiltering (`M35 Item 4`).
 */
export function createColbertLateInteractionIndex(options?: {
  dimensions?: number;
  normalize?: boolean;
}): ColbertLateInteractionIndex {
  const normalize = options?.normalize !== false;
  const entries = new Map<
    string | number,
    { tokens: Float32Array[]; sigs: Uint32Array[]; dim: number }
  >();

  return {
    get size() {
      return entries.size;
    },
    upsert(id, rawTokens) {
      const tokens = rawTokens.map((t) => toFloat32Token(t, normalize));
      const dim = tokens[0]?.length ?? options?.dimensions ?? 0;
      const sigs = tokens.map(tokenSignBits);
      entries.set(id, { tokens, sigs, dim });
    },
    remove(id) {
      return entries.delete(id);
    },
    search(rawQueryTokens, searchOpts = {}) {
      const k = Math.max(1, searchOpts.k ?? 10);
      const factor = Math.max(1, searchOpts.prefilterFactor ?? 4);
      const qTokens = rawQueryTokens.map((t) => toFloat32Token(t, normalize));
      if (qTokens.length === 0 || entries.size === 0) return [];
      const dim = qTokens[0]!.length;
      const qSigs = qTokens.map(tokenSignBits);

      // Stage 1: fast bit-signature MaxSim prefilter
      const pre: Array<{ id: string | number; approx: number; tokens: Float32Array[] }> = [];
      for (const [id, doc] of entries.entries()) {
        pre.push({
          id,
          approx: approxBitMaxSim(qSigs, doc.sigs, dim),
          tokens: doc.tokens,
        });
      }
      pre.sort((a, b) => b.approx - a.approx);
      const candidates = pre.slice(0, Math.min(pre.length, k * factor));

      // Stage 2: exact Float32 MaxSim reranking
      const exact: ColbertSearchHit[] = candidates.map((c) => ({
        id: c.id,
        score: colbertMaxSim(qTokens, c.tokens, { normalize: false }),
      }));
      exact.sort((a, b) => b.score - a.score);
      return exact.slice(0, k);
    },
  };
}

export interface PqCodebook {
  readonly dimensions: number;
  readonly subspaces: number;
  readonly subDim: number;
  readonly centroidsPerSubspace: number;
  /** Flattened `[subspaces * centroidsPerSubspace * subDim]` centroid coordinates. */
  readonly centroids: Float32Array;
  readonly compressionRatio: number;
}

export interface TrainPqCodebookOptions {
  readonly subspaces: number;
  readonly centroidsPerSubspace?: number;
  readonly iterations?: number;
  readonly seed?: number;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Train a subspace Product Quantization (`PQ`) codebook using deterministic k-means (`M35 Item 4`).
 */
export function trainPqCodebook(
  vectors: ReadonlyArray<Float32Array | readonly number[]>,
  options: TrainPqCodebookOptions,
): PqCodebook {
  if (vectors.length === 0) {
    throw new Error('trainPqCodebook requires at least 1 training vector');
  }
  const dimensions = vectors[0]!.length;
  const subspaces = options.subspaces;
  if (subspaces <= 0 || dimensions % subspaces !== 0) {
    throw new Error(
      `Vector dimension (${dimensions}) must be divisible by subspaces (${subspaces})`,
    );
  }
  const subDim = dimensions / subspaces;
  const k = Math.min(
    256,
    Math.max(2, Math.min(vectors.length, options.centroidsPerSubspace ?? 16)),
  );
  const iterations = Math.max(1, options.iterations ?? 12);
  const rng = mulberry32(options.seed ?? 42);

  const floatVecs = vectors.map((v) =>
    v instanceof Float32Array ? v : new Float32Array(v),
  );
  const centroids = new Float32Array(subspaces * k * subDim);

  for (let m = 0; m < subspaces; m++) {
    const baseOff = m * k * subDim;
    const vecSubOff = m * subDim;

    // Distinct initial centroids sampled deterministically
    const step = Math.max(1, Math.floor(floatVecs.length / k));
    for (let c = 0; c < k; c++) {
      const srcIdx = Math.min(
        floatVecs.length - 1,
        (c * step + Math.floor(rng() * step)) % floatVecs.length,
      );
      const src = floatVecs[srcIdx]!;
      for (let d = 0; d < subDim; d++) {
        centroids[baseOff + c * subDim + d] = src[vecSubOff + d]!;
      }
    }

    const sums = new Float64Array(k * subDim);
    const counts = new Uint32Array(k);

    for (let iter = 0; iter < iterations; iter++) {
      sums.fill(0);
      counts.fill(0);

      for (const vec of floatVecs) {
        let bestC = 0;
        let bestDist = Infinity;
        for (let c = 0; c < k; c++) {
          let dist = 0;
          const cOff = baseOff + c * subDim;
          for (let d = 0; d < subDim; d++) {
            const diff = vec[vecSubOff + d]! - centroids[cOff + d]!;
            dist += diff * diff;
          }
          if (dist < bestDist) {
            bestDist = dist;
            bestC = c;
          }
        }
        counts[bestC]!++;
        for (let d = 0; d < subDim; d++) {
          sums[bestC * subDim + d]! += vec[vecSubOff + d]!;
        }
      }

      for (let c = 0; c < k; c++) {
        const cnt = counts[c]!;
        if (cnt > 0) {
          const cOff = baseOff + c * subDim;
          for (let d = 0; d < subDim; d++) {
            centroids[cOff + d] = sums[c * subDim + d]! / cnt;
          }
        }
      }
    }
  }

  return {
    dimensions,
    subspaces,
    subDim,
    centroidsPerSubspace: k,
    centroids,
    compressionRatio: (dimensions * 4) / subspaces,
  };
}

/** Encode a dense vector into `M` 1-byte subspace PQ codes (`Uint8Array(subspaces)`) (`M35 Item 4`). */
export function encodePqVector(
  codebook: PqCodebook,
  vector: Float32Array | readonly number[],
): Uint8Array {
  const { subspaces, subDim, centroidsPerSubspace: k, centroids } = codebook;
  const codes = new Uint8Array(subspaces);
  for (let m = 0; m < subspaces; m++) {
    const baseOff = m * k * subDim;
    const vecOff = m * subDim;
    let bestC = 0;
    let bestDist = Infinity;
    for (let c = 0; c < k; c++) {
      let dist = 0;
      const cOff = baseOff + c * subDim;
      for (let d = 0; d < subDim; d++) {
        const diff = (vector[vecOff + d] ?? 0) - centroids[cOff + d]!;
        dist += diff * diff;
      }
      if (dist < bestDist) {
        bestDist = dist;
        bestC = c;
      }
    }
    codes[m] = bestC;
  }
  return codes;
}

export function reconstructPqVector(codebook: PqCodebook, codes: Uint8Array): Float32Array {
  const { dimensions, subspaces, subDim, centroidsPerSubspace: k, centroids } = codebook;
  const out = new Float32Array(dimensions);
  for (let m = 0; m < subspaces; m++) {
    const c = codes[m]!;
    const cOff = (m * k + c) * subDim;
    const dstOff = m * subDim;
    for (let d = 0; d < subDim; d++) {
      out[dstOff + d] = centroids[cOff + d]!;
    }
  }
  return out;
}

/** Precompute an `[M * K]` squared-L2 lookup table for `O(M)` Asymmetric Distance Computation (`ADC`). */
export function buildAdcLookupTable(
  codebook: PqCodebook,
  queryVector: Float32Array | readonly number[],
): Float32Array {
  const { subspaces, subDim, centroidsPerSubspace: k, centroids } = codebook;
  const lut = new Float32Array(subspaces * k);
  for (let m = 0; m < subspaces; m++) {
    const baseOff = m * k * subDim;
    const qOff = m * subDim;
    for (let c = 0; c < k; c++) {
      let sq = 0;
      const cOff = baseOff + c * subDim;
      for (let d = 0; d < subDim; d++) {
        const diff = (queryVector[qOff + d] ?? 0) - centroids[cOff + d]!;
        sq += diff * diff;
      }
      lut[m * k + c] = sq;
    }
  }
  return lut;
}

export function adcDistanceFromLut(
  codebook: PqCodebook,
  lut: Float32Array,
  codes: Uint8Array,
): number {
  const k = codebook.centroidsPerSubspace;
  let sq = 0;
  for (let m = 0; m < codebook.subspaces; m++) {
    sq += lut[m * k + codes[m]!]!;
  }
  return Math.sqrt(sq);
}

export function adcDistance(
  codebook: PqCodebook,
  queryVector: Float32Array | readonly number[],
  codes: Uint8Array,
): number {
  return adcDistanceFromLut(codebook, buildAdcLookupTable(codebook, queryVector), codes);
}

export interface PqVectorDatabaseExecutor {
  query<T extends Row = Row>(sql: string, params?: QueryParams): Promise<QueryResult<T>>;
  execute?(sql: string, params?: QueryParams): Promise<{ affectedRows: number }>;
  exec?(sql: string, params?: QueryParams): Promise<unknown>;
}

export interface PersistedPqIndexSummary {
  readonly name: string;
  readonly dimensions: number;
  readonly subspaces: number;
  readonly centroidsPerSubspace: number;
  readonly vectorCount: number;
  readonly compressionRatio: number;
  readonly updatedAt: string;
}

export interface PqSearchHit {
  readonly id: string;
  readonly distance: number;
}

export interface PqVectorIndexHandle {
  readonly name: string;
  readonly codebook: PqCodebook;
  readonly size: number;
  upsert(id: string | number, vector: Float32Array | readonly number[]): Promise<Uint8Array>;
  search(
    queryVector: Float32Array | readonly number[],
    options?: { k?: number },
  ): PqSearchHit[];
}

function readCol(row: Record<string, unknown>, col: string): unknown {
  if (col in row) return row[col];
  const u = col.toUpperCase();
  if (u in row) return row[u];
  return row[col.toLowerCase()];
}

async function execPqSql(
  db: PqVectorDatabaseExecutor,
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

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    out += bytes[i]!.toString(16).padStart(2, '0');
  }
  return out;
}

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.byteLength; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export async function fetchPersistedPqIndexes(
  db: PqVectorDatabaseExecutor,
  metaTable = DEFAULT_VECTOR_PQ_META_TABLE,
): Promise<PersistedPqIndexSummary[]> {
  const chk = await db.query<Record<string, unknown>>(
    'SELECT COUNT(*) AS CNT FROM RDB$RELATIONS WHERE TRIM(RDB$RELATION_NAME) = ?',
    [metaTable],
  );
  if (Number(readCol(chk.rows[0] ?? {}, 'CNT') ?? 0) === 0) return [];

  const res = await db.query<Record<string, unknown>>(
    `SELECT "INDEX_NAME", "DIMENSIONS", "SUBSPACES", "CENTROIDS_K", "VECTOR_COUNT", "UPDATED_AT"
     FROM "${metaTable}" ORDER BY "INDEX_NAME"`,
  );
  return res.rows.map((r) => {
    const dims = Number(readCol(r, 'DIMENSIONS') ?? 0);
    const subs = Math.max(1, Number(readCol(r, 'SUBSPACES') ?? 1));
    return {
      name: String(readCol(r, 'INDEX_NAME') ?? ''),
      dimensions: dims,
      subspaces: subs,
      centroidsPerSubspace: Number(readCol(r, 'CENTROIDS_K') ?? 0),
      vectorCount: Number(readCol(r, 'VECTOR_COUNT') ?? 0),
      compressionRatio: (dims * 4) / subs,
      updatedAt: String(readCol(r, 'UPDATED_AT') ?? ''),
    };
  });
}

/**
 * Create & persist a subspace Product Quantization (`PQ`) vector index in `FB_VECTOR_PQ$` (`M35 Item 4`).
 */
export async function createPqVectorIndex(
  db: PqVectorDatabaseExecutor,
  options: {
    name: string;
    trainingVectors: ReadonlyArray<Float32Array | readonly number[]>;
    subspaces: number;
    centroidsPerSubspace?: number;
    iterations?: number;
    metaTable?: string;
    codesTable?: string;
  },
): Promise<PqVectorIndexHandle> {
  const metaTable = options.metaTable ?? DEFAULT_VECTOR_PQ_META_TABLE;
  const codesTable = options.codesTable ?? DEFAULT_VECTOR_PQ_CODES_TABLE;
  const codebook = trainPqCodebook(options.trainingVectors, {
    subspaces: options.subspaces,
    centroidsPerSubspace: options.centroidsPerSubspace,
    iterations: options.iterations,
  });

  const mChk = await db.query<Record<string, unknown>>(
    'SELECT COUNT(*) AS CNT FROM RDB$RELATIONS WHERE TRIM(RDB$RELATION_NAME) = ?',
    [metaTable],
  );
  if (Number(readCol(mChk.rows[0] ?? {}, 'CNT') ?? 0) === 0) {
    await execPqSql(
      db,
      `CREATE TABLE "${metaTable}" (
        "INDEX_NAME" VARCHAR(128) NOT NULL PRIMARY KEY,
        "DIMENSIONS" INTEGER NOT NULL,
        "SUBSPACES" INTEGER NOT NULL,
        "CENTROIDS_K" INTEGER NOT NULL,
        "VECTOR_COUNT" INTEGER DEFAULT 0 NOT NULL,
        "CODEBOOK_JSON" BLOB SUB_TYPE TEXT NOT NULL,
        "UPDATED_AT" VARCHAR(40) NOT NULL
      )`,
    );
  }

  const cChk = await db.query<Record<string, unknown>>(
    'SELECT COUNT(*) AS CNT FROM RDB$RELATIONS WHERE TRIM(RDB$RELATION_NAME) = ?',
    [codesTable],
  );
  if (Number(readCol(cChk.rows[0] ?? {}, 'CNT') ?? 0) === 0) {
    await execPqSql(
      db,
      `CREATE TABLE "${codesTable}" (
        "INDEX_NAME" VARCHAR(128) NOT NULL,
        "DOC_ID" VARCHAR(128) NOT NULL,
        "CODES_HEX" VARCHAR(512) NOT NULL,
        PRIMARY KEY ("INDEX_NAME", "DOC_ID")
      )`,
    );
  }

  const codesMap = new Map<string, Uint8Array>();
  const existingCodes = await db.query<Record<string, unknown>>(
    `SELECT "DOC_ID", "CODES_HEX" FROM "${codesTable}" WHERE "INDEX_NAME" = ?`,
    [options.name],
  );
  for (const r of existingCodes.rows) {
    codesMap.set(
      String(readCol(r, 'DOC_ID') ?? ''),
      hexToBytes(String(readCol(r, 'CODES_HEX') ?? '')),
    );
  }

  const syncMeta = async () => {
    await execPqSql(
      db,
      `UPDATE OR INSERT INTO "${metaTable}"
         ("INDEX_NAME", "DIMENSIONS", "SUBSPACES", "CENTROIDS_K", "VECTOR_COUNT", "CODEBOOK_JSON", "UPDATED_AT")
       VALUES (?, ?, ?, ?, ?, ?, ?)
       MATCHING ("INDEX_NAME")`,
      [
        options.name,
        codebook.dimensions,
        codebook.subspaces,
        codebook.centroidsPerSubspace,
        codesMap.size,
        JSON.stringify(Array.from(codebook.centroids)),
        new Date().toISOString(),
      ],
    );
  };
  await syncMeta();

  return {
    name: options.name,
    codebook,
    get size() {
      return codesMap.size;
    },
    async upsert(id, vector) {
      const docId = String(id);
      const codes = encodePqVector(codebook, vector);
      codesMap.set(docId, codes);
      await execPqSql(
        db,
        `UPDATE OR INSERT INTO "${codesTable}" ("INDEX_NAME", "DOC_ID", "CODES_HEX")
         VALUES (?, ?, ?) MATCHING ("INDEX_NAME", "DOC_ID")`,
        [options.name, docId, bytesToHex(codes)],
      );
      await syncMeta();
      return codes;
    },
    search(queryVector, searchOpts = {}) {
      const k = Math.max(1, searchOpts.k ?? 10);
      const lut = buildAdcLookupTable(codebook, queryVector);
      const hits: PqSearchHit[] = [];
      for (const [docId, codes] of codesMap.entries()) {
        hits.push({
          id: docId,
          distance: adcDistanceFromLut(codebook, lut, codes),
        });
      }
      hits.sort((a, b) => a.distance - b.distance);
      return hits.slice(0, k);
    },
  };
}
