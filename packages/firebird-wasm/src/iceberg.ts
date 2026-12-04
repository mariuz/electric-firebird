/**
 * iceberg.ts – Zero-Dependency Apache Iceberg v2 Open Lakehouse Table Engine
 * (`createIcebergTable`, Snapshot Time-Travel, Partition & Bounds Pruning,
 * Column-ID Schema Evolution & `FB_ICEBERG_TABLES$`) (`M34 Item 1`).
 */

import type { QueryParams, QueryResult, Row } from './types';
import {
  createMemoryObjectStoreAdapter,
  type ObjectStoreAdapter,
} from './replication/object-store-wal';
import {
  readParquet,
  writeParquet,
  type ParquetColumnSchema,
  type ParquetLogicalType,
  type ParquetRowGroupFilter,
} from './parquet';

export const DEFAULT_ICEBERG_CATALOG_TABLE = 'FB_ICEBERG_TABLES$';

export interface IcebergCatalogDatabase {
  query<T extends Row = Row>(sql: string, params?: QueryParams): Promise<QueryResult<T>>;
  execute?(sql: string, params?: QueryParams): Promise<{ affectedRows: number }>;
  exec?(sql: string, params?: QueryParams): Promise<unknown>;
}

export interface IcebergFieldSpec {
  readonly id: number;
  readonly name: string;
  readonly required: boolean;
  readonly type: 'boolean' | 'int' | 'long' | 'double' | 'string';
}

export interface IcebergSchemaV2 {
  readonly type: 'struct';
  readonly 'schema-id': number;
  readonly fields: readonly IcebergFieldSpec[];
}

export interface IcebergPartitionField {
  readonly 'source-id': number;
  readonly 'field-id': number;
  readonly name: string;
  readonly transform: 'identity';
}

export interface IcebergPartitionSpec {
  readonly 'spec-id': number;
  readonly fields: readonly IcebergPartitionField[];
}

export interface IcebergDataFileEntry {
  readonly status: 1 | 2; // 1 = ADDED, 2 = DELETED
  readonly snapshot_id: number;
  readonly data_file: {
    readonly file_path: string;
    readonly file_format: 'PARQUET';
    readonly partition: Record<string, string | number | boolean | null>;
    readonly record_count: number;
    readonly file_size_in_bytes: number;
    /** Keyed by immutable Iceberg `field.id` string. */
    readonly lower_bounds: Record<string, number | string | boolean>;
    readonly upper_bounds: Record<string, number | string | boolean>;
    /** Maps immutable `field.id` -> physical column name written in that Parquet file. */
    readonly physical_names: Record<string, string>;
  };
}

export interface IcebergSnapshotV2 {
  readonly 'snapshot-id': number;
  readonly 'parent-snapshot-id': number | null;
  readonly 'sequence-number': number;
  readonly 'timestamp-ms': number;
  readonly 'schema-id': number;
  readonly 'manifest-list': string;
  readonly summary: {
    readonly operation: 'append' | 'overwrite';
    readonly 'added-data-files': string;
    readonly 'added-records': string;
    readonly 'total-records': string;
  };
}

export interface IcebergTableMetadataV2 {
  readonly 'format-version': 2;
  readonly 'table-uuid': string;
  readonly location: string;
  readonly 'last-sequence-number': number;
  readonly 'last-updated-ms': number;
  readonly 'last-column-id': number;
  readonly 'current-schema-id': number;
  readonly schemas: readonly IcebergSchemaV2[];
  readonly 'default-spec-id': number;
  readonly 'partition-specs': readonly IcebergPartitionSpec[];
  readonly 'current-snapshot-id': number | null;
  readonly snapshots: readonly IcebergSnapshotV2[];
  readonly 'snapshot-log': ReadonlyArray<{
    readonly 'timestamp-ms': number;
    readonly 'snapshot-id': number;
  }>;
}

export type IcebergSchemaEvolutionChange =
  | { readonly op: 'add'; readonly name: string; readonly type: ParquetLogicalType; readonly required?: boolean }
  | { readonly op: 'rename'; readonly name: string; readonly newName: string }
  | { readonly op: 'drop'; readonly name: string };

