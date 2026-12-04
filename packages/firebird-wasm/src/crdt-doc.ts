/**
 * crdt-doc.ts – Collaborative Rich-Text (`RGA` Replicated Growable Array) &
 * Nested JSON (`OR-Map`) Document CRDTs (`createCollaborativeDoc`, `FB_CRDT_DOCS$`,
 * `createRichCrdtConflictResolver`) (`M33 Item 1`).
 */

import type { QueryParams, QueryResult, Row } from './types';
import type {
  ReplicationConflictContext,
  ReplicationConflictResolution,
} from './replication/types';

export const DEFAULT_CRDT_DOCS_TABLE = 'FB_CRDT_DOCS$';

export interface CrdtDocDatabase {
  query<T extends Row = Row>(sql: string, params?: QueryParams): Promise<QueryResult<T>>;
  execute?(sql: string, params?: QueryParams): Promise<{ affectedRows: number }>;
  exec?(sql: string, params?: QueryParams): Promise<unknown>;
}

export interface CrdtElementId {
  readonly peer: string;
  readonly seq: number;
}

export interface RelativeCursor {
  /** Anchor element (`null` anchors to the start/end boundary of the text). */
  readonly anchor: CrdtElementId | null;
  readonly assoc: 'before' | 'after';
}

export type CrdtOp =
  | {
      readonly kind: 'rga_insert';
      readonly field: string;
      readonly id: CrdtElementId;
      readonly originLeft: CrdtElementId | null;
      readonly char: string;
      readonly marks?: Readonly<Record<string, unknown>>;
    }
  | {
      readonly kind: 'rga_delete';
      readonly field: string;
      readonly id: CrdtElementId;
      readonly target: CrdtElementId;
    }
  | {
      readonly kind: 'rga_mark';
      readonly field: string;
      readonly id: CrdtElementId;
      readonly target: CrdtElementId;
      readonly marks: Readonly<Record<string, unknown>>;
    }
  | {
      readonly kind: 'map_set';
      readonly path: readonly string[];
      readonly id: CrdtElementId;
      readonly value: unknown;
      /** Observed tag IDs overwritten by this write (`OR-Map` causal remove-on-overwrite). */
      readonly overwrites: readonly string[];
    }
  | {
      readonly kind: 'map_del';
      readonly path: readonly string[];
      readonly id: CrdtElementId;
      /** Observed tag IDs removed (`OR-Map` concurrent add wins over unobserved delete!). */
      readonly observedTags: readonly string[];
    };

export interface PersistedCrdtDocSummary {
  readonly docId: string;
  readonly peerId: string;
  readonly opCount: number;
  readonly textLength: number;
  readonly updatedAtMs: number;
}

export interface RgaTextField {
  readonly field: string;
  readonly length: number;
  toString(): string;
  toSpans(): Array<{ text: string; marks: Record<string, unknown> }>;
  insert(index: number, text: string, marks?: Readonly<Record<string, unknown>>): void;
  delete(index: number, count?: number): void;
  format(index: number, count: number, marks: Readonly<Record<string, unknown>>): void;
  createRelativeCursor(index: number, assoc?: 'before' | 'after'): RelativeCursor;
  resolveRelativeCursor(cursor: RelativeCursor): number;
}

export interface CollaborativeDocHandle {
  readonly docId: string;
  readonly peerId: string;
  readonly opCount: number;
  text(fieldName?: string): RgaTextField;
  setPath(path: string | readonly string[], value: unknown): void;
  getPath(path: string | readonly string[]): unknown;
  deletePath(path: string | readonly string[]): void;
  toJSON(): Record<string, unknown>;
  /** Compact `peer -> maxSeq` causal state vector (`Uint8Array`). */
  encodeStateVector(): Uint8Array;
  /** Encode only operations unseen by `remoteStateVector` (or full state if omitted). */
  encodeUpdateSince(remoteStateVector?: Uint8Array): Uint8Array;
  /** Idempotently merge a remote binary update batch. */
  applyUpdate(updateBytes: Uint8Array): { appliedOps: number };
  /** Persist current CRDT log snapshot to `FB_CRDT_DOCS$`. */
  save(): Promise<void>;
}

export interface CreateCollaborativeDocOptions {
  readonly docId: string;
  readonly peerId?: string;
  readonly persist?: boolean;
  readonly docsTable?: string;
}

const textEnc = new TextEncoder();
const textDec = new TextDecoder();

function idKey(id: CrdtElementId): string {
  return `${id.peer}:${id.seq}`;
}

