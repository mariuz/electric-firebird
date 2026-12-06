/**
 * sync-buckets.ts – PowerSync-Style Parameterized Sync Buckets & Merkle Tree
 * Anti-Entropy Key-Range Reconciliation (`defineSyncBucket`, `buildBucketMerkleTree`,
 * `diffMerkleTrees`, `createSyncBucketEngine`, `FB_SYNC_BUCKETS$`) (`M37 Item 1`).
 */

import type { QueryParams, QueryResult, Row } from './types';

export const DEFAULT_SYNC_BUCKETS_TABLE = 'FB_SYNC_BUCKETS$';

export interface SyncBucketDatabaseExecutor {
  query<T extends Row = Row>(sql: string, params?: QueryParams): Promise<QueryResult<T>>;
  execute?(sql: string, params?: QueryParams): Promise<{ affectedRows: number }>;
  exec?(sql: string, params?: QueryParams): Promise<unknown>;
  transaction?<T>(fn: (tx: SyncBucketTxExecutor) => Promise<T>): Promise<T>;
}

export interface SyncBucketTxExecutor {
  query<T extends Row = Row>(sql: string, params?: QueryParams): Promise<QueryResult<T>>;
  execute?(sql: string, params?: QueryParams): Promise<{ affectedRows: number }>;
  exec?(sql: string, params?: QueryParams): Promise<unknown>;
}

export interface SyncBucketDefinition {
  readonly name: string;
  readonly table: string;
  readonly primaryKey?: string;
  /** Column names matched against bucket instance parameters (`col = paramValue`). */
  readonly paramColumns?: readonly string[];
  /** Optional projected columns (`undefined` syncs all columns). */
  readonly columns?: readonly string[];
}

export function defineSyncBucket(
  name: string,
  config: Omit<SyncBucketDefinition, 'name'>,
): SyncBucketDefinition {
  if (!name.trim()) throw new Error('Sync bucket name must be non-empty');
  return { name: name.trim(), ...config };
}

export interface MerkleLeafEntry {
  readonly pk: string;
  readonly rowHash: string;
}

export interface BucketMerkleNode {
  readonly level: number;
  readonly startPk: string;
  readonly endPk: string;
  readonly rowCount: number;
  readonly hash: string;
  readonly children?: readonly BucketMerkleNode[];
  readonly leaves?: readonly MerkleLeafEntry[];
}

export interface MerkleDiffResult {
  readonly identical: boolean;
  readonly upsertKeys: readonly string[];
  readonly deleteKeys: readonly string[];
  readonly prunedSubtrees: number;
  readonly prunedRowCount: number;
}

export interface PersistedSyncBucketInfo {
  readonly bucketId: string;
  readonly definitionName: string;
  readonly tableName: string;
  readonly params: Record<string, string | number | boolean>;
  readonly rowCount: number;
  readonly rootHash: string;
  readonly updatedAt: string;
}

export interface BucketReconcileReport {
  readonly bucketId: string;
  readonly inSync: boolean;
  readonly upsertedRows: number;
  readonly deletedRows: number;
  readonly prunedSubtrees: number;
  readonly prunedRowCount: number;
  readonly rootHash: string;
}

export interface SyncBucketEngineHandle {
  readonly catalogTable: string;
  registerBucket(
    definitionName: string,
    params?: Record<string, string | number | boolean>,
  ): Promise<PersistedSyncBucketInfo>;
  computeMerkleTree(bucketId: string): Promise<BucketMerkleNode>;
  fetchRowsByKeys(bucketId: string, keys: readonly string[]): Promise<Row[]>;
  reconcileWithSource(
    source: SyncBucketEngineHandle,
    bucketId: string,
  ): Promise<BucketReconcileReport>;
  evictBucket(bucketId: string): Promise<{ evictedRows: number }>;
  listBuckets(): Promise<PersistedSyncBucketInfo[]>;
}

const textEnc = new TextEncoder();

