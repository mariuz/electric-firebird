/**
 * cow-branch.ts – Neon / Dolt-Style Copy-on-Write Database Branching &
 * Three-Way Data Merge (`createCowPageStore`, `createBranchManager`, `FB_BRANCHES$`) (`M35 Item 2`).
 */

import type { QueryParams, QueryResult, Row } from './types';
import {
  createCowPageStore,
  type CowBranchStats,
  type CowPageStore,
} from './cow-page-store';

export { createCowPageStore, type CowBranchStats, type CowPageStore };

export const DEFAULT_BRANCHES_TABLE = 'FB_BRANCHES$';
export const DEFAULT_BRANCH_SNAPSHOTS_TABLE = 'FB_BRANCH_SNAPSHOTS$';

export interface BranchDatabaseExecutor {
  query<T extends Row = Row>(sql: string, params?: QueryParams): Promise<QueryResult<T>>;
  execute?(sql: string, params?: QueryParams): Promise<{ affectedRows: number }>;
  exec?(sql: string, params?: QueryParams): Promise<unknown>;
}

export interface PersistedDatabaseBranch {
  readonly name: string;
  readonly parentBranch: string | null;
  readonly headCommitId: string;
  readonly dirtyPages: number;
  readonly sharedPages: number;
  readonly tableCount: number;
  readonly isActive: boolean;
  readonly description: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface BranchRowChange {
  readonly pk: string;
  readonly before?: Record<string, unknown>;
  readonly after?: Record<string, unknown>;
}

export interface BranchTableDiff {
  readonly table: string;
  readonly inserted: readonly BranchRowChange[];
  readonly updated: readonly BranchRowChange[];
  readonly deleted: readonly BranchRowChange[];
}

export interface BranchDiffReport {
  readonly sourceBranch: string;
  readonly targetBranch: string;
  readonly hasChanges: boolean;
  readonly totalChanges: number;
  readonly tables: readonly BranchTableDiff[];
}

export interface BranchMergeConflict {
  readonly table: string;
  readonly pk: string;
  readonly column: string;
  readonly baseValue: unknown;
  readonly oursValue: unknown;
  readonly theirsValue: unknown;
}

export type BranchMergeStrategy = 'three-way' | 'ours' | 'theirs';

export interface MergeBranchOptions {
  readonly strategy?: BranchMergeStrategy;
  readonly resolveConflict?: (
    conflict: BranchMergeConflict,
  ) => unknown | { value: unknown } | 'ours' | 'theirs';
}

export interface BranchMergeReport {
  readonly merged: boolean;
  readonly sourceBranch: string;
  readonly targetBranch: string;
  readonly appliedTables: number;
  readonly autoMergedRows: number;
  readonly conflicts: readonly BranchMergeConflict[];
  readonly commitId: string | null;
}

export interface CreateBranchManagerOptions {
  readonly branchesTable?: string;
  readonly snapshotsTable?: string;
  readonly tables?: readonly string[];
  readonly pageSize?: number;
  readonly exportBytes?: () => Promise<Uint8Array>;
}

export interface BranchManagerHandle {
  readonly pageStore: CowPageStore;
  readonly activeBranch: string;
  createBranch(
    name: string,
    options?: { from?: string; description?: string },
  ): Promise<PersistedDatabaseBranch>;
  checkoutBranch(name: string): Promise<PersistedDatabaseBranch>;
  commitBranch(description?: string): Promise<PersistedDatabaseBranch>;
  listBranches(): Promise<PersistedDatabaseBranch[]>;
  diffBranch(sourceBranch: string, targetBranch?: string): Promise<BranchDiffReport>;
  mergeBranch(
    sourceBranch: string,
    targetBranch?: string,
    options?: MergeBranchOptions,
  ): Promise<BranchMergeReport>;
  deleteBranch(name: string): Promise<void>;
}

interface TableSnapshot {
  readonly table: string;
  readonly pkColumns: readonly string[];
  readonly columns: readonly string[];
  readonly rows: ReadonlyMap<string, Record<string, unknown>>;
}

type BranchStateMap = Map<string, TableSnapshot>;

function readCol(row: Record<string, unknown>, col: string): unknown {
  if (col in row) return row[col];
  const u = col.toUpperCase();
  if (u in row) return row[u];
  return row[col.toLowerCase()];
}

async function execSql(
  db: BranchDatabaseExecutor,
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

function normalizeUpperRow(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    out[k.toUpperCase()] = v;
  }
  return out;
}

function encodeSnapshotJson(state: BranchStateMap): string {
  const obj: Record<
    string,
    { pkColumns: readonly string[]; columns: readonly string[]; rows: Array<[string, Record<string, unknown>]> }
  > = {};
  for (const [tbl, snap] of state.entries()) {
    obj[tbl] = {
      pkColumns: snap.pkColumns,
      columns: snap.columns,
      rows: [...snap.rows.entries()],
    };
  }
  return JSON.stringify(obj);
}

function decodeSnapshotJson(json: string): BranchStateMap {
  const map: BranchStateMap = new Map();
  if (!json) return map;
  const parsed = JSON.parse(json) as Record<
    string,
    { pkColumns: string[]; columns: string[]; rows: Array<[string, Record<string, unknown>]> }
  >;
  for (const [tbl, entry] of Object.entries(parsed)) {
    map.set(tbl, {
      table: tbl,
      pkColumns: entry.pkColumns,
      columns: entry.columns,
      rows: new Map(entry.rows),
    });
  }
  return map;
}

function valuesEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if ((a === null || a === undefined) && (b === null || b === undefined)) return true;
  return JSON.stringify(a) === JSON.stringify(b);
}