function compareElemIdDesc(a: CrdtElementId, b: CrdtElementId): number {
  if (a.seq !== b.seq) return b.seq - a.seq;
  return b.peer.localeCompare(a.peer);
}

interface InternalRgaNode {
  readonly id: CrdtElementId;
  readonly originLeft: CrdtElementId | null;
  readonly char: string;
  deleted: boolean;
  marks: Record<string, unknown>;
  markClock: CrdtElementId;
}

class RgaSequence {
  private readonly nodes: InternalRgaNode[] = [];
  private readonly byKey = new Map<string, InternalRgaNode>();
  private readonly pendingByOrigin = new Map<string, InternalRgaNode[]>();

  get visibleLength(): number {
    let n = 0;
    for (const item of this.nodes) {
      if (!item.deleted) n++;
    }
    return n;
  }

  private visibleNodeIndex(visibleIdx: number): number {
    let seen = 0;
    for (let i = 0; i < this.nodes.length; i++) {
      if (!this.nodes[i]!.deleted) {
        if (seen === visibleIdx) return i;
        seen++;
      }
    }
    return this.nodes.length;
  }

  visibleElementAt(visibleIdx: number): CrdtElementId | null {
    const rawIdx = this.visibleNodeIndex(visibleIdx);
    return rawIdx < this.nodes.length ? this.nodes[rawIdx]!.id : null;
  }

  originForInsertAt(visibleIdx: number): CrdtElementId | null {
    if (visibleIdx <= 0) return null;
    let seen = 0;
    for (let i = 0; i < this.nodes.length; i++) {
      if (!this.nodes[i]!.deleted) {
        seen++;
        if (seen === visibleIdx) return this.nodes[i]!.id;
      }
    }
    // End of sequence: anchor after last visible (or last overall) node
    for (let i = this.nodes.length - 1; i >= 0; i--) {
      if (!this.nodes[i]!.deleted) return this.nodes[i]!.id;
    }
    return this.nodes.length > 0 ? this.nodes[this.nodes.length - 1]!.id : null;
  }

  applyInsert(
    id: CrdtElementId,
    originLeft: CrdtElementId | null,
    char: string,
    marks?: Readonly<Record<string, unknown>>,
  ): boolean {
    const k = idKey(id);
    if (this.byKey.has(k)) return false;

    const node: InternalRgaNode = {
      id,
      originLeft,
      char,
      deleted: false,
      marks: marks ? { ...marks } : {},
      markClock: id,
    };

    if (originLeft !== null && !this.byKey.has(idKey(originLeft))) {
      const ok = idKey(originLeft);
      let waitList = this.pendingByOrigin.get(ok);
      if (!waitList) {
        waitList = [];
        this.pendingByOrigin.set(ok, waitList);
      }
      waitList.push(node);
      return true;
    }

    this.integrateNode(node);
    return true;
  }

  private integrateNode(node: InternalRgaNode): void {
    const k = idKey(node.id);
    if (this.byKey.has(k)) return;

    let leftPos = -1;
    if (node.originLeft !== null) {
      const ok = idKey(node.originLeft);
      leftPos = this.nodes.findIndex((n) => idKey(n.id) === ok);
    }

    // Standard RGA integration: scan right past siblings whose origin is at or right of `leftPos`
    // and whose ID has higher priority (`compareElemIdDesc(existing, node) < 0`).
    let insertPos = leftPos + 1;
    while (insertPos < this.nodes.length) {
      const other = this.nodes[insertPos]!;
      const otherOriginPos =
        other.originLeft === null
          ? -1
          : this.nodes.findIndex((n) => idKey(n.id) === idKey(other.originLeft!));

      if (otherOriginPos < leftPos) break;
      if (otherOriginPos === leftPos && compareElemIdDesc(other.id, node.id) > 0) {
        break;
      }
      insertPos++;
    }

    this.nodes.splice(insertPos, 0, node);
    this.byKey.set(k, node);

    const waiting = this.pendingByOrigin.get(k);
    if (waiting) {
      this.pendingByOrigin.delete(k);
      for (const w of waiting) this.integrateNode(w);
    }
  }

  applyDelete(target: CrdtElementId): boolean {
    const n = this.byKey.get(idKey(target));
    if (!n || n.deleted) return false;
    n.deleted = true;
    return true;
  }