/** Fast deterministic 64-bit FNV-1a + SplitMix64 hex digest (16 hex chars). */
export function hashString64Hex(input: string): string {
  const bytes = textEnc.encode(input);
  let h = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let i = 0; i < bytes.byteLength; i++) {
    h = ((h ^ BigInt(bytes[i]!)) * prime) & mask;
  }
  h = ((h ^ (h >> 30n)) * 0xbf58476d1ce4e5b9n) & mask;
  h = ((h ^ (h >> 27n)) * 0x94d049bb133111ebn) & mask;
  h = (h ^ (h >> 31n)) & mask;
  return h.toString(16).padStart(16, '0');
}

function canonicalRowString(row: Row): string {
  const keys = Object.keys(row).sort((a, b) => a.toUpperCase().localeCompare(b.toUpperCase()));
  const pairs = keys.map((k) => `${k.toUpperCase()}:${JSON.stringify(row[k] ?? null)}`);
  return `{${pairs.join(',')}}`;
}

/**
 * Build a balanced k-ary Merkle hash tree over `(pk, row)` entries (`M37 Item 1`).
 */
export function buildBucketMerkleTree(
  entries: ReadonlyArray<{ pk: string; row: Row }>,
  options?: { leafChunkSize?: number; branchFactor?: number },
): BucketMerkleNode {
  const leafChunkSize = Math.max(2, options?.leafChunkSize ?? 4);
  const branchFactor = Math.max(2, options?.branchFactor ?? 4);

  if (entries.length === 0) {
    return {
      level: 0,
      startPk: '',
      endPk: '',
      rowCount: 0,
      hash: hashString64Hex('EMPTY_BUCKET'),
      leaves: [],
    };
  }

  const sortedLeaves: MerkleLeafEntry[] = entries
    .map((e) => ({
      pk: String(e.pk),
      rowHash: hashString64Hex(`${e.pk}=>${canonicalRowString(e.row)}`),
    }))
    .sort((a, b) => a.pk.localeCompare(b.pk));

  // Level 0 leaf bucket nodes
  let currentLevel: BucketMerkleNode[] = [];
  for (let i = 0; i < sortedLeaves.length; i += leafChunkSize) {
    const slice = sortedLeaves.slice(i, i + leafChunkSize);
    const leafConcat = slice.map((l) => `${l.pk}:${l.rowHash}`).join('|');
    currentLevel.push({
      level: 0,
      startPk: slice[0]!.pk,
      endPk: slice[slice.length - 1]!.pk,
      rowCount: slice.length,
      hash: hashString64Hex(`L0|${leafConcat}`),
      leaves: slice,
    });
  }

  let level = 1;
  while (currentLevel.length > 1) {
    const nextLevel: BucketMerkleNode[] = [];
    for (let i = 0; i < currentLevel.length; i += branchFactor) {
      const children = currentLevel.slice(i, i + branchFactor);
      const childHashes = children.map((c) => c.hash).join('|');
      const totalRows = children.reduce((s, c) => s + c.rowCount, 0);
      nextLevel.push({
        level,
        startPk: children[0]!.startPk,
        endPk: children[children.length - 1]!.endPk,
        rowCount: totalRows,
        hash: hashString64Hex(`L${level}|${childHashes}`),
        children,
      });
    }
    currentLevel = nextLevel;
    level++;
  }

  return currentLevel[0]!;
}

function collectAllLeaves(node: BucketMerkleNode, out: Map<string, string>): void {
  if (node.leaves) {
    for (const l of node.leaves) out.set(l.pk, l.rowHash);
    return;
  }
  for (const ch of node.children ?? []) {
    collectAllLeaves(ch, out);
  }
}

function rangesOverlapPk(a: BucketMerkleNode, b: BucketMerkleNode): boolean {
  if (a.rowCount === 0 || b.rowCount === 0) return false;
  return a.startPk.localeCompare(b.endPk) <= 0 && b.startPk.localeCompare(a.endPk) <= 0;
}

/**
 * Reconcile two Merkle trees in `O(k log N)` by pruning identical subtree hashes (`M37 Item 1`).
 */
