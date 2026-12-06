/**
 * repl-types.ts – Public TypeScript Interfaces for `<firebird-repl>` (`M28 Item 5`).
 */

import type { ParsedQueryPlan } from './plan-tree';
import type {
  AppliedMigration,
  ArrayRow,
  DatabaseInfo,
  ExplainOptions,
  FieldInfo,
  IntrospectOptions,
  MigrateOptions,
  MonitorStats,
  QueryResult,
  SchemaIntrospection,
  SweepResult,
} from '../types';
import type { ReplicationStats } from '../replication';
import type { ColumnarQueryResult } from '../columnar';
import type { SyncHandleLike } from '../frameworks/sync-store';
import type { OptimisticMutationStore, OptimisticStoreSnapshot } from '../optimistic-store';
import type { UndoRedoEntry, UndoRedoManager } from '../undo-redo';
import type { MaterializedViewInfo } from '../materialized-view';
import type { DeclarativeSchemaInput, SchemaSyncResult } from '../schema-sync';
import type { AuditChainVerificationResult, AuditSignAlgorithm } from '../audit-log';
import type { McpToolDescriptor } from '../mcp-server';
import type { PresenceRoom } from '../replication/presence';
import type { ReplSearchIndexSummary } from './repl-actions';
import type {
  ArrowIngestResult,
  ArrowIngestSource,
  LoadArrowIpcOptions,
} from '../arrow-ingest';
import type { WorkloadAdvisorReport } from '../workload-advisor';
import type { JobQueueStats } from '../job-queue';
import type { TimeSeriesPolicyInfo } from '../timeseries';
import type { TemporalTableInfo } from '../temporal-table';
import type { EventProjectionStatus } from '../event-store';
import type { JsonGinIndexInfo } from '../jsonb-gin';
import type { TrigramIndexInfo } from '../trigram';
import type { IncrementalViewInfo } from '../ivm';
import type { PropertyGraphSummary } from '../age-graph';
import type { RlsPolicyInfo } from '../rls-policy';
import type { PersistedCrdtDocSummary } from '../crdt-doc';
import type { PersistedIcebergTableSummary } from '../iceberg';
import type { LtreeIndexInfo } from '../ltree-range';
import type { PersistedDatabaseBranch } from '../cow-branch';
import type { PersistedSketchSummary } from '../olap-sketches';
import type { PersistedDeltaTableSummary } from '../delta-lake';
import type { PersistedPartitionInfo } from '../partition-manager';
import type { PersistedForeignTableInfo } from '../foreign-data-wrapper';
import type { PersistedMaskingPolicyInfo } from '../data-privacy';
import type { PersistedWorkflowInfo, ZanzibarTuple } from '../dbos-zanzibar';

export type {
  WorkloadAdvisorReport,
  JobQueueStats,
  TimeSeriesPolicyInfo,
  TemporalTableInfo,
  EventProjectionStatus,
  JsonGinIndexInfo,
  TrigramIndexInfo,
  IncrementalViewInfo,
  PropertyGraphSummary,
  RlsPolicyInfo,
  PersistedCrdtDocSummary,
  PersistedIcebergTableSummary,
  LtreeIndexInfo,
  PersistedDatabaseBranch,
  PersistedSketchSummary,
  PersistedDeltaTableSummary,
  PersistedPartitionInfo,
  PersistedForeignTableInfo,
  PersistedMaskingPolicyInfo,
  PersistedWorkflowInfo,
  ZanzibarTuple,
};

/** Persisted 2D Spatial R-Tree index summary (`FB_SPATIAL_INDEX$`) displayed in `<firebird-repl>` (`M29 Item 5`). */
export interface ReplSpatialIndexSummary {
  readonly name: string;
  readonly table: string;
  readonly column: string;
  readonly keyColumn: string;
  readonly itemCount: number;
}

/** Active tab in the `<firebird-repl>` Schema Inspector, Migration Viewer, Profiler, Query Plan Explorer, Replication & Sync/Arrow Inspector sidebar. */
export type ReplInspectorTab =
  | 'schema'
  | 'migrations'
  | 'profiler'
  | 'plan'
  | 'replication'
  | 'arrow'
  | 'outbox';

export interface ReplEditableTableConfig {
  readonly table: string;
  readonly primaryKey?: string;
}

/** Columnar vector & Apache Arrow IPC stream summary displayed in `<firebird-repl>` (`M20 Item 4`). */
export interface ReplArrowInspectorInfo {
  readonly sql: string;
  readonly rowCount: number;
  readonly arrowIpcBytes: number;
  readonly vectors: ReadonlyArray<{
    readonly name: string;
    readonly kind: string;
    readonly sqlType: string;
    readonly nullCount: number;
    readonly bufferBytes: number;
  }>;
  readonly syncState?: {
    readonly state: string;
    readonly mode: string;
    readonly paused: boolean;
    readonly lagEntries: number;
    readonly replicaLsn: number;
    readonly primaryLsn: number;
  } | null;
}

