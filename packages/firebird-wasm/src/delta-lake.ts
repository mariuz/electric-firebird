/**
 * delta-lake.ts – Zero-Dependency Delta Lake Open Lakehouse Engine (`_delta_log`
 * NDJSON Transaction Log, `_last_checkpoint` `PAR1` Checkpoints, Optimistic Concurrency,
 * `vacuum()`, Version/Timestamp Time-Travel & `FB_DELTA_TABLES$`) (`M36 Item 2`).
 */

import type { QueryParams, QueryResult, Row } from './types';
import {
  createMemoryObjectStoreAdapter,
  type ObjectStoreAdapter,
} from './replication/object-store-wal';
import {
  readParquet,
  writeParquet,
  type ParquetRowGroupFilter,
} from './parquet';

export type DeltaParquetCompression = 'UNCOMPRESSED' | 'GZIP';

export const DEFAULT_DELTA_CATALOG_TABLE = 'FB_DELTA_TABLES$';

export class DeltaConcurrentModificationError extends Error {
  readonly expectedVersion: number;
  readonly actualVersion: number;
  constructor(expectedVersion: number, actualVersion: number) {
    super(
      `Delta Lake concurrent modification: expected version ${expectedVersion}, found ${actualVersion}`,
    );
    this.name = 'DeltaConcurrentModificationError';
    this.expectedVersion = expectedVersion;
    this.actualVersion = actualVersion;
  }
}

export interface DeltaCatalogDatabase {
  query<T extends Row = Row>(sql: string, params?: QueryParams): Promise<QueryResult<T>>;
  execute?(sql: string, params?: QueryParams): Promise<{ affectedRows: number }>;
  exec?(sql: string, params?: QueryParams): Promise<unknown>;
}

export interface DeltaAddAction {
  readonly path: string;
  readonly partitionValues: Readonly<Record<string, string>>;
  readonly size: number;
  readonly modificationTime: number;
  readonly dataChange: boolean;
  readonly stats: string;
}

export interface DeltaRemoveAction {
  readonly path: string;
  readonly deletionTimestamp: number;
  readonly dataChange: boolean;
}

export interface DeltaCommitActionLine {
  readonly protocol?: {
    readonly minReaderVersion: number;
    readonly minWriterVersion: number;
  };
  readonly metaData?: {
    readonly id: string;
    readonly name: string;
    readonly format: { readonly provider: 'parquet' };
    readonly schemaString: string;
    readonly partitionColumns: readonly string[];
    readonly createdTime: number;
  };
  readonly commitInfo?: {
    readonly version: number;
    readonly timestamp: number;
    readonly operation: string;
  };
  readonly add?: DeltaAddAction;
  readonly remove?: DeltaRemoveAction;
}

export interface DeltaFileStats {
  readonly numRecords: number;
  readonly minValues: Record<string, number | string | boolean>;
  readonly maxValues: Record<string, number | string | boolean>;
}

export interface PersistedDeltaTableSummary {
  readonly tableName: string;
  readonly location: string;
  readonly currentVersion: number;
  readonly activeFiles: number;
  readonly totalRecords: number;
  readonly lastCheckpointVersion: number | null;
  readonly updatedAt: string;
}

export interface CreateDeltaLakeTableOptions {
  readonly name: string;
  readonly location?: string;
  readonly store?: ObjectStoreAdapter;
  readonly catalogDb?: DeltaCatalogDatabase;
  readonly catalogTable?: string;
  readonly partitionBy?: readonly string[];
  readonly compression?: DeltaParquetCompression;
}

export interface ReadDeltaVersionOptions {
  readonly version?: number;
  readonly asOfTimestamp?: number;
  readonly partitionFilter?: Readonly<Record<string, string | number | boolean>>;
  readonly rowGroupFilter?: ParquetRowGroupFilter;
  readonly columns?: readonly string[];
}

export interface DeltaVersionReadResult {
  readonly version: number;
  readonly timestampMs: number;
  readonly scannedFiles: number;
  readonly prunedFiles: number;
  readonly rows: Row[];
}