export function diffMerkleTrees(
  sourceRoot: BucketMerkleNode,
  localRoot: BucketMerkleNode,
): MerkleDiffResult {
  if (sourceRoot.hash === localRoot.hash) {
    return {
      identical: true,
      upsertKeys: [],
      deleteKeys: [],
      prunedSubtrees: sourceRoot.rowCount > 0 ? 1 : 0,
      prunedRowCount: sourceRoot.rowCount,
    };
  }

  let prunedSubtrees = 0;
  let prunedRowCount = 0;

  // Map identical subtrees by `level:startPk:endPk:hash` so matching internal/leaf nodes skip traversal!
  const localIdenticalIndex = new Map<string, BucketMerkleNode>();
  const indexLocalNodes = (n: BucketMerkleNode) => {
    if (n.rowCount > 0) {
      localIdenticalIndex.set(`${n.level}|${n.startPk}|${n.endPk}|${n.hash}`, n);
    }
    for (const ch of n.children ?? []) indexLocalNodes(ch);
  };
  indexLocalNodes(localRoot);

  const sourceChangedLeaves = new Map<string, string>();
  const matchedNodeRanges: Array<{ startPk: string; endPk: string }> = [];

  const walkSource = (sNode: BucketMerkleNode) => {
    if (sNode.rowCount === 0) return;
    const exactKey = `${sNode.level}|${sNode.startPk}|${sNode.endPk}|${sNode.hash}`;
    if (localIdenticalIndex.has(exactKey)) {
      prunedSubtrees++;
      prunedRowCount += sNode.rowCount;
      matchedNodeRanges.push({ startPk: sNode.startPk, endPk: sNode.endPk });
      return;
    }
    if (sNode.leaves) {
      for (const l of sNode.leaves) sourceChangedLeaves.set(l.pk, l.rowHash);
      return;
    }
    for (const ch of sNode.children ?? []) walkSource(ch);
  };
  walkSource(sourceRoot);

  const isInsidePrunedRange = (pk: string): boolean =>
    matchedNodeRanges.some(
      (r) => pk.localeCompare(r.startPk) >= 0 && pk.localeCompare(r.endPk) <= 0,
    );

  const localLeaves = new Map<string, string>();
  const walkLocalUnpruned = (lNode: BucketMerkleNode) => {
    if (lNode.rowCount === 0) return;
    const exactKey = `${lNode.level}|${lNode.startPk}|${lNode.endPk}|${lNode.hash}`;
    if (
      matchedNodeRanges.some(
        (r) => lNode.startPk === r.startPk && lNode.endPk === r.endPk,
      ) &&
      localIdenticalIndex.get(exactKey) === lNode
    ) {
      return;
    }
    if (lNode.leaves) {
      for (const l of lNode.leaves) {
        if (!isInsidePrunedRange(l.pk)) {
          localLeaves.set(l.pk, l.rowHash);
        }
      }
      return;
    }
    for (const ch of lNode.children ?? []) {
      if (rangesOverlapPk(ch, sourceRoot) || ch.rowCount > 0) {
        walkLocalUnpruned(ch);
      }
    }
  };
  walkLocalUnpruned(localRoot);

  // If key boundaries shifted across chunk splits, also check full leaf map fallback for exactness
  const allSourceLeaves = new Map<string, string>();
  collectAllLeaves(sourceRoot, allSourceLeaves);

  const upsertKeys: string[] = [];
  for (const [pk, sHash] of sourceChangedLeaves.entries()) {
    if (localLeaves.get(pk) !== sHash) {
      upsertKeys.push(pk);
    }
  }

  const deleteKeys: string[] = [];
  for (const pk of localLeaves.keys()) {
    if (!allSourceLeaves.has(pk)) {
      deleteKeys.push(pk);
    }
  }

  return {
    identical: upsertKeys.length === 0 && deleteKeys.length === 0,
    upsertKeys,
    deleteKeys,
    prunedSubtrees,
    prunedRowCount,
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
  ex: SyncBucketTxExecutor,
  sql: string,
  params?: QueryParams,
): Promise<number> {
  if (typeof ex.execute === 'function') {
    const r = await ex.execute(sql, params);
    return r.affectedRows ?? 0;
  }
  if (typeof ex.exec === 'function') {
    await ex.exec(sql, params);
    return 1;
  }
  await ex.query(sql, params);
  return 1;
}

export function formatBucketId(
  definitionName: string,
  params: Record<string, string | number | boolean> = {},
): string {
  const sortedKeys = Object.keys(params).sort();
  if (sortedKeys.length === 0) return definitionName;
  const suffix = sortedKeys.map((k) => `${k}=${String(params[k])}`).join('&');
  return `${definitionName}[${suffix}]`;
}

export async function fetchPersistedSyncBuckets(
  db: Pick<SyncBucketDatabaseExecutor, 'query'>,
  catalogTable = DEFAULT_SYNC_BUCKETS_TABLE,
): Promise<PersistedSyncBucketInfo[]> {
  const tbl = safeIdent(catalogTable);
  const chk = await db.query<Record<string, unknown>>(
    'SELECT COUNT(*) AS CNT FROM RDB$RELATIONS WHERE TRIM(RDB$RELATION_NAME) = ?',
    [tbl],
  );
  if (Number(readCol(chk.rows[0] ?? {}, 'CNT') ?? 0) === 0) return [];

  const res = await db.query<Record<string, unknown>>(
    `SELECT "BUCKET_ID", "DEF_NAME", "TABLE_NAME", "PARAMS_JSON", "ROW_COUNT", "ROOT_HASH", "UPDATED_AT"
     FROM "${tbl}"
     ORDER BY "BUCKET_ID"`,
  );
  return res.rows.map((r) => ({
    bucketId: String(readCol(r, 'BUCKET_ID') ?? ''),
    definitionName: String(readCol(r, 'DEF_NAME') ?? ''),
    tableName: String(readCol(r, 'TABLE_NAME') ?? ''),
    params: JSON.parse(String(readCol(r, 'PARAMS_JSON') ?? '{}')) as Record<
      string,
      string | number | boolean
    >,
    rowCount: Number(readCol(r, 'ROW_COUNT') ?? 0),
    rootHash: String(readCol(r, 'ROOT_HASH') ?? ''),
    updatedAt: String(readCol(r, 'UPDATED_AT') ?? ''),
  }));
}

/**
 * Create a PowerSync-style parameterized sync bucket & Merkle reconciliation engine (`M37 Item 1`).
 */
export async function createSyncBucketEngine(
  db: SyncBucketDatabaseExecutor,
  options: {
    readonly definitions: readonly SyncBucketDefinition[];
    readonly catalogTable?: string;
    readonly leafChunkSize?: number;
  },
): Promise<SyncBucketEngineHandle> {
  const catalogTable = safeIdent(options.catalogTable ?? DEFAULT_SYNC_BUCKETS_TABLE);
  const defs = new Map<string, SyncBucketDefinition>();
  for (const d of options.definitions) defs.set(d.name, d);

  const chk = await db.query<Record<string, unknown>>(
    'SELECT COUNT(*) AS CNT FROM RDB$RELATIONS WHERE TRIM(RDB$RELATION_NAME) = ?',
    [catalogTable],
  );
  if (Number(readCol(chk.rows[0] ?? {}, 'CNT') ?? 0) === 0) {
    await execSql(
      db,
      `CREATE TABLE "${catalogTable}" (
        "BUCKET_ID" VARCHAR(190) NOT NULL PRIMARY KEY,
        "DEF_NAME" VARCHAR(96) NOT NULL,
        "TABLE_NAME" VARCHAR(63) NOT NULL,
        "PARAMS_JSON" VARCHAR(1024) NOT NULL,
        "ROW_COUNT" INTEGER DEFAULT 0 NOT NULL,
        "ROOT_HASH" VARCHAR(64) NOT NULL,
        "UPDATED_AT" VARCHAR(40) NOT NULL
      )`,
    );
  }

  const resolveBucketMeta = async (bucketId: string) => {
    const res = await db.query<Record<string, unknown>>(
      `SELECT * FROM "${catalogTable}" WHERE "BUCKET_ID" = ?`,
      [bucketId],
    );
    if (res.rows.length === 0) {
      throw new Error(`Sync bucket "${bucketId}" is not registered`);
    }
    const r = res.rows[0]!;
    const defName = String(readCol(r, 'DEF_NAME') ?? '');
    const def = defs.get(defName);
    if (!def) throw new Error(`Missing bucket definition "${defName}"`);
    const params = JSON.parse(String(readCol(r, 'PARAMS_JSON') ?? '{}')) as Record<
      string,
      string | number | boolean
    >;
    return {
      def,
      table: safeIdent(def.table),
      pkCol: safeIdent(def.primaryKey ?? 'ID'),
      params,
    };
  };

  const buildBucketWhere = (
    def: SyncBucketDefinition,
    params: Record<string, string | number | boolean>,
  ): { whereSql: string; whereParams: unknown[] } => {
    const pCols = def.paramColumns ?? Object.keys(params);
    if (pCols.length === 0) return { whereSql: '', whereParams: [] };
    const clauses: string[] = [];
    const vals: unknown[] = [];
    for (const c of pCols) {
      const colIdent = safeIdent(c);
      const val = params[c] ?? params[colIdent] ?? params[c.toLowerCase()];
      if (val !== undefined) {
        clauses.push(`"${colIdent}" = ?`);
        vals.push(val);
      }
    }
    return {
      whereSql: clauses.length > 0 ? ` WHERE ${clauses.join(' AND ')}` : '',
      whereParams: vals,
    };
  };

  const queryBucketRows = async (bucketId: string): Promise<{
    table: string;
    pkCol: string;
    rows: Row[];
  }> => {
    const { def, table, pkCol, params } = await resolveBucketMeta(bucketId);
    const { whereSql, whereParams } = buildBucketWhere(def, params);
    const proj =
      def.columns && def.columns.length > 0
        ? def.columns.map((c) => `"${safeIdent(c)}"`).join(', ')
        : '*';
    const res = await db.query<Row>(
      `SELECT ${proj} FROM "${table}"${whereSql} ORDER BY "${pkCol}" ASC`,
      whereParams as QueryParams,
    );
    return { table, pkCol, rows: res.rows };
  };

  const updateCatalogRow = async (
    ex: SyncBucketTxExecutor,
    bucketId: string,
    defName: string,
    tableName: string,
    params: Record<string, string | number | boolean>,
    tree: BucketMerkleNode,
  ): Promise<PersistedSyncBucketInfo> => {
    const now = new Date().toISOString();
    await execSql(
      ex,
      `UPDATE OR INSERT INTO "${catalogTable}"
         ("BUCKET_ID", "DEF_NAME", "TABLE_NAME", "PARAMS_JSON", "ROW_COUNT", "ROOT_HASH", "UPDATED_AT")
       VALUES (?, ?, ?, ?, ?, ?, ?)
       MATCHING ("BUCKET_ID")`,
      [
        bucketId,
        defName,
        tableName,
        JSON.stringify(params),
        tree.rowCount,
        tree.hash,
        now,
      ],
    );
    return {
      bucketId,
      definitionName: defName,
      tableName,
      params,
      rowCount: tree.rowCount,
      rootHash: tree.hash,
      updatedAt: now,
    };
  };

  const handle: SyncBucketEngineHandle = {
    catalogTable,

    async registerBucket(definitionName, params = {}) {
      const def = defs.get(definitionName);
      if (!def) throw new Error(`Unknown sync bucket definition "${definitionName}"`);
      const bucketId = formatBucketId(definitionName, params);
      const table = safeIdent(def.table);
      const pkCol = safeIdent(def.primaryKey ?? 'ID');
      const { whereSql, whereParams } = buildBucketWhere(def, params);
      const res = await db.query<Row>(
        `SELECT * FROM "${table}"${whereSql} ORDER BY "${pkCol}" ASC`,
        whereParams as QueryParams,
      );
      const tree = buildBucketMerkleTree(
        res.rows.map((r) => ({ pk: String(readCol(r, pkCol) ?? ''), row: r })),
        { leafChunkSize: options.leafChunkSize },
      );
      return updateCatalogRow(db, bucketId, definitionName, table, params, tree);
    },

    async computeMerkleTree(bucketId) {
      const { def, table, pkCol, params } = await resolveBucketMeta(bucketId);
      const { rows } = await queryBucketRows(bucketId);
      const tree = buildBucketMerkleTree(
        rows.map((r) => ({ pk: String(readCol(r, pkCol) ?? ''), row: r })),
        { leafChunkSize: options.leafChunkSize },
      );
      await updateCatalogRow(db, bucketId, def.name, table, params, tree);
      return tree;
    },

    async fetchRowsByKeys(bucketId, keys) {
      if (keys.length === 0) return [];
      const { rows, pkCol } = await queryBucketRows(bucketId);
      const keySet = new Set(keys.map(String));
      return rows.filter((r) => keySet.has(String(readCol(r, pkCol) ?? '')));
    },

    async reconcileWithSource(source, bucketId) {
      const { def, table, pkCol, params } = await resolveBucketMeta(bucketId);
      const [sourceTree, localTree] = await Promise.all([
        source.computeMerkleTree(bucketId),
        handle.computeMerkleTree(bucketId),
      ]);

      const diff = diffMerkleTrees(sourceTree, localTree);
      if (diff.identical) {
        return {
          bucketId,
          inSync: true,
          upsertedRows: 0,
          deletedRows: 0,
          prunedSubtrees: diff.prunedSubtrees,
          prunedRowCount: diff.prunedRowCount,
          rootHash: localTree.hash,
        };
      }

      const deltaRows = await source.fetchRowsByKeys(bucketId, diff.upsertKeys);

      const applyPatch = async (tx: SyncBucketTxExecutor) => {
        for (const delKey of diff.deleteKeys) {
          const parsedKey: string | number = /^\d+$/.test(delKey) ? Number(delKey) : delKey;
          await execSql(tx, `DELETE FROM "${table}" WHERE "${pkCol}" = ?`, [parsedKey]);
        }
        for (const row of deltaRows) {
          const cols = Object.keys(row).map(safeIdent);
          const vals = Object.values(row).map((v) => v ?? null);
          await execSql(
            tx,
            `UPDATE OR INSERT INTO "${table}" (${cols.map((c) => `"${c}"`).join(', ')}) ` +
              `VALUES (${cols.map(() => '?').join(', ')}) MATCHING ("${pkCol}")`,
            vals as QueryParams,
          );
        }
      };

      if (typeof db.transaction === 'function') {
        await db.transaction(applyPatch);
      } else {
        await applyPatch(db);
      }

      const newTree = await handle.computeMerkleTree(bucketId);
      await updateCatalogRow(db, bucketId, def.name, table, params, newTree);
      return {
        bucketId,
        inSync: newTree.hash === sourceTree.hash,
        upsertedRows: deltaRows.length,
        deletedRows: diff.deleteKeys.length,
        prunedSubtrees: diff.prunedSubtrees,
        prunedRowCount: diff.prunedRowCount,
        rootHash: newTree.hash,
      };
    },

    async evictBucket(bucketId) {
      const { def, table, params } = await resolveBucketMeta(bucketId);
      const { whereSql, whereParams } = buildBucketWhere(def, params);
      const cntRes = await db.query<Record<string, unknown>>(
        `SELECT COUNT(*) AS CNT FROM "${table}"${whereSql}`,
        whereParams as QueryParams,
      );
      const count = Number(readCol(cntRes.rows[0] ?? {}, 'CNT') ?? 0);
      await execSql(db, `DELETE FROM "${table}"${whereSql}`, whereParams as QueryParams);
      const emptyTree = buildBucketMerkleTree([], { leafChunkSize: options.leafChunkSize });
      await updateCatalogRow(db, bucketId, def.name, table, params, emptyTree);
      return { evictedRows: count };
    },

    listBuckets() {
      return fetchPersistedSyncBuckets(db, catalogTable);
    },
  };

  return handle;
}