export interface IcebergReadOptions {
  readonly snapshotId?: number;
  readonly asOfTimestamp?: number;
  readonly partitionFilter?: Readonly<Record<string, string | number | boolean>>;
  readonly rowGroupFilter?: ParquetRowGroupFilter;
  readonly columns?: readonly string[];
}

export interface IcebergReadResult<T extends Row = Row> {
  readonly snapshotId: number | null;
  readonly rows: T[];
  readonly dataFilesScanned: number;
  readonly dataFilesSkipped: number;
}

export interface PersistedIcebergTableSummary {
  readonly tableName: string;
  readonly location: string;
  readonly currentSnapshotId: number | null;
  readonly snapshotCount: number;
  readonly schemaId: number;
  readonly totalRecords: number;
  readonly metadataKey: string;
  readonly updatedAtMs: number;
}

export interface CreateIcebergTableOptions {
  readonly name: string;
  /** Object-store key prefix / URI (defaults to `warehouse/<name>`). */
  readonly location?: string;
  /** Object-store backend (`S3`, `R2`, filesystem, or in-memory). */
  readonly store?: ObjectStoreAdapter;
  /** Optional `FirebirdDatabase` to persist table pointer in `FB_ICEBERG_TABLES$`. */
  readonly catalogDb?: IcebergCatalogDatabase;
  readonly schema?: readonly ParquetColumnSchema[];
  readonly partitionBy?: readonly string[];
  readonly compression?: 'UNCOMPRESSED' | 'GZIP';
  readonly rowGroupSize?: number;
  readonly catalogTable?: string;
}

export interface IcebergTableHandle {
  readonly name: string;
  readonly location: string;
  readonly store: ObjectStoreAdapter;
  metadata(): Promise<IcebergTableMetadataV2>;
  appendRows(rows: readonly Row[], timestampMs?: number): Promise<IcebergSnapshotV2>;
  overwritePartition(
    partitionMatch: Readonly<Record<string, string | number | boolean>>,
    newRows: readonly Row[],
    timestampMs?: number,
  ): Promise<IcebergSnapshotV2>;
  evolveSchema(changes: readonly IcebergSchemaEvolutionChange[]): Promise<IcebergSchemaV2>;
  readSnapshot<T extends Row = Row>(options?: IcebergReadOptions): Promise<IcebergReadResult<T>>;
  expireSnapshots(options: { olderThanMs: number; retainLast?: number }): Promise<{
    expiredSnapshotIds: number[];
    deletedFiles: number;
  }>;
}

const textEnc = new TextEncoder();
const textDec = new TextDecoder();

function logicalToIcebergType(t: ParquetLogicalType): IcebergFieldSpec['type'] {
  switch (t) {
    case 'BOOLEAN':
      return 'boolean';
    case 'INT32':
      return 'int';
    case 'INT64':
      return 'long';
    case 'DOUBLE':
      return 'double';
    default:
      return 'string';
  }
}

function icebergToLogicalType(t: IcebergFieldSpec['type']): ParquetLogicalType {
  switch (t) {
    case 'boolean':
      return 'BOOLEAN';
    case 'int':
      return 'INT32';
    case 'long':
      return 'INT64';
    case 'double':
      return 'DOUBLE';
    default:
      return 'UTF8';
  }
}

function inferIcebergFields(rows: readonly Row[], startId = 1): IcebergFieldSpec[] {
  if (rows.length === 0) return [];
  const keys = Object.keys(rows[0]!);
  return keys.map((name, idx) => {
    let sample: unknown = null;
    for (const r of rows) {
      const v = r[name];
      if (v !== null && v !== undefined) {
        sample = v;
        break;
      }
    }
    let t: IcebergFieldSpec['type'] = 'string';
    if (typeof sample === 'boolean') t = 'boolean';
    else if (typeof sample === 'bigint') t = 'long';
    else if (typeof sample === 'number') {
      t = Number.isInteger(sample) ? (Math.abs(sample) <= 2147483647 ? 'int' : 'long') : 'double';
    }
    return { id: startId + idx, name, required: false, type: t };
  });
}

function icCol(row: Record<string, unknown>, col: string): unknown {
  const u = col.toUpperCase();
  if (u in row) return row[u];
  const l = col.toLowerCase();
  if (l in row) return row[l];
  return undefined;
}