export interface DeltaLakeTableHandle {
  readonly name: string;
  readonly location: string;
  readonly store: ObjectStoreAdapter;
  currentVersion(): Promise<number>;
  appendRows(
    rows: readonly Row[],
    options?: { timestampMs?: number; expectedVersion?: number },
  ): Promise<{ version: number; addedFiles: number; numRecords: number }>;
  overwritePartition(
    partitionMatch: Readonly<Record<string, string | number | boolean>>,
    rows: readonly Row[],
    options?: { timestampMs?: number; expectedVersion?: number },
  ): Promise<{ version: number; removedFiles: number; addedFiles: number }>;
  createCheckpoint(): Promise<{ version: number; activeFiles: number; checkpointPath: string }>;
  vacuum(options?: {
    retentionMs?: number;
    nowMs?: number;
  }): Promise<{ deletedFiles: string[] }>;
  readVersion(options?: ReadDeltaVersionOptions): Promise<DeltaVersionReadResult>;
}

const textEnc = new TextEncoder();
const textDec = new TextDecoder();

function padDeltaVersion(v: number): string {
  return String(v).padStart(20, '0');
}

function readCol(row: Record<string, unknown>, col: string): unknown {
  if (col in row) return row[col];
  const u = col.toUpperCase();
  if (u in row) return row[u];
  return row[col.toLowerCase()];
}