function rowsEqual(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const k of keys) {
    if (!valuesEqual(a[k], b[k])) return false;
  }
  return true;
}

/**
 * Inspect persisted CoW database branches from `FB_BRANCHES$` (`M35 Item 2`).
 */
export async function fetchPersistedBranches(
  db: BranchDatabaseExecutor,
  branchesTable = DEFAULT_BRANCHES_TABLE,
): Promise<PersistedDatabaseBranch[]> {
  const chk = await db.query<Record<string, unknown>>(
    'SELECT COUNT(*) AS CNT FROM RDB$RELATIONS WHERE TRIM(RDB$RELATION_NAME) = ?',
    [branchesTable],
  );
  if (Number(readCol(chk.rows[0] ?? {}, 'CNT') ?? 0) === 0) return [];

  const res = await db.query<Record<string, unknown>>(
    `SELECT "BRANCH_NAME", "PARENT_BRANCH", "HEAD_COMMIT_ID", "DIRTY_PAGES", "SHARED_PAGES",
            "TABLE_COUNT", "IS_ACTIVE", "DESCRIPTION", "CREATED_AT", "UPDATED_AT"
     FROM "${branchesTable}"
     ORDER BY "CREATED_AT" ASC`,
  );
  return res.rows.map((r) => ({
    name: String(readCol(r, 'BRANCH_NAME') ?? ''),
    parentBranch:
      readCol(r, 'PARENT_BRANCH') != null ? String(readCol(r, 'PARENT_BRANCH')) : null,
    headCommitId: String(readCol(r, 'HEAD_COMMIT_ID') ?? ''),
    dirtyPages: Number(readCol(r, 'DIRTY_PAGES') ?? 0),
    sharedPages: Number(readCol(r, 'SHARED_PAGES') ?? 0),
    tableCount: Number(readCol(r, 'TABLE_COUNT') ?? 0),
    isActive: Number(readCol(r, 'IS_ACTIVE') ?? 0) === 1,
    description: String(readCol(r, 'DESCRIPTION') ?? ''),
    createdAt: String(readCol(r, 'CREATED_AT') ?? ''),
    updatedAt: String(readCol(r, 'UPDATED_AT') ?? ''),
  }));
}