async function execIcSql(
  db: IcebergCatalogDatabase,
  sql: string,
  params: QueryParams = [],
): Promise<void> {
  if (typeof db.execute === 'function') await db.execute(sql, params);
  else if (typeof db.exec === 'function') await db.exec(sql, params);
  else await db.query(sql, params);
}

/** Read persisted `FB_ICEBERG_TABLES$` summaries without mutating schema (`M34 Item 5`). */
export async function fetchPersistedIcebergTables(
  db: IcebergCatalogDatabase,
  catalogTable = DEFAULT_ICEBERG_CATALOG_TABLE,
): Promise<PersistedIcebergTableSummary[]> {
  const tblUpper = catalogTable.trim().toUpperCase();
  const chk = await db.query<Record<string, unknown>>(
    'SELECT COUNT(*) AS CNT FROM RDB$RELATIONS WHERE TRIM(RDB$RELATION_NAME) = ?',
    [tblUpper],
  );
  if (Number(icCol(chk.rows[0] ?? {}, 'CNT') ?? 0) === 0) return [];
  const res = await db.query<Record<string, unknown>>(
    `SELECT "TABLE_NAME", "LOCATION_URI", "CURRENT_SNAP_ID", "SNAPSHOT_CNT", "SCHEMA_ID", "TOTAL_RECORDS", "METADATA_KEY", "UPDATED_AT_MS"
       FROM "${tblUpper}" ORDER BY "TABLE_NAME" ASC`,
  );
  return res.rows.map((r) => ({
    tableName: String(icCol(r, 'TABLE_NAME') ?? '').trim(),
    location: String(icCol(r, 'LOCATION_URI') ?? '').trim(),
    currentSnapshotId:
      icCol(r, 'CURRENT_SNAP_ID') !== null && icCol(r, 'CURRENT_SNAP_ID') !== undefined
        ? Number(icCol(r, 'CURRENT_SNAP_ID'))
        : null,
    snapshotCount: Number(icCol(r, 'SNAPSHOT_CNT') ?? 0),
    schemaId: Number(icCol(r, 'SCHEMA_ID') ?? 0),
    totalRecords: Number(icCol(r, 'TOTAL_RECORDS') ?? 0),
    metadataKey: String(icCol(r, 'METADATA_KEY') ?? '').trim(),
    updatedAtMs: Number(icCol(r, 'UPDATED_AT_MS') ?? 0),
  }));
}

let snapAutoSeq = 1000;
let fileAutoSeq = 0;

function fileBoundsMatchFilter(
  filter: ParquetRowGroupFilter,
  fieldIdStr: string,
  lowerBounds: Record<string, number | string | boolean>,
  upperBounds: Record<string, number | string | boolean>,
): boolean {
  if (!(fieldIdStr in lowerBounds) || !(fieldIdStr in upperBounds)) return true;
  const minV = lowerBounds[fieldIdStr]!;
  const maxV = upperBounds[fieldIdStr]!;
  const v = filter.value;
  switch (filter.op) {
    case '=':
      return v >= minV && v <= maxV;
    case '>':
      return maxV > v;
    case '>=':
      return maxV >= v;
    case '<':
      return minV < v;
    case '<=':
      return minV <= v;
    case 'between':
      return maxV >= v && minV <= (filter.upperValue ?? v);
  }
}

/**
 * Create or open an Apache Iceberg v2 table backed by `PAR1` Parquet data files (`M34 Item 1`).
 */