  applyMark(
    clock: CrdtElementId,
    target: CrdtElementId,
    marks: Readonly<Record<string, unknown>>,
  ): boolean {
    const n = this.byKey.get(idKey(target));
    if (!n) return false;
    if (compareElemIdDesc(clock, n.markClock) <= 0) {
      n.marks = { ...n.marks, ...marks };
      n.markClock = clock;
    } else {
      for (const [mk, mv] of Object.entries(marks)) {
        if (!(mk in n.marks)) n.marks[mk] = mv;
      }
    }
    return true;
  }

  toString(): string {
    let out = '';
    for (const n of this.nodes) {
      if (!n.deleted) out += n.char;
    }
    return out;
  }

  toSpans(): Array<{ text: string; marks: Record<string, unknown> }> {
    const spans: Array<{ text: string; marks: Record<string, unknown> }> = [];
    for (const n of this.nodes) {
      if (n.deleted) continue;
      const cleanMarks: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(n.marks)) {
        if (v !== null && v !== false && v !== undefined) cleanMarks[k] = v;
      }
      const prev = spans[spans.length - 1];
      if (prev && JSON.stringify(prev.marks) === JSON.stringify(cleanMarks)) {
        prev.text += n.char;
      } else {
        spans.push({ text: n.char, marks: cleanMarks });
      }
    }
    return spans;
  }

  createCursor(index: number, assoc: 'before' | 'after' = 'after'): RelativeCursor {
    if (assoc === 'after') {
      if (index <= 0) return { anchor: null, assoc: 'after' };
      return { anchor: this.originForInsertAt(index), assoc: 'after' };
    }
    const rightElem = this.visibleElementAt(index);
    return { anchor: rightElem, assoc: 'before' };
  }

  resolveCursor(cursor: RelativeCursor): number {
    if (cursor.anchor === null) {
      return cursor.assoc === 'after' ? 0 : this.visibleLength;
    }
    const ak = idKey(cursor.anchor);
    let visibleBefore = 0;
    for (const n of this.nodes) {
      if (idKey(n.id) === ak) {
        if (cursor.assoc === 'before') return visibleBefore;
        return n.deleted ? visibleBefore : visibleBefore + 1;
      }
      if (!n.deleted) visibleBefore++;
    }
    return visibleBefore;
  }
}

interface OrMapEntry {
  /** `tagKey -> { id, value }` active concurrent writes not yet observed-removed. */
  tags: Map<string, { id: CrdtElementId; value: unknown }>;
  removedTags: Set<string>;
}