/** Replication slot summary displayed in the `<firebird-repl>` Replication Inspector. */
export interface ReplReplicationSlotInfo {
  readonly slotName: string;
  readonly nodeId: string;
  readonly confirmedFlushLsn: number;
  readonly updatedAt: string;
}

/** Subscriber watermark summary displayed in the `<firebird-repl>` Replication Inspector. */
export interface ReplReplicationWatermarkInfo {
  readonly peerId: string;
  readonly lastLsn: number;
  readonly updatedAt: string;
}

/** Recent journal entry summary displayed in the `<firebird-repl>` Replication Inspector. */
export interface ReplReplicationJournalEntrySummary {
  readonly lsn: number;
  readonly originNode: string;
  readonly tableName: string;
  readonly op: string;
  readonly pkJson: string;
  readonly createdAt: string;
}

/** Quarantined Dead-Letter Queue (`FB_REPL_DLQ$`) entry summary displayed in the `<firebird-repl>` Replication Inspector. */
export interface ReplReplicationDlqEntrySummary {
  readonly lsn: number;
  readonly subName: string;
  readonly errorMessage: string;
  readonly retryCount: number;
  readonly quarantinedAt: string;
}

/** Native Firebird engine `RDB$PUBLICATIONS` / `RDB$PUBLICATION_TABLES` catalog summary displayed in `<firebird-repl>`. */
export interface ReplEnginePublicationInfo {
  readonly name: string;
  readonly active: boolean;
  readonly autoEnable: boolean;
  readonly publishedTables: readonly string[];
  readonly replicaMode: string | null;
  readonly replicationSequence: number | null;
}

/** Structured replication state returned by `el.replication()` in `<firebird-repl>`. */
export interface ReplReplicationInfo {
  readonly journalTableExists: boolean;
  readonly journalEntryCount: number;
  readonly minJournalLsn: number;
  readonly maxJournalLsn: number;
  readonly slots: ReplReplicationSlotInfo[];
  readonly watermarks: ReplReplicationWatermarkInfo[];
  readonly recentEntries: ReplReplicationJournalEntrySummary[];
  readonly dlqTableExists?: boolean;
  readonly dlqEntryCount?: number;
  readonly dlqEntries?: ReplReplicationDlqEntrySummary[];
  readonly enginePublication?: ReplEnginePublicationInfo | null;
  readonly liveStats?: ReplicationStats | null;
}

/** What the console needs of a database: `FirebirdBrowser` has it. */
export interface ReplDatabase {
  query(
    sql: string,
    params: unknown[],
    options: { rowMode: 'array' },
  ): Promise<QueryResult<ArrayRow>>;
  describeQuery(sql: string): Promise<{ hasResultSet: boolean }>;
  explain?(sql: string, options?: ExplainOptions): Promise<string>;
  databaseInfo?(): Promise<DatabaseInfo>;
  sweep?(): Promise<SweepResult>;
  introspect?(options?: IntrospectOptions): Promise<SchemaIntrospection>;
  monitorStats?(): Promise<MonitorStats>;
  resetMonitorStats?(): void;
  queryColumnar?(sql: string, params?: unknown[]): Promise<ColumnarQueryResult>;
  queryArrow?(sql: string, params?: unknown[]): Promise<Uint8Array>;
  loadArrowIpc?(
    tableName: string,
    source: ArrowIngestSource,
    options?: LoadArrowIpcOptions,
  ): Promise<ArrowIngestResult>;
  execBatch?(sql: string, rows: unknown[][]): Promise<{ affectedRows: number } | void>;
  execute?(sql: string, params?: unknown[]): Promise<{ affectedRows: number }>;
  listMaterializedViews?(): Promise<MaterializedViewInfo[]>;
  transaction<T>(
    fn: (tx: { exec(sql: string): Promise<{ affectedRows: number }> }) => Promise<T>,
  ): Promise<T>;
}

/** One statement the console ran, as it reports it in `firebird-repl-run`. */
export interface ReplEntry {
  sql: string;
  line: number;
  ms: number;
  fields?: FieldInfo[];
  rows?: ArrayRow[];
  affectedRows?: number;
  plan?: string;
  planTree?: ParsedQueryPlan;
  info?: DatabaseInfo;
  sweep?: SweepResult;
  schema?: SchemaIntrospection;
  migrations?: AppliedMigration[];
  stats?: MonitorStats;
  replication?: ReplReplicationInfo;
  arrow?: ReplArrowInspectorInfo;
  outbox?: OptimisticStoreSnapshot;
  error?: Error;
}