/**
 * Create a Copy-on-Write (`CoW`) database branch manager with 3-way row/column merge (`M35 Item 2`).
 */
export async function createBranchManager(
  db: BranchDatabaseExecutor,
  options: CreateBranchManagerOptions = {},
): Promise<BranchManagerHandle> {
  const branchesTable = options.branchesTable ?? DEFAULT_BRANCHES_TABLE;
  const snapshotsTable = options.snapshotsTable ?? DEFAULT_BRANCH_SNAPSHOTS_TABLE;
  const pageStore = createCowPageStore({ pageSize: options.pageSize ?? 4096 });
  const textEncoder = new TextEncoder();

  const ensureCatalog = async (): Promise<void> => {
    const bChk = await db.query<Record<string, unknown>>(
      'SELECT COUNT(*) AS CNT FROM RDB$RELATIONS WHERE TRIM(RDB$RELATION_NAME) = ?',
      [branchesTable],
    );
    if (Number(readCol(bChk.rows[0] ?? {}, 'CNT') ?? 0) === 0) {
      await execSql(
        db,
        `CREATE TABLE "${branchesTable}" (
          "BRANCH_NAME" VARCHAR(128) NOT NULL PRIMARY KEY,
          "PARENT_BRANCH" VARCHAR(128),
          "HEAD_COMMIT_ID" VARCHAR(64) NOT NULL,
          "DIRTY_PAGES" INTEGER DEFAULT 0 NOT NULL,
          "SHARED_PAGES" INTEGER DEFAULT 0 NOT NULL,
          "TABLE_COUNT" INTEGER DEFAULT 0 NOT NULL,
          "IS_ACTIVE" SMALLINT DEFAULT 0 NOT NULL,
          "DESCRIPTION" VARCHAR(255),
          "CREATED_AT" VARCHAR(40) NOT NULL,
          "UPDATED_AT" VARCHAR(40) NOT NULL
        )`,
      );
    }

    const sChk = await db.query<Record<string, unknown>>(
      'SELECT COUNT(*) AS CNT FROM RDB$RELATIONS WHERE TRIM(RDB$RELATION_NAME) = ?',
      [snapshotsTable],
    );
    if (Number(readCol(sChk.rows[0] ?? {}, 'CNT') ?? 0) === 0) {
      await execSql(
        db,
        `CREATE TABLE "${snapshotsTable}" (
          "BRANCH_NAME" VARCHAR(128) NOT NULL PRIMARY KEY,
          "BASE_JSON" BLOB SUB_TYPE TEXT,
          "HEAD_JSON" BLOB SUB_TYPE TEXT
        )`,
      );
    }
  };

  await ensureCatalog();

  const discoverTrackedTables = async (): Promise<string[]> => {
    if (options.tables && options.tables.length > 0) {
      return options.tables.map((t) => t.trim().toUpperCase());
    }
    const res = await db.query<Record<string, unknown>>(
      `SELECT TRIM(RDB$RELATION_NAME) AS REL
       FROM RDB$RELATIONS
       WHERE COALESCE(RDB$SYSTEM_FLAG, 0) = 0
         AND RDB$VIEW_BLR IS NULL
       ORDER BY RDB$RELATION_NAME`,
    );
    return res.rows
      .map((r) => String(readCol(r, 'REL') ?? ''))
      .filter((n) => n.length > 0 && !n.endsWith('$') && !n.startsWith('RDB$') && !n.startsWith('MON$'));
  };

  const getPrimaryKeyColumns = async (table: string): Promise<string[]> => {
    const pkRes = await db.query<Record<string, unknown>>(
      `SELECT TRIM(s.RDB$FIELD_NAME) AS KNAME
       FROM RDB$RELATION_CONSTRAINTS c
       JOIN RDB$INDEX_SEGMENTS s ON s.RDB$INDEX_NAME = c.RDB$INDEX_NAME
       WHERE TRIM(c.RDB$RELATION_NAME) = ? AND c.RDB$CONSTRAINT_TYPE = 'PRIMARY KEY'
       ORDER BY s.RDB$FIELD_POSITION`,
      [table],
    );
    return pkRes.rows.map((r) => String(readCol(r, 'KNAME') ?? '')).filter(Boolean);
  };

  const getTableColumns = async (table: string): Promise<string[]> => {
    const colRes = await db.query<Record<string, unknown>>(
      `SELECT TRIM(RDB$FIELD_NAME) AS FNAME
       FROM RDB$RELATION_FIELDS
       WHERE TRIM(RDB$RELATION_NAME) = ?
       ORDER BY RDB$FIELD_POSITION`,
      [table],
    );
    return colRes.rows.map((r) => String(readCol(r, 'FNAME') ?? '')).filter(Boolean);
  };

  const captureWorkingState = async (): Promise<BranchStateMap> => {
    const tables = await discoverTrackedTables();
    const map: BranchStateMap = new Map();
    for (const tbl of tables) {
      const cols = await getTableColumns(tbl);
      const pkCols = await getPrimaryKeyColumns(tbl);
      const effectivePk = pkCols.length > 0 ? pkCols : cols.slice(0, 1);
      const qRes = await db.query<Record<string, unknown>>(`SELECT * FROM "${tbl}"`);
      const rows = new Map<string, Record<string, unknown>>();
      qRes.rows.forEach((raw, idx) => {
        const norm = normalizeUpperRow(raw);
        const pk =
          effectivePk.length > 0
            ? JSON.stringify(effectivePk.map((k) => norm[k] ?? null))
            : String(idx);
        rows.set(pk, norm);
      });
      map.set(tbl, { table: tbl, pkColumns: effectivePk, columns: cols, rows });
    }
    return map;
  };

  const applyStateToWorkingDb = async (state: BranchStateMap): Promise<void> => {
    for (const [tbl, snap] of state.entries()) {
      await execSql(db, `DELETE FROM "${tbl}"`);
      for (const row of snap.rows.values()) {
        const cols = snap.columns.filter((c) => c in row);
        if (cols.length === 0) continue;
        const vals = cols.map((c) => row[c] ?? null);
        await execSql(
          db,
          `INSERT INTO "${tbl}" (${cols.map((c) => `"${c}"`).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`,
          vals,
        );
      }
    }
  };

  const loadSnapshotRow = async (
    branch: string,
  ): Promise<{ base: BranchStateMap; head: BranchStateMap }> => {
    const res = await db.query<Record<string, unknown>>(
      `SELECT "BASE_JSON", "HEAD_JSON" FROM "${snapshotsTable}" WHERE "BRANCH_NAME" = ?`,
      [branch],
    );
    if (res.rows.length === 0) {
      throw new Error(`Unknown database branch: ${branch}`);
    }
    const r = res.rows[0]!;
    return {
      base: decodeSnapshotJson(String(readCol(r, 'BASE_JSON') ?? '')),
      head: decodeSnapshotJson(String(readCol(r, 'HEAD_JSON') ?? '')),
    };
  };

  const syncCowPages = async (branch: string, encodedState: string): Promise<CowBranchStats> => {
    const rawBytes = options.exportBytes
      ? await options.exportBytes()
      : textEncoder.encode(encodedState.padEnd(Math.max(8192, encodedState.length), '\0'));
    pageStore.importBytes(branch, rawBytes);
    return pageStore.stats(branch);
  };

  let commitSeq = 1;
  const nextCommitId = () => `c_${Date.now().toString(36)}_${commitSeq++}`;

  // Bootstrap `main` if not already persisted
  const existingBranches = await fetchPersistedBranches(db, branchesTable);
  let activeBranch = existingBranches.find((b) => b.isActive)?.name ?? 'main';

  if (existingBranches.length === 0) {
    const initState = await captureWorkingState();
    const initJson = encodeSnapshotJson(initState);
    const st = await syncCowPages('main', initJson);
    const now = new Date().toISOString();
    const cid = nextCommitId();
    await execSql(
      db,
      `INSERT INTO "${branchesTable}"
         ("BRANCH_NAME", "PARENT_BRANCH", "HEAD_COMMIT_ID", "DIRTY_PAGES", "SHARED_PAGES",
          "TABLE_COUNT", "IS_ACTIVE", "DESCRIPTION", "CREATED_AT", "UPDATED_AT")
       VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
      ['main', null, cid, st.dirtyPages, st.sharedPages, initState.size, 'Default root branch', now, now],
    );
    await execSql(
      db,
      `INSERT INTO "${snapshotsTable}" ("BRANCH_NAME", "BASE_JSON", "HEAD_JSON") VALUES (?, ?, ?)`,
      ['main', initJson, initJson],
    );
    activeBranch = 'main';
  } else {
    // Rehydrate CoW page store hierarchy from persisted catalog
    for (const b of existingBranches) {
      if (b.name !== 'main' && !pageStore.hasBranch(b.name)) {
        const parent = b.parentBranch && pageStore.hasBranch(b.parentBranch) ? b.parentBranch : 'main';
        pageStore.forkBranch(parent, b.name);
      }
      const snap = await loadSnapshotRow(b.name);
      pageStore.importBytes(b.name, textEncoder.encode(encodeSnapshotJson(snap.head).padEnd(8192, '\0')));
    }
  }

  const persistHeadState = async (
    branch: string,
    headState: BranchStateMap,
    description?: string,
  ): Promise<PersistedDatabaseBranch> => {
    const headJson = encodeSnapshotJson(headState);
    const cowStats = await syncCowPages(branch, headJson);
    const cid = nextCommitId();
    const now = new Date().toISOString();

    await execSql(
      db,
      `UPDATE "${snapshotsTable}" SET "HEAD_JSON" = ? WHERE "BRANCH_NAME" = ?`,
      [headJson, branch],
    );
    if (description !== undefined) {
      await execSql(
        db,
        `UPDATE "${branchesTable}"
         SET "HEAD_COMMIT_ID" = ?, "DIRTY_PAGES" = ?, "SHARED_PAGES" = ?,
             "TABLE_COUNT" = ?, "DESCRIPTION" = ?, "UPDATED_AT" = ?
         WHERE "BRANCH_NAME" = ?`,
        [cid, cowStats.dirtyPages, cowStats.sharedPages, headState.size, description, now, branch],
      );
    } else {
      await execSql(
        db,
        `UPDATE "${branchesTable}"
         SET "HEAD_COMMIT_ID" = ?, "DIRTY_PAGES" = ?, "SHARED_PAGES" = ?,
             "TABLE_COUNT" = ?, "UPDATED_AT" = ?
         WHERE "BRANCH_NAME" = ?`,
        [cid, cowStats.dirtyPages, cowStats.sharedPages, headState.size, now, branch],
      );
    }
    const all = await fetchPersistedBranches(db, branchesTable);
    return all.find((b) => b.name === branch)!;
  };

  const resolveEffectiveHead = async (branch: string): Promise<BranchStateMap> => {
    if (branch === activeBranch) {
      const live = await captureWorkingState();
      await persistHeadState(activeBranch, live);
      return live;
    }
    const snap = await loadSnapshotRow(branch);
    return snap.head;
  };

  return {
    pageStore,
    get activeBranch() {
      return activeBranch;
    },

    async createBranch(name, opts = {}) {
      const trimmed = name.trim();
      if (!trimmed) throw new Error('Branch name must be non-empty');
      const fromBranch = opts.from ?? activeBranch;

      const parentState = await resolveEffectiveHead(fromBranch);
      const parentJson = encodeSnapshotJson(parentState);

      if (!pageStore.hasBranch(fromBranch)) {
        pageStore.importBytes(fromBranch, textEncoder.encode(parentJson.padEnd(8192, '\0')));
      }
      pageStore.forkBranch(fromBranch, trimmed);
      const cowStats = pageStore.stats(trimmed);

      const now = new Date().toISOString();
      const cid = nextCommitId();
      await execSql(
        db,
        `INSERT INTO "${branchesTable}"
           ("BRANCH_NAME", "PARENT_BRANCH", "HEAD_COMMIT_ID", "DIRTY_PAGES", "SHARED_PAGES",
            "TABLE_COUNT", "IS_ACTIVE", "DESCRIPTION", "CREATED_AT", "UPDATED_AT")
         VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
        [
          trimmed,
          fromBranch,
          cid,
          cowStats.dirtyPages,
          cowStats.sharedPages,
          parentState.size,
          opts.description ?? `Forked from ${fromBranch}`,
          now,
          now,
        ],
      );
      await execSql(
        db,
        `INSERT INTO "${snapshotsTable}" ("BRANCH_NAME", "BASE_JSON", "HEAD_JSON") VALUES (?, ?, ?)`,
        [trimmed, parentJson, parentJson],
      );

      const all = await fetchPersistedBranches(db, branchesTable);
      return all.find((b) => b.name === trimmed)!;
    },

    async checkoutBranch(name) {
      const target = name.trim();
      if (target === activeBranch) {
        return persistHeadState(activeBranch, await captureWorkingState());
      }
      // Save current working branch
      const curWorking = await captureWorkingState();
      await persistHeadState(activeBranch, curWorking);

      // Load target branch and materialize into working tables
      const targetSnap = await loadSnapshotRow(target);
      await applyStateToWorkingDb(targetSnap.head);

      await execSql(db, `UPDATE "${branchesTable}" SET "IS_ACTIVE" = 0`);
      await execSql(db, `UPDATE "${branchesTable}" SET "IS_ACTIVE" = 1 WHERE "BRANCH_NAME" = ?`, [
        target,
      ]);
      activeBranch = target;

      const all = await fetchPersistedBranches(db, branchesTable);
      return all.find((b) => b.name === target)!;
    },

    async commitBranch(description) {
      const live = await captureWorkingState();
      return persistHeadState(activeBranch, live, description);
    },

    async listBranches() {
      return fetchPersistedBranches(db, branchesTable);
    },

    async diffBranch(sourceBranch, targetBranch = activeBranch) {
      const srcState = await resolveEffectiveHead(sourceBranch);
      const dstState = await resolveEffectiveHead(targetBranch);

      const allTables = new Set([...srcState.keys(), ...dstState.keys()]);
      const tableDiffs: BranchTableDiff[] = [];
      let totalChanges = 0;

      for (const tbl of allTables) {
        const srcRows = srcState.get(tbl)?.rows ?? new Map<string, Record<string, unknown>>();
        const dstRows = dstState.get(tbl)?.rows ?? new Map<string, Record<string, unknown>>();
        const inserted: BranchRowChange[] = [];
        const updated: BranchRowChange[] = [];
        const deleted: BranchRowChange[] = [];

        for (const [pk, sRow] of srcRows.entries()) {
          const dRow = dstRows.get(pk);
          if (!dRow) {
            inserted.push({ pk, after: sRow });
          } else if (!rowsEqual(dRow, sRow)) {
            updated.push({ pk, before: dRow, after: sRow });
          }
        }
        for (const [pk, dRow] of dstRows.entries()) {
          if (!srcRows.has(pk)) {
            deleted.push({ pk, before: dRow });
          }
        }

        const count = inserted.length + updated.length + deleted.length;
        if (count > 0) {
          totalChanges += count;
          tableDiffs.push({ table: tbl, inserted, updated, deleted });
        }
      }

      return {
        sourceBranch,
        targetBranch,
        hasChanges: totalChanges > 0,
        totalChanges,
        tables: tableDiffs,
      };
    },

    async mergeBranch(sourceBranch, targetBranch = activeBranch, mergeOpts = {}) {
      const strategy = mergeOpts.strategy ?? 'three-way';
      const srcSnap = await loadSnapshotRow(sourceBranch);
      const srcHead = await resolveEffectiveHead(sourceBranch);
      const dstHead = await resolveEffectiveHead(targetBranch);
      const baseState = srcSnap.base;

      const allTables = new Set([...srcHead.keys(), ...dstHead.keys(), ...baseState.keys()]);
      const mergedState: BranchStateMap = new Map();
      const conflicts: BranchMergeConflict[] = [];
      let autoMergedRows = 0;
      let appliedTables = 0;

      for (const tbl of allTables) {
        const srcTbl = srcHead.get(tbl);
        const dstTbl = dstHead.get(tbl);
        const baseTbl = baseState.get(tbl);
        const columns = dstTbl?.columns ?? srcTbl?.columns ?? baseTbl?.columns ?? [];
        const pkColumns = dstTbl?.pkColumns ?? srcTbl?.pkColumns ?? baseTbl?.pkColumns ?? [];

        const baseRows = baseTbl?.rows ?? new Map<string, Record<string, unknown>>();
        const oursRows = dstTbl?.rows ?? new Map<string, Record<string, unknown>>();
        const theirsRows = srcTbl?.rows ?? new Map<string, Record<string, unknown>>();

        const allPks = new Set([...baseRows.keys(), ...oursRows.keys(), ...theirsRows.keys()]);
        const nextRows = new Map<string, Record<string, unknown>>();
        let tableTouched = false;

        for (const pk of allPks) {
          const baseRow = baseRows.get(pk);
          const oursRow = oursRows.get(pk);
          const theirsRow = theirsRows.get(pk);

          if (!baseRow) {
            if (oursRow && !theirsRow) {
              nextRows.set(pk, { ...oursRow });
            } else if (!oursRow && theirsRow) {
              nextRows.set(pk, { ...theirsRow });
              autoMergedRows++;
              tableTouched = true;
            } else if (oursRow && theirsRow) {
              if (rowsEqual(oursRow, theirsRow)) {
                nextRows.set(pk, { ...oursRow });
              } else {
                const mergedRow: Record<string, unknown> = { ...oursRow };
                for (const col of columns) {
                  if (!valuesEqual(oursRow[col], theirsRow[col])) {
                    const conflict: BranchMergeConflict = {
                      table: tbl,
                      pk,
                      column: col,
                      baseValue: undefined,
                      oursValue: oursRow[col],
                      theirsValue: theirsRow[col],
                    };
                    if (strategy === 'ours') {
                      mergedRow[col] = oursRow[col];
                    } else if (strategy === 'theirs') {
                      mergedRow[col] = theirsRow[col];
                    } else if (mergeOpts.resolveConflict) {
                      const r = mergeOpts.resolveConflict(conflict);
                      mergedRow[col] =
                        r === 'ours'
                          ? oursRow[col]
                          : r === 'theirs'
                            ? theirsRow[col]
                            : r && typeof r === 'object' && 'value' in r
                              ? (r as { value: unknown }).value
                              : r;
                    } else {
                      conflicts.push(conflict);
                    }
                  }
                }
                nextRows.set(pk, mergedRow);
                autoMergedRows++;
                tableTouched = true;
              }
            }
            continue;
          }

          // Row existed in common ancestor `baseRow`
          if (!oursRow && !theirsRow) continue;

          if (!theirsRow) {
            // Deleted in `source` (`theirs`)
            if (oursRow && rowsEqual(baseRow, oursRow)) {
              autoMergedRows++;
              tableTouched = true;
              continue;
            }
            if (strategy === 'theirs') {
              tableTouched = true;
              continue;
            }
            if (strategy === 'ours' && oursRow) {
              nextRows.set(pk, { ...oursRow });
              continue;
            }
            conflicts.push({
              table: tbl,
              pk,
              column: '*',
              baseValue: baseRow,
              oursValue: oursRow,
              theirsValue: null,
            });
            continue;
          }

          if (!oursRow) {
            // Deleted in `target` (`ours`)
            if (rowsEqual(baseRow, theirsRow)) continue;
            if (strategy === 'theirs') {
              nextRows.set(pk, { ...theirsRow });
              tableTouched = true;
              continue;
            }
            if (strategy === 'ours') continue;
            conflicts.push({
              table: tbl,
              pk,
              column: '*',
              baseValue: baseRow,
              oursValue: null,
              theirsValue: theirsRow,
            });
            continue;
          }

          // Present in base, ours, and theirs -> column-level 3-way merge!
          const mergedRow: Record<string, unknown> = { ...oursRow };
          let rowChangedFromOurs = false;
          for (const col of columns) {
            const bVal = baseRow[col];
            const oVal = oursRow[col];
            const tVal = theirsRow[col];
            const oursChanged = !valuesEqual(bVal, oVal);
            const theirsChanged = !valuesEqual(bVal, tVal);

            if (!theirsChanged) {
              mergedRow[col] = oVal;
            } else if (!oursChanged) {
              mergedRow[col] = tVal;
              rowChangedFromOurs = true;
            } else if (valuesEqual(oVal, tVal)) {
              mergedRow[col] = oVal;
            } else {
              const conflict: BranchMergeConflict = {
                table: tbl,
                pk,
                column: col,
                baseValue: bVal,
                oursValue: oVal,
                theirsValue: tVal,
              };
              if (strategy === 'ours') {
                mergedRow[col] = oVal;
              } else if (strategy === 'theirs') {
                mergedRow[col] = tVal;
                rowChangedFromOurs = true;
              } else if (mergeOpts.resolveConflict) {
                const r = mergeOpts.resolveConflict(conflict);
                mergedRow[col] =
                  r === 'ours'
                    ? oVal
                    : r === 'theirs'
                      ? tVal
                      : r && typeof r === 'object' && 'value' in r
                        ? (r as { value: unknown }).value
                        : r;
                rowChangedFromOurs = true;
              } else {
                conflicts.push(conflict);
              }
            }
          }

          if (rowChangedFromOurs) {
            autoMergedRows++;
            tableTouched = true;
          }
          nextRows.set(pk, mergedRow);
        }

        if (tableTouched) appliedTables++;
        mergedState.set(tbl, {
          table: tbl,
          pkColumns,
          columns,
          rows: nextRows,
        });
      }

      if (conflicts.length > 0) {
        return {
          merged: false,
          sourceBranch,
          targetBranch,
          appliedTables: 0,
          autoMergedRows: 0,
          conflicts,
          commitId: null,
        };
      }

      if (targetBranch === activeBranch) {
        await applyStateToWorkingDb(mergedState);
      }
      const updated = await persistHeadState(
        targetBranch,
        mergedState,
        `Merged ${sourceBranch} into ${targetBranch}`,
      );
      return {
        merged: true,
        sourceBranch,
        targetBranch,
        appliedTables,
        autoMergedRows,
        conflicts: [],
        commitId: updated.headCommitId,
      };
    },

    async deleteBranch(name) {
      const trimmed = name.trim();
      if (trimmed === 'main') throw new Error('Cannot delete root branch "main"');
      if (trimmed === activeBranch) throw new Error(`Cannot delete checked-out branch "${trimmed}"`);
      if (pageStore.hasBranch(trimmed)) {
        pageStore.deleteBranch(trimmed);
      }
      await execSql(db, `DELETE FROM "${snapshotsTable}" WHERE "BRANCH_NAME" = ?`, [trimmed]);
      await execSql(db, `DELETE FROM "${branchesTable}" WHERE "BRANCH_NAME" = ?`, [trimmed]);
    },
  };
}