function splitPath(p: string | readonly string[]): string[] {
  if (Array.isArray(p)) return p.map((s) => String(s));
  return String(p)
    .split('.')
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Pure in-memory CRDT document engine used both standalone and backed by `FirebirdDatabase`. */
export function createInMemoryCrdtDoc(docId: string, peerId = 'peer_1') {
  let localSeq = 0;
  const stateVector = new Map<string, number>();
  const opLog: CrdtOp[] = [];
  const seenOps = new Set<string>();
  const rgaFields = new Map<string, RgaSequence>();
  const orMap = new Map<string, OrMapEntry>();

  const nextId = (): CrdtElementId => {
    let maxKnown = localSeq;
    for (const v of stateVector.values()) {
      if (v > maxKnown) maxKnown = v;
    }
    localSeq = maxKnown + 1;
    stateVector.set(peerId, localSeq);
    return { peer: peerId, seq: localSeq };
  };

  const getRga = (field: string): RgaSequence => {
    let seq = rgaFields.get(field);
    if (!seq) {
      seq = new RgaSequence();
      rgaFields.set(field, seq);
    }
    return seq;
  };

  const getOrCreateMapEntry = (pathKey: string): OrMapEntry => {
    let entry = orMap.get(pathKey);
    if (!entry) {
      entry = { tags: new Map(), removedTags: new Set() };
      orMap.set(pathKey, entry);
    }
    return entry;
  };

  const applyOpInternal = (op: CrdtOp): boolean => {
    const k = idKey(op.id);
    if (seenOps.has(k)) return false;
    seenOps.add(k);
    opLog.push(op);

    const prevPeerMax = stateVector.get(op.id.peer) ?? 0;
    if (op.id.seq > prevPeerMax) stateVector.set(op.id.peer, op.id.seq);
    if (op.id.seq > localSeq) localSeq = op.id.seq;

    switch (op.kind) {
      case 'rga_insert':
        getRga(op.field).applyInsert(op.id, op.originLeft, op.char, op.marks);
        break;
      case 'rga_delete':
        getRga(op.field).applyDelete(op.target);
        break;
      case 'rga_mark':
        getRga(op.field).applyMark(op.id, op.target, op.marks);
        break;
      case 'map_set': {
        const pk = op.path.join('.');
        const entry = getOrCreateMapEntry(pk);
        for (const ow of op.overwrites) {
          entry.removedTags.add(ow);
          entry.tags.delete(ow);
        }
        if (!entry.removedTags.has(k)) {
          entry.tags.set(k, { id: op.id, value: op.value });
        }
        break;
      }
      case 'map_del': {
        const pk = op.path.join('.');
        const entry = getOrCreateMapEntry(pk);
        for (const tag of op.observedTags) {
          entry.removedTags.add(tag);
          entry.tags.delete(tag);
        }
        break;
      }
    }
    return true;
  };

  const resolveOrMapValue = (entry: OrMapEntry | undefined): { exists: boolean; value: unknown } => {
    if (!entry || entry.tags.size === 0) return { exists: false, value: undefined };
    let winner: { id: CrdtElementId; value: unknown } | null = null;
    for (const candidate of entry.tags.values()) {
      if (!winner || compareElemIdDesc(candidate.id, winner.id) < 0) {
        winner = candidate;
      }
    }
    return winner ? { exists: true, value: winner.value } : { exists: false, value: undefined };
  };

  const textApi = (fieldName = 'content'): RgaTextField => {
    const seq = getRga(fieldName);
    return {
      field: fieldName,
      get length() {
        return seq.visibleLength;
      },
      toString: () => seq.toString(),
      toSpans: () => seq.toSpans(),
      insert(index: number, str: string, marks?: Readonly<Record<string, unknown>>) {
        const chars = Array.from(str);
        let origin = seq.originForInsertAt(index);
        for (const ch of chars) {
          const id = nextId();
          applyOpInternal({
            kind: 'rga_insert',
            field: fieldName,
            id,
            originLeft: origin,
            char: ch,
            ...(marks ? { marks } : {}),
          });
          origin = id;
        }
      },
      delete(index: number, count = 1) {
        const targets: CrdtElementId[] = [];
        for (let i = 0; i < count; i++) {
          const elem = seq.visibleElementAt(index + i);
          if (elem) targets.push(elem);
        }
        for (const target of targets) {
          applyOpInternal({
            kind: 'rga_delete',
            field: fieldName,
            id: nextId(),
            target,
          });
        }
      },
      format(index: number, count: number, marks: Readonly<Record<string, unknown>>) {
        for (let i = 0; i < count; i++) {
          const target = seq.visibleElementAt(index + i);
          if (target) {
            applyOpInternal({
              kind: 'rga_mark',
              field: fieldName,
              id: nextId(),
              target,
              marks,
            });
          }
        }
      },
      createRelativeCursor: (idx, assoc = 'after') => seq.createCursor(idx, assoc),
      resolveRelativeCursor: (cur) => seq.resolveCursor(cur),
    };
  };

  return {
    docId,
    peerId,
    get opCount() {
      return opLog.length;
    },
    get totalTextLength() {
      let len = 0;
      for (const r of rgaFields.values()) len += r.visibleLength;
      return len;
    },
    text: textApi,
    setPath(pathInput: string | readonly string[], value: unknown) {
      const p = splitPath(pathInput);
      const pk = p.join('.');
      const existing = orMap.get(pk);
      const overwrites = existing ? [...existing.tags.keys()] : [];
      applyOpInternal({
        kind: 'map_set',
        path: p,
        id: nextId(),
        value,
        overwrites,
      });
    },
    getPath(pathInput: string | readonly string[]): unknown {
      const pk = splitPath(pathInput).join('.');
      return resolveOrMapValue(orMap.get(pk)).value;
    },
    deletePath(pathInput: string | readonly string[]) {
      const p = splitPath(pathInput);
      const prefix = p.join('.');
      for (const [k, entry] of orMap.entries()) {
        if (k === prefix || k.startsWith(`${prefix}.`)) {
          const observedTags = [...entry.tags.keys()];
          if (observedTags.length > 0) {
            applyOpInternal({
              kind: 'map_del',
              path: splitPath(k),
              id: nextId(),
              observedTags,
            });
          }
        }
      }
    },
    toJSON(): Record<string, unknown> {
      const root: Record<string, unknown> = {};
      for (const [fName, rga] of rgaFields.entries()) {
        root[fName] = rga.toString();
      }
      for (const [pk, entry] of orMap.entries()) {
        const res = resolveOrMapValue(entry);
        if (!res.exists) continue;
        const segs = pk.split('.');
        let cur: Record<string, unknown> = root;
        for (let i = 0; i < segs.length - 1; i++) {
          const s = segs[i]!;
          if (typeof cur[s] !== 'object' || cur[s] === null || Array.isArray(cur[s])) {
            cur[s] = {};
          }
          cur = cur[s] as Record<string, unknown>;
        }
        cur[segs[segs.length - 1]!] = res.value;
      }
      return root;
    },
    encodeStateVector(): Uint8Array {
      const obj: Record<string, number> = {};
      for (const [p, s] of stateVector.entries()) obj[p] = s;
      return textEnc.encode(JSON.stringify(obj));
    },
    encodeUpdateSince(remoteSvBytes?: Uint8Array): Uint8Array {
      let remoteSv: Record<string, number> = {};
      if (remoteSvBytes && remoteSvBytes.byteLength > 0) {
        remoteSv = JSON.parse(textDec.decode(remoteSvBytes)) as Record<string, number>;
      }
      const delta = opLog.filter((op) => op.id.seq > (remoteSv[op.id.peer] ?? 0));
      return textEnc.encode(JSON.stringify(delta));
    },
    applyUpdate(updateBytes: Uint8Array): { appliedOps: number } {
      if (updateBytes.byteLength === 0) return { appliedOps: 0 };
      const ops = JSON.parse(textDec.decode(updateBytes)) as CrdtOp[];
      let appliedOps = 0;
      for (const op of ops) {
        if (applyOpInternal(op)) appliedOps++;
      }
      return { appliedOps };
    },
    serializeFullOpsJson(): string {
      return JSON.stringify(opLog);
    },
    loadOpsJson(json: string): void {
      if (!json) return;
      const ops = JSON.parse(json) as CrdtOp[];
      for (const op of ops) applyOpInternal(op);
    },
  };
}

function cdCol(row: Record<string, unknown>, col: string): unknown {
  const u = col.toUpperCase();
  if (u in row) return row[u];
  const l = col.toLowerCase();
  if (l in row) return row[l];
  return undefined;
}

async function execCdSql(
  db: CrdtDocDatabase,
  sql: string,
  params: QueryParams = [],
): Promise<void> {
  if (typeof db.execute === 'function') await db.execute(sql, params);
  else if (typeof db.exec === 'function') await db.exec(sql, params);
  else await db.query(sql, params);
}

/** Read persisted `FB_CRDT_DOCS$` summaries without mutating schema (`M33 Item 5`). */
export async function fetchPersistedCrdtDocs(
  db: CrdtDocDatabase,
  docsTable = DEFAULT_CRDT_DOCS_TABLE,
): Promise<PersistedCrdtDocSummary[]> {
  const tblUpper = docsTable.trim().toUpperCase();
  const chk = await db.query<Record<string, unknown>>(
    'SELECT COUNT(*) AS CNT FROM RDB$RELATIONS WHERE TRIM(RDB$RELATION_NAME) = ?',
    [tblUpper],
  );
  if (Number(cdCol(chk.rows[0] ?? {}, 'CNT') ?? 0) === 0) return [];
  const res = await db.query<Record<string, unknown>>(
    `SELECT "DOC_ID", "PEER_ID", "OP_COUNT", "TEXT_LENGTH", "UPDATED_AT_MS"
       FROM "${tblUpper}" ORDER BY "DOC_ID" ASC`,
  );
  return res.rows.map((r) => ({
    docId: String(cdCol(r, 'DOC_ID') ?? '').trim(),
    peerId: String(cdCol(r, 'PEER_ID') ?? '').trim(),
    opCount: Number(cdCol(r, 'OP_COUNT') ?? 0),
    textLength: Number(cdCol(r, 'TEXT_LENGTH') ?? 0),
    updatedAtMs: Number(cdCol(r, 'UPDATED_AT_MS') ?? 0),
  }));
}

/**
 * Create or hydrate a persistent collaborative `RGA` + `OR-Map` CRDT document (`M33 Item 1`).
 */
export async function createCollaborativeDoc(
  db: CrdtDocDatabase,
  options: CreateCollaborativeDocOptions,
): Promise<CollaborativeDocHandle> {
  const docId = options.docId.trim();
  const peerId = options.peerId ?? `peer_${Math.random().toString(36).slice(2, 8)}`;
  const persist = options.persist !== false;
  const tblUpper = (options.docsTable ?? DEFAULT_CRDT_DOCS_TABLE).trim().toUpperCase();

  const mem = createInMemoryCrdtDoc(docId, peerId);

  const ensureTable = async (): Promise<void> => {
    if (!persist) return;
    const chk = await db.query<Record<string, unknown>>(
      'SELECT COUNT(*) AS CNT FROM RDB$RELATIONS WHERE TRIM(RDB$RELATION_NAME) = ?',
      [tblUpper],
    );
    if (Number(cdCol(chk.rows[0] ?? {}, 'CNT') ?? 0) === 0) {
      await execCdSql(
        db,
        `CREATE TABLE "${tblUpper}" (
          "DOC_ID" VARCHAR(128) NOT NULL PRIMARY KEY,
          "PEER_ID" VARCHAR(64) NOT NULL,
          "OP_COUNT" INTEGER NOT NULL,
          "TEXT_LENGTH" INTEGER NOT NULL,
          "OPS_JSON" BLOB SUB_TYPE TEXT NOT NULL,
          "UPDATED_AT_MS" BIGINT NOT NULL
        )`,
      );
    }
  };

  const save = async (): Promise<void> => {
    if (!persist) return;
    await ensureTable();
    await execCdSql(
      db,
      `UPDATE OR INSERT INTO "${tblUpper}" (
        "DOC_ID", "PEER_ID", "OP_COUNT", "TEXT_LENGTH", "OPS_JSON", "UPDATED_AT_MS"
      ) VALUES (?, ?, ?, ?, ?, ?) MATCHING ("DOC_ID")`,
      [
        docId,
        peerId,
        mem.opCount,
        mem.totalTextLength,
        mem.serializeFullOpsJson(),
        Date.now(),
      ],
    );
  };

  if (persist) {
    await ensureTable();
    const existing = await db.query<Record<string, unknown>>(
      `SELECT "OPS_JSON" FROM "${tblUpper}" WHERE "DOC_ID" = ?`,
      [docId],
    );
    if (existing.rows.length > 0) {
      const rawOps = String(cdCol(existing.rows[0]!, 'OPS_JSON') ?? '');
      mem.loadOpsJson(rawOps);
    } else {
      await save();
    }
  }

  return {
    docId,
    peerId,
    get opCount() {
      return mem.opCount;
    },
    text: (f) => mem.text(f),
    setPath: (p, v) => mem.setPath(p, v),
    getPath: (p) => mem.getPath(p),
    deletePath: (p) => mem.deletePath(p),
    toJSON: () => mem.toJSON(),
    encodeStateVector: () => mem.encodeStateVector(),
    encodeUpdateSince: (sv) => mem.encodeUpdateSince(sv),
    applyUpdate: (u) => mem.applyUpdate(u),
    save,
  };
}

/**
 * Replication conflict resolver that merges serialized CRDT op-log columns
 * (`rga-ops` / `crdt-doc`) automatically during `replicateDatabases()` (`M33 Item 1`).
 */
export function createRichCrdtConflictResolver(
  tableColumns: Readonly<Record<string, Readonly<Record<string, 'crdt-ops'>>>>,
): (ctx: ReplicationConflictContext) => ReplicationConflictResolution {
  return (ctx: ReplicationConflictContext): ReplicationConflictResolution => {
    const tblUpper = ctx.incoming.table.toUpperCase();
    const colCfg =
      tableColumns[ctx.incoming.table] ??
      tableColumns[tblUpper] ??
      tableColumns[tblUpper.toLowerCase()];
    if (!colCfg || !ctx.localRow || !ctx.incoming.after) {
      return 'remote-wins';
    }
    const mergedRow: Record<string, unknown> = { ...ctx.localRow, ...ctx.incoming.after };
    for (const [col, strategy] of Object.entries(colCfg)) {
      if (strategy !== 'crdt-ops') continue;
      const cu = col.toUpperCase();
      const localOps = ctx.localRow[cu] ?? ctx.localRow[col];
      const remoteOps = ctx.incoming.after[cu] ?? ctx.incoming.after[col];
      if (typeof localOps === 'string' && typeof remoteOps === 'string') {
        const doc = createInMemoryCrdtDoc('conflict_merge', 'resolver');
        doc.loadOpsJson(localOps);
        doc.loadOpsJson(remoteOps);
        const outKey = cu in mergedRow ? cu : col;
        mergedRow[outKey] = doc.serializeFullOpsJson();
      }
    }
    return { action: 'merge', row: mergedRow };
  };
}