export async function createIcebergTable(
  options: CreateIcebergTableOptions,
): Promise<IcebergTableHandle> {
  const name = options.name.trim();
  const location = (options.location ?? `warehouse/${name.toLowerCase()}`).replace(/\/+$/, '');
  const store = options.store ?? createMemoryObjectStoreAdapter();
  const compression = options.compression ?? 'GZIP';
  const rgSize = options.rowGroupSize ?? 2_048;
  const catTbl = (options.catalogTable ?? DEFAULT_ICEBERG_CATALOG_TABLE).trim().toUpperCase();

  let metaVersion = 0;

  const putJson = async (key: string, obj: unknown): Promise<void> => {
    await store.putObject(key, textEnc.encode(JSON.stringify(obj, null, 2)), 'application/json');
  };

  const getJson = async <T>(key: string): Promise<T | null> => {
    const bytes = await store.getObject(key);
    if (!bytes) return null;
    return JSON.parse(textDec.decode(bytes)) as T;
  };

  const syncCatalogDb = async (meta: IcebergTableMetadataV2, metaKey: string): Promise<void> => {
    if (!options.catalogDb) return;
    const db = options.catalogDb;
    const chk = await db.query<Record<string, unknown>>(
      'SELECT COUNT(*) AS CNT FROM RDB$RELATIONS WHERE TRIM(RDB$RELATION_NAME) = ?',
      [catTbl],
    );
    if (Number(icCol(chk.rows[0] ?? {}, 'CNT') ?? 0) === 0) {
      await execIcSql(
        db,
        `CREATE TABLE "${catTbl}" (
          "TABLE_NAME" VARCHAR(128) NOT NULL PRIMARY KEY,
          "LOCATION_URI" VARCHAR(512) NOT NULL,
          "CURRENT_SNAP_ID" BIGINT,
          "SNAPSHOT_CNT" INTEGER NOT NULL,
          "SCHEMA_ID" INTEGER NOT NULL,
          "TOTAL_RECORDS" BIGINT NOT NULL,
          "METADATA_KEY" VARCHAR(512) NOT NULL,
          "UPDATED_AT_MS" BIGINT NOT NULL
        )`,
      );
    }
    const curSnap = meta.snapshots.find((s) => s['snapshot-id'] === meta['current-snapshot-id']);
    const totalRecs = curSnap ? Number(curSnap.summary['total-records'] ?? 0) : 0;
    await execIcSql(
      db,
      `UPDATE OR INSERT INTO "${catTbl}" (
        "TABLE_NAME", "LOCATION_URI", "CURRENT_SNAP_ID", "SNAPSHOT_CNT",
        "SCHEMA_ID", "TOTAL_RECORDS", "METADATA_KEY", "UPDATED_AT_MS"
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?) MATCHING ("TABLE_NAME")`,
      [
        name,
        location,
        meta['current-snapshot-id'],
        meta.snapshots.length,
        meta['current-schema-id'],
        totalRecs,
        metaKey,
        meta['last-updated-ms'],
      ],
    );
  };

  const writeMetadata = async (meta: IcebergTableMetadataV2): Promise<string> => {
    metaVersion += 1;
    const metaKey = `${location}/metadata/v${metaVersion}.metadata.json`;
    await putJson(metaKey, meta);
    await store.putObject(
      `${location}/metadata/version-hint.text`,
      textEnc.encode(String(metaVersion)),
      'text/plain',
    );
    await syncCatalogDb(meta, metaKey);
    return metaKey;
  };

  const loadCurrentMetadata = async (): Promise<IcebergTableMetadataV2> => {
    const hintBytes = await store.getObject(`${location}/metadata/version-hint.text`);
    if (hintBytes) {
      const v = Number(textDec.decode(hintBytes).trim());
      if (v > metaVersion) metaVersion = v;
      const loaded = await getJson<IcebergTableMetadataV2>(
        `${location}/metadata/v${v}.metadata.json`,
      );
      if (loaded) return loaded;
    }

    const initFields: IcebergFieldSpec[] = (options.schema ?? []).map((col, idx) => ({
      id: idx + 1,
      name: col.name,
      required: col.nullable === false,
      type: logicalToIcebergType(col.type),
    }));

    const partFields: IcebergPartitionField[] = (options.partitionBy ?? []).map((pCol, idx) => {
      const src = initFields.find((f) => f.name.toUpperCase() === pCol.toUpperCase());
      return {
        'source-id': src?.id ?? idx + 1,
        'field-id': 1000 + idx,
        name: pCol,
        transform: 'identity',
      };
    });

    const initialMeta: IcebergTableMetadataV2 = {
      'format-version': 2,
      'table-uuid': `icbg-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      location,
      'last-sequence-number': 0,
      'last-updated-ms': Date.now(),
      'last-column-id': initFields.length,
      'current-schema-id': 0,
      schemas: [{ type: 'struct', 'schema-id': 0, fields: initFields }],
      'default-spec-id': 0,
      'partition-specs': [{ 'spec-id': 0, fields: partFields }],
      'current-snapshot-id': null,
      snapshots: [],
      'snapshot-log': [],
    };
    await writeMetadata(initialMeta);
    return initialMeta;
  };

  await loadCurrentMetadata();

  const loadSnapshotEntries = async (
    snap: IcebergSnapshotV2,
  ): Promise<IcebergDataFileEntry[]> => {
    const manifestList =
      (await getJson<Array<{ manifest_path: string }>>(snap['manifest-list'])) ?? [];
    const entries: IcebergDataFileEntry[] = [];
    for (const item of manifestList) {
      const mEntries = (await getJson<IcebergDataFileEntry[]>(item.manifest_path)) ?? [];
      for (const e of mEntries) {
        if (e.status === 1) entries.push(e);
      }
    }
    return entries;
  };

  const writePartitionedDataFiles = async (
    rows: readonly Row[],
    schema: IcebergSchemaV2,
    partSpec: IcebergPartitionSpec,
    snapshotId: number,
  ): Promise<IcebergDataFileEntry[]> => {
    if (rows.length === 0) return [];
    const parquetSchema: ParquetColumnSchema[] = schema.fields.map((f) => ({
      name: f.name,
      type: icebergToLogicalType(f.type),
      nullable: !f.required,
    }));

    // Group rows by partition values
    const buckets = new Map<string, { partVals: Record<string, string | number | boolean | null>; rows: Row[] }>();
    for (const r of rows) {
      const partVals: Record<string, string | number | boolean | null> = {};
      const keyParts: string[] = [];
      for (const pf of partSpec.fields) {
        const srcField = schema.fields.find((f) => f.id === pf['source-id']);
        const colName = srcField?.name ?? pf.name;
        const raw = r[colName] ?? r[colName.toUpperCase()] ?? r[colName.toLowerCase()] ?? null;
        const val =
          typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean'
            ? raw
            : null;
        partVals[pf.name] = val;
        keyParts.push(`${pf.name}=${String(val ?? '__null__')}`);
      }
      const bKey = keyParts.length > 0 ? keyParts.join('/') : '__unpartitioned__';
      let b = buckets.get(bKey);
      if (!b) {
        b = { partVals, rows: [] };
        buckets.set(bKey, b);
      }
      b.rows.push(r);
    }

    const addedEntries: IcebergDataFileEntry[] = [];
    for (const [partPath, bucket] of buckets.entries()) {
      const parBytes = await writeParquet(bucket.rows, {
        schema: parquetSchema,
        compression,
        rowGroupSize: rgSize,
      });
      const subDir = partPath === '__unpartitioned__' ? 'data' : `data/${partPath}`;
      const filePath = `${location}/${subDir}/part-${snapshotId}-${++fileAutoSeq}.parquet`;
      await store.putObject(filePath, parBytes, 'application/vnd.apache.parquet');

      const lowerBounds: Record<string, number | string | boolean> = {};
      const upperBounds: Record<string, number | string | boolean> = {};
      const physicalNames: Record<string, string> = {};

      for (const f of schema.fields) {
        const fid = String(f.id);
        physicalNames[fid] = f.name;
        for (const r of bucket.rows) {
          const raw = r[f.name] ?? r[f.name.toUpperCase()] ?? r[f.name.toLowerCase()];
          if (raw === null || raw === undefined) continue;
          const cmp: number | string | boolean =
            f.type === 'boolean'
              ? Boolean(raw)
              : f.type === 'int' || f.type === 'long' || f.type === 'double'
                ? Number(raw)
                : String(raw);
          if (!(fid in lowerBounds) || cmp < lowerBounds[fid]!) lowerBounds[fid] = cmp;
          if (!(fid in upperBounds) || cmp > upperBounds[fid]!) upperBounds[fid] = cmp;
        }
      }

      addedEntries.push({
        status: 1,
        snapshot_id: snapshotId,
        data_file: {
          file_path: filePath,
          file_format: 'PARQUET',
          partition: bucket.partVals,
          record_count: bucket.rows.length,
          file_size_in_bytes: parBytes.byteLength,
          lower_bounds: lowerBounds,
          upper_bounds: upperBounds,
          physical_names: physicalNames,
        },
      });
    }

    return addedEntries;
  };

  const commitNewSnapshot = async (
    meta: IcebergTableMetadataV2,
    operation: 'append' | 'overwrite',
    activeSchema: IcebergSchemaV2,
    allEntries: readonly IcebergDataFileEntry[],
    addedFilesCount: number,
    addedRecordsCount: number,
    tsMs: number,
  ): Promise<IcebergSnapshotV2> => {
    const snapId = ++snapAutoSeq;
    const seqNum = meta['last-sequence-number'] + 1;
    const manifestPath = `${location}/metadata/manifest-${snapId}.json`;
    const manifestListPath = `${location}/metadata/snap-${snapId}-manifest-list.json`;

    await putJson(manifestPath, allEntries);
    await putJson(manifestListPath, [{ manifest_path: manifestPath, sequence_number: seqNum }]);

    const totalRecords = allEntries.reduce((acc, e) => acc + e.data_file.record_count, 0);
    const snap: IcebergSnapshotV2 = {
      'snapshot-id': snapId,
      'parent-snapshot-id': meta['current-snapshot-id'],
      'sequence-number': seqNum,
      'timestamp-ms': tsMs,
      'schema-id': activeSchema['schema-id'],
      'manifest-list': manifestListPath,
      summary: {
        operation,
        'added-data-files': String(addedFilesCount),
        'added-records': String(addedRecordsCount),
        'total-records': String(totalRecords),
      },
    };

    const nextMeta: IcebergTableMetadataV2 = {
      ...meta,
      'last-sequence-number': seqNum,
      'last-updated-ms': tsMs,
      'current-snapshot-id': snapId,
      snapshots: [...meta.snapshots, snap],
      'snapshot-log': [...meta['snapshot-log'], { 'timestamp-ms': tsMs, 'snapshot-id': snapId }],
    };
    await writeMetadata(nextMeta);
    return snap;
  };

  return {
    name,
    location,
    store,

    metadata: loadCurrentMetadata,

    async appendRows(rows: readonly Row[], timestampMs = Date.now()): Promise<IcebergSnapshotV2> {
      let meta = await loadCurrentMetadata();
      let activeSchema = meta.schemas.find((s) => s['schema-id'] === meta['current-schema-id'])!;

      // Auto-infer schema on first append if created without explicit schema
      if (activeSchema.fields.length === 0 && rows.length > 0) {
        const inferred = inferIcebergFields(rows, 1);
        const partFields: IcebergPartitionField[] = (options.partitionBy ?? []).map((pCol, idx) => {
          const src = inferred.find((f) => f.name.toUpperCase() === pCol.toUpperCase());
          return {
            'source-id': src?.id ?? idx + 1,
            'field-id': 1000 + idx,
            name: pCol,
            transform: 'identity',
          };
        });
        activeSchema = { type: 'struct', 'schema-id': 0, fields: inferred };
        meta = {
          ...meta,
          'last-column-id': inferred.length,
          schemas: [activeSchema],
          'partition-specs': [{ 'spec-id': 0, fields: partFields }],
        };
      }

      const prevSnap = meta.snapshots.find((s) => s['snapshot-id'] === meta['current-snapshot-id']);
      const priorEntries = prevSnap ? await loadSnapshotEntries(prevSnap) : [];
      const partSpec = meta['partition-specs'][0]!;
      const nextSnapIdPeek = snapAutoSeq + 1;
      const added = await writePartitionedDataFiles(rows, activeSchema, partSpec, nextSnapIdPeek);

      return commitNewSnapshot(
        meta,
        'append',
        activeSchema,
        [...priorEntries, ...added],
        added.length,
        rows.length,
        timestampMs,
      );
    },

    async overwritePartition(
      partitionMatch: Readonly<Record<string, string | number | boolean>>,
      newRows: readonly Row[],
      timestampMs = Date.now(),
    ): Promise<IcebergSnapshotV2> {
      const meta = await loadCurrentMetadata();
      const activeSchema = meta.schemas.find((s) => s['schema-id'] === meta['current-schema-id'])!;
      const prevSnap = meta.snapshots.find((s) => s['snapshot-id'] === meta['current-snapshot-id']);
      const priorEntries = prevSnap ? await loadSnapshotEntries(prevSnap) : [];

      const retained = priorEntries.filter((entry) => {
        for (const [pk, pv] of Object.entries(partitionMatch)) {
          const actual =
            entry.data_file.partition[pk] ??
            entry.data_file.partition[pk.toUpperCase()] ??
            entry.data_file.partition[pk.toLowerCase()];
          if (actual !== pv) return true;
        }
        return false;
      });

      const partSpec = meta['partition-specs'][0]!;
      const added = await writePartitionedDataFiles(
        newRows,
        activeSchema,
        partSpec,
        snapAutoSeq + 1,
      );

      return commitNewSnapshot(
        meta,
        'overwrite',
        activeSchema,
        [...retained, ...added],
        added.length,
        newRows.length,
        timestampMs,
      );
    },

    async evolveSchema(changes: readonly IcebergSchemaEvolutionChange[]): Promise<IcebergSchemaV2> {
      const meta = await loadCurrentMetadata();
      const curSchema = meta.schemas.find((s) => s['schema-id'] === meta['current-schema-id'])!;
      let lastColId = meta['last-column-id'];
      let nextFields = [...curSchema.fields];

      for (const ch of changes) {
        if (ch.op === 'add') {
          lastColId += 1;
          nextFields.push({
            id: lastColId,
            name: ch.name,
            required: Boolean(ch.required),
            type: logicalToIcebergType(ch.type),
          });
        } else if (ch.op === 'rename') {
          nextFields = nextFields.map((f) =>
            f.name.toUpperCase() === ch.name.toUpperCase() ? { ...f, name: ch.newName } : f,
          );
        } else if (ch.op === 'drop') {
          nextFields = nextFields.filter((f) => f.name.toUpperCase() !== ch.name.toUpperCase());
        }
      }

      const newSchemaId = meta['current-schema-id'] + 1;
      const evolved: IcebergSchemaV2 = {
        type: 'struct',
        'schema-id': newSchemaId,
        fields: nextFields,
      };
      const nextMeta: IcebergTableMetadataV2 = {
        ...meta,
        'last-column-id': lastColId,
        'current-schema-id': newSchemaId,
        'last-updated-ms': Date.now(),
        schemas: [...meta.schemas, evolved],
      };
      await writeMetadata(nextMeta);
      return evolved;
    },

    async readSnapshot<T extends Row = Row>(
      readOpts: IcebergReadOptions = {},
    ): Promise<IcebergReadResult<T>> {
      const meta = await loadCurrentMetadata();
      let targetSnap: IcebergSnapshotV2 | undefined;

      if (readOpts.snapshotId !== undefined) {
        targetSnap = meta.snapshots.find((s) => s['snapshot-id'] === readOpts.snapshotId);
      } else if (readOpts.asOfTimestamp !== undefined) {
        const eligible = meta.snapshots.filter(
          (s) => s['timestamp-ms'] <= readOpts.asOfTimestamp!,
        );
        targetSnap = eligible[eligible.length - 1];
      } else if (meta['current-snapshot-id'] !== null) {
        targetSnap = meta.snapshots.find((s) => s['snapshot-id'] === meta['current-snapshot-id']);
      }

      if (!targetSnap) {
        return { snapshotId: null, rows: [], dataFilesScanned: 0, dataFilesSkipped: 0 };
      }

      // If reading current snapshot, use latest evolved `current-schema-id`; for historical time-travel, use snapshot's schema
      const schemaForRead =
        readOpts.snapshotId === undefined && readOpts.asOfTimestamp === undefined
          ? meta.schemas.find((s) => s['schema-id'] === meta['current-schema-id'])!
          : (meta.schemas.find((s) => s['schema-id'] === targetSnap!['schema-id']) ??
            meta.schemas.find((s) => s['schema-id'] === meta['current-schema-id'])!);

      const targetFields = readOpts.columns
        ? schemaForRead.fields.filter((f) =>
            readOpts.columns!.some((c) => c.toUpperCase() === f.name.toUpperCase()),
          )
        : schemaForRead.fields;

      const filterField = readOpts.rowGroupFilter
        ? schemaForRead.fields.find(
            (f) => f.name.toUpperCase() === readOpts.rowGroupFilter!.column.toUpperCase(),
          )
        : undefined;

      const entries = await loadSnapshotEntries(targetSnap);
      const outRows: T[] = [];
      let scanned = 0;
      let skipped = 0;

      for (const entry of entries) {
        const df = entry.data_file;
        // 1. Partition pruning
        if (readOpts.partitionFilter) {
          let partMatch = true;
          for (const [pk, pv] of Object.entries(readOpts.partitionFilter)) {
            const actual =
              df.partition[pk] ?? df.partition[pk.toUpperCase()] ?? df.partition[pk.toLowerCase()];
            if (actual !== pv) {
              partMatch = false;
              break;
            }
          }
          if (!partMatch) {
            skipped += 1;
            continue;
          }
        }

        // 2. Manifest `lower_bounds` / `upper_bounds` pruning by immutable column ID
        if (filterField && readOpts.rowGroupFilter) {
          const fid = String(filterField.id);
          if (!fileBoundsMatchFilter(readOpts.rowGroupFilter, fid, df.lower_bounds, df.upper_bounds)) {
            skipped += 1;
            continue;
          }
        }

        const parBytes = await store.getObject(df.file_path);
        if (!parBytes) continue;
        scanned += 1;

        // Map logical evolved field IDs -> physical column names inside this Parquet file
        const physColsToRead = targetFields
          .map((f) => df.physical_names[String(f.id)])
          .filter((n): n is string => Boolean(n));

        const physFilter =
          filterField && readOpts.rowGroupFilter && df.physical_names[String(filterField.id)]
            ? {
                ...readOpts.rowGroupFilter,
                column: df.physical_names[String(filterField.id)]!,
              }
            : undefined;

        const parsed = await readParquet(parBytes, {
          ...(physColsToRead.length > 0 ? { columns: physColsToRead } : {}),
          ...(physFilter ? { rowGroupFilter: physFilter } : {}),
        });

        for (const rawRow of parsed.rows) {
          const mapped: Record<string, unknown> = {};
          for (const f of targetFields) {
            const physName = df.physical_names[String(f.id)];
            mapped[f.name] = physName ? (rawRow[physName] ?? null) : null;
          }
          outRows.push(mapped as T);
        }
      }

      return {
        snapshotId: targetSnap['snapshot-id'],
        rows: outRows,
        dataFilesScanned: scanned,
        dataFilesSkipped: skipped,
      };
    },

    async expireSnapshots(expOpts): Promise<{ expiredSnapshotIds: number[]; deletedFiles: number }> {
      const meta = await loadCurrentMetadata();
      const retainLast = Math.max(1, expOpts.retainLast ?? 1);
      const keepIds = new Set<number>();
      if (meta['current-snapshot-id'] !== null) keepIds.add(meta['current-snapshot-id']);
      for (const s of meta.snapshots.slice(-retainLast)) {
        keepIds.add(s['snapshot-id']);
      }

      const survivingSnaps: IcebergSnapshotV2[] = [];
      const expiredSnaps: IcebergSnapshotV2[] = [];
      for (const s of meta.snapshots) {
        if (keepIds.has(s['snapshot-id']) || s['timestamp-ms'] >= expOpts.olderThanMs) {
          survivingSnaps.push(s);
        } else {
          expiredSnaps.push(s);
        }
      }

      if (expiredSnaps.length === 0) {
        return { expiredSnapshotIds: [], deletedFiles: 0 };
      }

      const referencedFiles = new Set<string>();
      for (const s of survivingSnaps) {
        referencedFiles.add(s['manifest-list']);
        const entries = await loadSnapshotEntries(s);
        for (const e of entries) referencedFiles.add(e.data_file.file_path);
      }

      let deletedFiles = 0;
      if (typeof store.deleteObject === 'function') {
        for (const s of expiredSnaps) {
          const entries = await loadSnapshotEntries(s);
          for (const e of entries) {
            if (!referencedFiles.has(e.data_file.file_path)) {
              await store.deleteObject(e.data_file.file_path);
              deletedFiles += 1;
            }
          }
          if (!referencedFiles.has(s['manifest-list'])) {
            await store.deleteObject(s['manifest-list']);
            deletedFiles += 1;
          }
        }
      }

      const survivingSet = new Set(survivingSnaps.map((s) => s['snapshot-id']));
      const nextMeta: IcebergTableMetadataV2 = {
        ...meta,
        'last-updated-ms': Date.now(),
        snapshots: survivingSnaps,
        'snapshot-log': meta['snapshot-log'].filter((l) => survivingSet.has(l['snapshot-id'])),
      };
      await writeMetadata(nextMeta);

      return {
        expiredSnapshotIds: expiredSnaps.map((s) => s['snapshot-id']),
        deletedFiles,
      };
    },
  };
}