async function execCatSql(
  db: DeltaCatalogDatabase,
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

function computeFileStats(rows: readonly Row[]): DeltaFileStats {
  const minValues: Record<string, number | string | boolean> = {};
  const maxValues: Record<string, number | string | boolean> = {};

  for (const row of rows) {
    for (const [k, raw] of Object.entries(row)) {
      if (raw === null || raw === undefined) continue;
      if (typeof raw === 'number' || typeof raw === 'string' || typeof raw === 'boolean') {
        if (!(k in minValues) || raw < minValues[k]!) minValues[k] = raw;
        if (!(k in maxValues) || raw > maxValues[k]!) maxValues[k] = raw;
      }
    }
  }
  return { numRecords: rows.length, minValues, maxValues };
}

function inferSchemaJson(rows: readonly Row[]): string {
  const sample = rows[0] ?? {};
  const fields = Object.entries(sample).map(([name, val]) => {
    let type = 'string';
    if (typeof val === 'boolean') type = 'boolean';
    else if (typeof val === 'number') type = Number.isInteger(val) ? 'long' : 'double';
    else if (typeof val === 'bigint') type = 'long';
    return { name, type, nullable: true, metadata: {} };
  });
  return JSON.stringify({ type: 'struct', fields });
}

function statsCanMatchFilter(
  stats: DeltaFileStats,
  filter?: ParquetRowGroupFilter,
): boolean {
  if (!filter) return true;
  const { column, op, value } = filter;
  if (value === null || value === undefined) return true;

  const minKey =
    column in stats.minValues
      ? column
      : Object.keys(stats.minValues).find((k) => k.toUpperCase() === column.toUpperCase());
  if (!minKey) return true;

  const minV = stats.minValues[minKey]!;
  const maxV = stats.maxValues[minKey]!;
  if (typeof value !== typeof minV) return true;

  if (op === '=') return value >= minV && value <= maxV;
  if (op === '>') return maxV > value;
  if (op === '>=') return maxV >= value;
  if (op === '<') return minV < value;
  if (op === '<=') return minV <= value;
  return true;
}

/**
 * Inspect persisted Delta Lake tables registered in `FB_DELTA_TABLES$` (`M36 Item 2`).
 */
export async function fetchPersistedDeltaTables(
  db: Pick<DeltaCatalogDatabase, 'query'>,
  catalogTable = DEFAULT_DELTA_CATALOG_TABLE,
): Promise<PersistedDeltaTableSummary[]> {
  const chk = await db.query<Record<string, unknown>>(
    'SELECT COUNT(*) AS CNT FROM RDB$RELATIONS WHERE TRIM(RDB$RELATION_NAME) = ?',
    [catalogTable],
  );
  if (Number(readCol(chk.rows[0] ?? {}, 'CNT') ?? 0) === 0) return [];

  const res = await db.query<Record<string, unknown>>(
    `SELECT "TABLE_NAME", "LOCATION", "CURRENT_VERSION", "ACTIVE_FILES",
            "TOTAL_RECORDS", "LAST_CHECKPOINT_VER", "UPDATED_AT"
     FROM "${catalogTable}"
     ORDER BY "TABLE_NAME"`,
  );
  return res.rows.map((r) => ({
    tableName: String(readCol(r, 'TABLE_NAME') ?? ''),
    location: String(readCol(r, 'LOCATION') ?? ''),
    currentVersion: Number(readCol(r, 'CURRENT_VERSION') ?? -1),
    activeFiles: Number(readCol(r, 'ACTIVE_FILES') ?? 0),
    totalRecords: Number(readCol(r, 'TOTAL_RECORDS') ?? 0),
    lastCheckpointVersion:
      readCol(r, 'LAST_CHECKPOINT_VER') != null
        ? Number(readCol(r, 'LAST_CHECKPOINT_VER'))
        : null,
    updatedAt: String(readCol(r, 'UPDATED_AT') ?? ''),
  }));
}

/**
 * Create or attach to a Delta Lake open lakehouse table over `ObjectStoreAdapter` (`M36 Item 2`).
 */
export async function createDeltaLakeTable(
  options: CreateDeltaLakeTableOptions,
): Promise<DeltaLakeTableHandle> {
  const store = options.store ?? createMemoryObjectStoreAdapter();
  const baseLoc = (options.location ?? options.name).replace(/\/+$/, '');
  const logPrefix = `${baseLoc}/_delta_log`;
  const catalogTable = options.catalogTable ?? DEFAULT_DELTA_CATALOG_TABLE;
  const partitionCols = [...(options.partitionBy ?? [])];
  const compression: DeltaParquetCompression = options.compression ?? 'UNCOMPRESSED';
  let fileSeq = 1;

  if (options.catalogDb) {
    const chk = await options.catalogDb.query<Record<string, unknown>>(
      'SELECT COUNT(*) AS CNT FROM RDB$RELATIONS WHERE TRIM(RDB$RELATION_NAME) = ?',
      [catalogTable],
    );
    if (Number(readCol(chk.rows[0] ?? {}, 'CNT') ?? 0) === 0) {
      await execCatSql(
        options.catalogDb,
        `CREATE TABLE "${catalogTable}" (
          "TABLE_NAME" VARCHAR(128) NOT NULL PRIMARY KEY,
          "LOCATION" VARCHAR(255) NOT NULL,
          "CURRENT_VERSION" INTEGER NOT NULL,
          "ACTIVE_FILES" INTEGER DEFAULT 0 NOT NULL,
          "TOTAL_RECORDS" BIGINT DEFAULT 0 NOT NULL,
          "LAST_CHECKPOINT_VER" INTEGER,
          "UPDATED_AT" VARCHAR(40) NOT NULL
        )`,
      );
    }
  }

  const listCommitVersions = async (): Promise<number[]> => {
    if (typeof store.listObjects === 'function') {
      const keys = await store.listObjects(`${logPrefix}/`);
      const versions: number[] = [];
      for (const k of keys) {
        const idx = k.lastIndexOf('/');
        const base = idx >= 0 ? k.slice(idx + 1) : k;
        const m = /^(\d{20})\.json$/.exec(base);
        if (m) versions.push(Number(m[1]));
      }
      versions.sort((a, b) => a - b);
      return versions;
    }
    const versions: number[] = [];
    for (let v = 0; v < 10_000; v++) {
      const exists = await store.getObject(`${logPrefix}/${padDeltaVersion(v)}.json`);
      if (!exists) break;
      versions.push(v);
    }
    return versions;
  };

  const readCommitActions = async (version: number): Promise<DeltaCommitActionLine[]> => {
    const bytes = await store.getObject(`${logPrefix}/${padDeltaVersion(version)}.json`);
    if (!bytes) return [];
    const lines = textDec
      .decode(bytes)
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    return lines.map((l) => JSON.parse(l) as DeltaCommitActionLine);
  };

  const replayStateThrough = async (
    targetVersion?: number,
    asOfTimestamp?: number,
  ): Promise<{
    version: number;
    timestampMs: number;
    activeAdds: Map<string, DeltaAddAction>;
    removed: Map<string, DeltaRemoveAction>;
  }> => {
    const allVersions = await listCommitVersions();
    const activeAdds = new Map<string, DeltaAddAction>();
    const removed = new Map<string, DeltaRemoveAction>();
    let resolvedVersion = -1;
    let resolvedTs = 0;

    for (const v of allVersions) {
      if (targetVersion !== undefined && v > targetVersion) break;
      const actions = await readCommitActions(v);
      const commitTs =
        actions.find((a) => a.commitInfo)?.commitInfo?.timestamp ??
        actions.find((a) => a.add)?.add?.modificationTime ??
        0;
      if (asOfTimestamp !== undefined && commitTs > asOfTimestamp) break;

      resolvedVersion = v;
      resolvedTs = commitTs;
      for (const act of actions) {
        if (act.add) {
          activeAdds.set(act.add.path, act.add);
          removed.delete(act.add.path);
        } else if (act.remove) {
          activeAdds.delete(act.remove.path);
          removed.set(act.remove.path, act.remove);
        }
      }
    }

    return {
      version: resolvedVersion,
      timestampMs: resolvedTs,
      activeAdds,
      removed,
    };
  };

  const syncCatalog = async (lastCheckpointVer?: number | null): Promise<void> => {
    if (!options.catalogDb) return;
    const state = await replayStateThrough();
    let totalRecords = 0;
    for (const add of state.activeAdds.values()) {
      try {
        const st = JSON.parse(add.stats) as DeltaFileStats;
        totalRecords += st.numRecords ?? 0;
      } catch {
        // ignore malformed stats
      }
    }
    let ckptVer = lastCheckpointVer;
    if (ckptVer === undefined) {
      const ckptBytes = await store.getObject(`${logPrefix}/_last_checkpoint`);
      ckptVer = ckptBytes
        ? (JSON.parse(textDec.decode(ckptBytes)) as { version: number }).version
        : null;
    }

    await execCatSql(
      options.catalogDb,
      `UPDATE OR INSERT INTO "${catalogTable}"
         ("TABLE_NAME", "LOCATION", "CURRENT_VERSION", "ACTIVE_FILES", "TOTAL_RECORDS", "LAST_CHECKPOINT_VER", "UPDATED_AT")
       VALUES (?, ?, ?, ?, ?, ?, ?)
       MATCHING ("TABLE_NAME")`,
      [
        options.name,
        baseLoc,
        state.version,
        state.activeAdds.size,
        totalRecords,
        ckptVer ?? null,
        new Date().toISOString(),
      ],
    );
  };

  const writePartFiles = async (
    rows: readonly Row[],
    version: number,
    ts: number,
  ): Promise<DeltaAddAction[]> => {
    if (rows.length === 0) return [];
    const groups = new Map<string, { partValues: Record<string, string>; rows: Row[] }>();

    for (const row of rows) {
      const pv: Record<string, string> = {};
      const keyParts: string[] = [];
      for (const pCol of partitionCols) {
        const foundKey =
          pCol in row
            ? pCol
            : (Object.keys(row).find((k) => k.toUpperCase() === pCol.toUpperCase()) ?? pCol);
        const valStr = row[foundKey] == null ? '__HIVE_DEFAULT_PARTITION__' : String(row[foundKey]);
        pv[pCol] = valStr;
        keyParts.push(`${pCol}=${encodeURIComponent(valStr)}`);
      }
      const dirKey = keyParts.join('/');
      let g = groups.get(dirKey);
      if (!g) {
        g = { partValues: pv, rows: [] };
        groups.set(dirKey, g);
      }
      g.rows.push(row);
    }

    const adds: DeltaAddAction[] = [];
    for (const [dirKey, group] of groups.entries()) {
      const fileName = `part-${String(version).padStart(5, '0')}-${fileSeq++}.parquet`;
      const relPath = dirKey ? `${dirKey}/${fileName}` : fileName;
      const parBytes = await writeParquet(group.rows, { compression });
      await store.putObject(`${baseLoc}/${relPath}`, parBytes, 'application/vnd.apache.parquet');
      const stats = computeFileStats(group.rows);
      adds.push({
        path: relPath,
        partitionValues: group.partValues,
        size: parBytes.byteLength,
        modificationTime: ts,
        dataChange: true,
        stats: JSON.stringify(stats),
      });
    }
    return adds;
  };

  const commitActions = async (
    actions: readonly DeltaCommitActionLine[],
    expectedVersion?: number,
  ): Promise<number> => {
    const versions = await listCommitVersions();
    const curVer = versions.length > 0 ? versions[versions.length - 1]! : -1;
    if (expectedVersion !== undefined && curVer !== expectedVersion) {
      throw new DeltaConcurrentModificationError(expectedVersion, curVer);
    }
    const nextVer = curVer + 1;
    const commitPath = `${logPrefix}/${padDeltaVersion(nextVer)}.json`;
    const ndjson = actions.map((a) => JSON.stringify(a)).join('\n') + '\n';
    await store.putObject(commitPath, textEnc.encode(ndjson), 'application/x-ndjson');
    await syncCatalog();
    return nextVer;
  };

  return {
    name: options.name,
    location: baseLoc,
    store,

    async currentVersion() {
      const versions = await listCommitVersions();
      return versions.length > 0 ? versions[versions.length - 1]! : -1;
    },

    async appendRows(rows, appendOpts = {}) {
      const ts = appendOpts.timestampMs ?? Date.now();
      const versions = await listCommitVersions();
      const curVer = versions.length > 0 ? versions[versions.length - 1]! : -1;
      if (appendOpts.expectedVersion !== undefined && curVer !== appendOpts.expectedVersion) {
        throw new DeltaConcurrentModificationError(appendOpts.expectedVersion, curVer);
      }
      const nextVer = curVer + 1;
      const adds = await writePartFiles(rows, nextVer, ts);

      const actions: DeltaCommitActionLine[] = [];
      if (nextVer === 0) {
        actions.push({
          protocol: { minReaderVersion: 1, minWriterVersion: 2 },
        });
        actions.push({
          metaData: {
            id: `delta_${options.name}`,
            name: options.name,
            format: { provider: 'parquet' },
            schemaString: inferSchemaJson(rows),
            partitionColumns: partitionCols,
            createdTime: ts,
          },
        });
      }
      actions.push({
        commitInfo: { version: nextVer, timestamp: ts, operation: 'WRITE' },
      });
      for (const add of adds) actions.push({ add });

      const committedVer = await commitActions(actions, curVer);
      return {
        version: committedVer,
        addedFiles: adds.length,
        numRecords: rows.length,
      };
    },

    async overwritePartition(partitionMatch, rows, owOpts = {}) {
      const ts = owOpts.timestampMs ?? Date.now();
      const state = await replayStateThrough();
      if (owOpts.expectedVersion !== undefined && state.version !== owOpts.expectedVersion) {
        throw new DeltaConcurrentModificationError(owOpts.expectedVersion, state.version);
      }
      const nextVer = state.version + 1;

      const removes: DeltaRemoveAction[] = [];
      for (const add of state.activeAdds.values()) {
        const matches = Object.entries(partitionMatch).every(([k, expected]) => {
          const actual =
            add.partitionValues[k] ??
            add.partitionValues[k.toUpperCase()] ??
            add.partitionValues[k.toLowerCase()];
          return actual === String(expected);
        });
        if (matches) {
          removes.push({
            path: add.path,
            deletionTimestamp: ts,
            dataChange: true,
          });
        }
      }

      const adds = await writePartFiles(rows, nextVer, ts);
      const actions: DeltaCommitActionLine[] = [];
      if (nextVer === 0) {
        actions.push({ protocol: { minReaderVersion: 1, minWriterVersion: 2 } });
        actions.push({
          metaData: {
            id: `delta_${options.name}`,
            name: options.name,
            format: { provider: 'parquet' },
            schemaString: inferSchemaJson(rows),
            partitionColumns: partitionCols,
            createdTime: ts,
          },
        });
      }
      actions.push({
        commitInfo: { version: nextVer, timestamp: ts, operation: 'REPLACE WHERE' },
      });
      for (const r of removes) actions.push({ remove: r });
      for (const a of adds) actions.push({ add: a });

      const committedVer = await commitActions(actions, state.version);
      return {
        version: committedVer,
        removedFiles: removes.length,
        addedFiles: adds.length,
      };
    },

    async createCheckpoint() {
      const state = await replayStateThrough();
      if (state.version < 0) {
        throw new Error('Cannot checkpoint an empty Delta Lake table');
      }
      const ckptRows: Row[] = [...state.activeAdds.values()].map((a) => ({
        path: a.path,
        size: a.size,
        modificationTime: a.modificationTime,
        partitionValuesJson: JSON.stringify(a.partitionValues),
        stats: a.stats,
      }));
      const ckptBytes =
        ckptRows.length > 0
          ? await writeParquet(ckptRows, { compression })
          : await writeParquet([
              { path: '', size: 0, modificationTime: 0, partitionValuesJson: '{}', stats: '{}' },
            ]);
      const ckptRel = `${padDeltaVersion(state.version)}.checkpoint.parquet`;
      const ckptFull = `${logPrefix}/${ckptRel}`;
      await store.putObject(ckptFull, ckptBytes, 'application/vnd.apache.parquet');
      await store.putObject(
        `${logPrefix}/_last_checkpoint`,
        textEnc.encode(JSON.stringify({ version: state.version, size: state.activeAdds.size })),
        'application/json',
      );
      await syncCatalog(state.version);
      return {
        version: state.version,
        activeFiles: state.activeAdds.size,
        checkpointPath: ckptFull,
      };
    },

    async vacuum(vacOpts = {}) {
      const retentionMs = vacOpts.retentionMs ?? 0;
      const nowMs = vacOpts.nowMs ?? Date.now();
      const state = await replayStateThrough();
      const deletedFiles: string[] = [];

      for (const [relPath, rem] of state.removed.entries()) {
        if (
          !state.activeAdds.has(relPath) &&
          nowMs - rem.deletionTimestamp >= retentionMs
        ) {
          const fullKey = `${baseLoc}/${relPath}`;
          if (typeof (store as { deleteObject?: (k: string) => Promise<void> }).deleteObject === 'function') {
            await (store as { deleteObject: (k: string) => Promise<void> }).deleteObject(fullKey);
          }
          deletedFiles.push(relPath);
        }
      }
      return { deletedFiles };
    },

    async readVersion(readOpts = {}) {
      const state = await replayStateThrough(readOpts.version, readOpts.asOfTimestamp);
      if (state.version < 0) {
        return {
          version: -1,
          timestampMs: 0,
          scannedFiles: 0,
          prunedFiles: 0,
          rows: [],
        };
      }

      let scannedFiles = 0;
      let prunedFiles = 0;
      const outRows: Row[] = [];

      for (const add of state.activeAdds.values()) {
        if (readOpts.partitionFilter) {
          const partMatch = Object.entries(readOpts.partitionFilter).every(([k, exp]) => {
            const act =
              add.partitionValues[k] ??
              add.partitionValues[k.toUpperCase()] ??
              add.partitionValues[k.toLowerCase()];
            return act === String(exp);
          });
          if (!partMatch) {
            prunedFiles++;
            continue;
          }
        }

        if (readOpts.rowGroupFilter) {
          try {
            const st = JSON.parse(add.stats) as DeltaFileStats;
            if (!statsCanMatchFilter(st, readOpts.rowGroupFilter)) {
              prunedFiles++;
              continue;
            }
          } catch {
            // scan file if stats cannot be parsed
          }
        }

        const parBytes = await store.getObject(`${baseLoc}/${add.path}`);
        if (!parBytes) continue;
        scannedFiles++;
        const res = await readParquet(parBytes, {
          ...(readOpts.rowGroupFilter ? { rowGroupFilter: readOpts.rowGroupFilter } : {}),
          ...(readOpts.columns ? { columns: readOpts.columns } : {}),
        });
        outRows.push(...res.rows);
      }

      return {
        version: state.version,
        timestampMs: state.timestampMs,
        scannedFiles,
        prunedFiles,
        rows: outRows,
      };
    },
  };
}