/** Public `<firebird-repl>` custom element contract (`firebird-wasm/repl`). */
export interface FirebirdReplElement extends HTMLElement {
  db: ReplDatabase | null;
  replicator?: { stats(): Promise<ReplicationStats> } | null;
  syncHandle?: SyncHandleLike | null;
  optimisticStore?: OptimisticMutationStore | null;
  undoRedoManager?: UndoRedoManager | null;
  presenceRoom?: PresenceRoom | null;
  editableTable?: ReplEditableTableConfig | null;
  value: string;
  inspectorOpen: boolean;
  inspectorTab: ReplInspectorTab;
  run(script?: string): Promise<ReplEntry[]>;
  explain(script?: string, options?: ExplainOptions): Promise<ReplEntry[]>;
  info(): Promise<ReplEntry | undefined>;
  sweep(): Promise<ReplEntry | undefined>;
  schema(options?: IntrospectOptions): Promise<ReplEntry | undefined>;
  migrations(options?: Pick<MigrateOptions, 'tableName'>): Promise<ReplEntry | undefined>;
  profiler(): Promise<ReplEntry | undefined>;
  replication(): Promise<ReplEntry | undefined>;
  inspectArrow(sql?: string): Promise<ReplEntry | undefined>;
  exportArrow(sql?: string): Promise<Uint8Array>;
  importArrow(
    tableName: string,
    source: ArrowIngestSource,
    options?: LoadArrowIpcOptions,
  ): Promise<ArrowIngestResult>;
  inspectOutbox(): Promise<ReplEntry | undefined>;
  editCell(
    tableName: string,
    keyValue: unknown,
    column: string,
    newValue: unknown,
    primaryKey?: string,
  ): Promise<void>;
  undo(): Promise<UndoRedoEntry | null>;
  redo(): Promise<UndoRedoEntry | null>;
  materializedViews(): Promise<MaterializedViewInfo[]>;
  refreshMaterializedView(name: string): Promise<void>;
  searchIndexes(): Promise<ReplSearchIndexSummary[]>;
  spatialIndexes(): Promise<ReplSpatialIndexSummary[]>;
  timeSeriesPolicies(): Promise<TimeSeriesPolicyInfo[]>;
  temporalTables(): Promise<TemporalTableInfo[]>;
  eventProjections(): Promise<EventProjectionStatus[]>;
  jsonGinIndexes(): Promise<JsonGinIndexInfo[]>;
  trigramIndexes(): Promise<TrigramIndexInfo[]>;
  incrementalViews(): Promise<IncrementalViewInfo[]>;
  graphs(): Promise<PropertyGraphSummary[]>;
  rlsPolicies(): Promise<RlsPolicyInfo[]>;
  crdtDocs(): Promise<PersistedCrdtDocSummary[]>;
  icebergTables(): Promise<PersistedIcebergTableSummary[]>;
  ltreeIndexes(): Promise<LtreeIndexInfo[]>;
  branches(): Promise<PersistedDatabaseBranch[]>;
  sketches(): Promise<PersistedSketchSummary[]>;
  deltaTables(): Promise<PersistedDeltaTableSummary[]>;
  partitions(): Promise<PersistedPartitionInfo[]>;
  foreignTables(): Promise<PersistedForeignTableInfo[]>;
  maskingPolicies(): Promise<PersistedMaskingPolicyInfo[]>;
  workflows(): Promise<PersistedWorkflowInfo[]>;
  zanzibarTuples(): Promise<ZanzibarTuple[]>;
  previewSchemaDiff(desiredSource: DeclarativeSchemaInput): Promise<SchemaSyncResult | null>;
  applySchemaPush(
    desiredSource: DeclarativeSchemaInput,
    options?: { allowDestructive?: boolean },
  ): Promise<SchemaSyncResult | null>;
  verifyAuditChain(options?: {
    tableName?: string;
    verifyKey?: CryptoKey | string | Uint8Array;
    signAlgorithm?: AuditSignAlgorithm;
  }): Promise<AuditChainVerificationResult | null>;
  mcpTools(options?: { allowWrites?: boolean }): McpToolDescriptor[];
  prometheusMetrics(): Promise<string>;
  adviseWorkload(extraQueries?: readonly string[]): Promise<WorkloadAdvisorReport | null>;
  jobQueueStats(): Promise<JobQueueStats | null>;
  toggleInspector(tab?: ReplInspectorTab): Promise<void>;
  refreshInspector(): Promise<void>;
  clear(): void;
}
