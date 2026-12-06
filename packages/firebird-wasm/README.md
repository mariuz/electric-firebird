# firebird-wasm

**Firebird Embedded for the Browser (WebAssembly) & Node.js** — a [PGlite](https://pglite.dev)-inspired async TypeScript API around the [Firebird](https://firebirdsql.org) embedded SQL engine.

**[Live SQL Console Demo →](https://mariuz.github.io/electric-firebird/)** · **[Replication Simulator & Demo →](https://mariuz.github.io/electric-firebird/replication.html)** · **[Documentation →](https://github.com/mariuz/electric-firebird/tree/main/docs)**

> **Status:** Alpha (`0.x`) — all features below are implemented and tested in CI, though minor API details may evolve before `1.0`.

## Installation

```bash
npm install firebird-wasm
```

The package ships the compiled WebAssembly engine (`firebird-embedded-st.wasm` and `firebird-embedded.wasm`), so the browser backend needs nothing else — no Emscripten, no Firebird installation, and no server.

The **Node.js native backend** (`FirebirdLite`) connects to a Firebird server or native embedded engine through `node-firebird-driver-native`, which loads `libfbclient.so` / `libfbclient.dylib` / `fbclient.dll` on the host. Because it is declared in `optionalDependencies`, browser-only projects can skip it:

```bash
npm install firebird-wasm --omit=optional
```

See [Firebird server packages](https://firebirdsql.org/en/server-packages/) if you also want the native Node.js client.

## Backends & subpath exports

| Import | Engine / Module | Needs |
|--------|-----------------|-------|
| `firebird-wasm` | Native driver → Firebird server or embedded (`FirebirdLite`) + shared helpers | Firebird client library |
| `firebird-wasm/browser` | Firebird 5.0 LTS / 6.0 compiled to WebAssembly (`FirebirdBrowser`, `IndexedDBVFS`, `OPFSVFS`) | Browser or Node.js |
| `firebird-wasm/browser/worker-entry` | Dedicated Web Worker entry point for the WASM engine | Browser Worker |
| `firebird-wasm/react` | React `<FirebirdProvider>`, `useFirebird`, `useQuery`, `useLiveQuery`, `useSyncStatus`, `useColumnarQuery`, `useLiveIncrementalQuery` | React 18+ |
| `firebird-wasm/vue` | Vue 3 `provideFirebird`, `useFirebird`, `useQuery`, `useLiveQuery`, `useSyncStatus`, `useColumnarQuery`, `useLiveIncrementalQuery` | Vue 3.3+ |
| `firebird-wasm/svelte` | Svelte 5 `setFirebirdContext`, `getFirebirdContext`, `useFirebird`, `createQuery`, `createLiveQuery`, `createSyncStatus`, `createColumnarQuery`, `createLiveIncrementalQuery` | Svelte 4/5+ |
| `firebird-wasm/solid` | SolidJS `setFirebirdContext`, `useFirebird`, `createQuery`, `createLiveQuery`, `createSyncStatus`, `createColumnarQuery`, `createLiveIncrementalQuery` | SolidJS 1.7+ |
| `firebird-wasm/tanstack` | TanStack Query (`createFirebirdQueryOptions`, `connectFirebirdQueryClient`) | `@tanstack/query-core` (optional) |
| `firebird-wasm/tanstack-db` | TanStack DB sync collections (`createFirebirdCollection`, `electricFirebirdCollectionOptions`, `createLiveDifferentialView`) | `@tanstack/db` (optional) |
| `firebird-wasm/pgwire` | PostgreSQL v3 binary wire protocol + `COPY` streaming (`createPgWireServer`, `createPgWireSession`, CLI `serve-pgwire`) | Node.js TCP / WebSocket |
| `firebird-wasm/parquet` | Zero-dependency Apache Parquet `PAR1` reader/writer & pushdown (`writeParquet`, `readParquet`, `exportParquet`, `loadParquet`, CLI `export-parquet` / `import-parquet`) | Browser or Node.js |
| `firebird-wasm/prisma` | `@prisma/driver-adapter-utils`-compatible adapter (`createFirebirdPrismaAdapter`) + `uuidv7()` / `ulid()` | Prisma 5.12+ / 6+ (optional) |
| `firebird-wasm/typeorm` | Bounded connection pool (`createConnectionPool`) & TypeORM `Driver` / `QueryRunner` (`createFirebirdTypeOrmDriver`) | TypeORM 0.3+ (optional) |
| `firebird-wasm/rxdb` | RxDB storage adapter (`getRxStorageFirebird`) backed by Firebird SQL | RxDB 15+ (optional) |
| `firebird-wasm/repl` | `<firebird-repl>` interactive SQL console + Schema, Migrations, Profiler, Plan, Replication & Arrow/Sync inspector | Browser custom elements |
| `firebird-wasm/electric` | ElectricSQL client sync (`syncShapeToTable`, `syncShapesToTables`, `syncShapes`, `createWriteQueue`) | `FirebirdBrowser` / `FirebirdLite` |
| `firebird-wasm/electric-server` | Firebird-backed Electric shape feed & write ingestion (`createShapeServer`, `applyWrite`) | `FirebirdLite` / `FirebirdBrowser` |
| `firebird-wasm/kysely` | Kysely dialect (`FirebirdDialect`, `createKysely`) & TypeScript schema codegen (`generateKyselyTypes`) | Kysely 0.27+ (optional) |
| `firebird-wasm/drizzle` | Drizzle-style query builder (`drizzle`, `firebirdTable`) & schema codegen (`generateDrizzleSchema`) | Drizzle ORM 0.30+ (optional) |
| `firebird-wasm/vector` | Float32/Int8 vector codec, persistent HNSW ANN index (`HnswIndex`, `createVectorIndex`), SQL UDRs, and `vectorSearch` | `FirebirdBrowser` / `FirebirdLite` |
| `firebird-wasm/fts` | Okapi BM25 full-text search (`Bm25Index`, `createFtsIndex`), stemming/highlighting UDRs, and RRF `hybridSearch` | `FirebirdBrowser` / `FirebirdLite` |
| `firebird-wasm/columnar` | Standalone zero-copy columnar vector decoder (`decodeBinaryResultColumnar`) & Apache Arrow IPC V5 codec (`encodeArrowIpc`, `decodeArrowIpc`) | Browser or Node.js |
| `firebird-wasm/schema` | Standalone Standard Schema v1 row validator (`createRowSchema`, `validateRows`) & schema-aware SQL builder (`createTypedSql<DB>()`) | Browser or Node.js |
| `firebird-wasm/replication` | Logical, journal, `createReplicaRouter` (causal `read-your-writes`), binary `.fdb` / page-diff bootstrap, S3/R2/HTTP WAL PITR (`createObjectStoreReplicationTarget`), WebRTC/WS/HTTP, CRDTs, mesh/hub, DLQ & `"FBCHANGELOG\0"` | `FirebirdBrowser` / `FirebirdLite` |
| `firebird-wasm/cli` | `npx firebird-wasm` developer CLI (`query`, `repl`, `codegen --kysely\|--drizzle`, `migrate`, `dump`, `restore`, `inspect-changelog`, `sync`, `wal-ship`, `pitr-restore`, `bench`) | Node.js 18+ |

## Quick start — Browser (WASM)

```ts
import { FirebirdBrowser } from 'firebird-wasm/browser';

const db = new FirebirdBrowser('mydb', {
  worker: new Worker('/firebird-engine-worker.js'),
});

await db.exec('CREATE TABLE notes (id INTEGER PRIMARY KEY, title VARCHAR(200))');
await db.exec('INSERT INTO notes VALUES (?, ?)', [1, 'Hello']);

const { rows } = await db.query('SELECT * FROM notes');
// [{ ID: 1, TITLE: 'Hello' }]

await db.persist();
await db.close();
```

Use `'mydb'` for incremental IndexedDB persistence, `'opfs://mydb'` for direct Origin Private File System block I/O inside a Worker, or `'memory://'` for an ephemeral in-memory database.

The default build (`firebird-embedded-st.js`) runs single-threaded without `SharedArrayBuffer` or COOP/COEP headers. The threaded build (`wasmGlueFile(true)`, `threads: true`) adds statement and idle timeouts and requires a [cross-origin isolated](https://github.com/mariuz/electric-firebird/blob/main/docs/integration.md#2-the-two-hard-requirements-and-the-build-without-them) page and a Worker. See the [Integration Guide](https://github.com/mariuz/electric-firebird/blob/main/docs/integration.md) and [Engine Builds](https://github.com/mariuz/electric-firebird/blob/main/docs/builds.md).

## Quick start — Node.js (`FirebirdLite`)

```ts
import { FirebirdLite } from 'firebird-wasm';

// Connect to a Firebird server (or pass '/tmp/my-app.fdb' for native embedded mode)
const db = new FirebirdLite('localhost:/tmp/my-app.fdb', {
  username: 'SYSDBA',
  password: 'masterkey',
});

await db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, name VARCHAR(100))');
await db.query('INSERT INTO items VALUES (?, ?)', [1, 'hello']);

const result = await db.query('SELECT id, name FROM items ORDER BY id');
console.log(result.rows);   // [{ ID: 1, NAME: 'hello' }]
console.log(result.fields); // [{ name: 'ID' }, { name: 'NAME' }]

await db.transaction(async (tx) => {
  await tx.exec('UPDATE items SET name = ? WHERE id = ?', ['world', 1]);
  // committed on return, rolled back if an error is thrown (or via tx.rollback())
});

await db.close();
```

### Core API (`FirebirdBrowser` & `FirebirdLite`)

- **Unified, pipelined, streaming, Arrow, materialized-view, virtual-table & table APIs**: `openDatabase(uri, opts?)`, `syncDatabaseSchema(desiredSourceOrSql, targetDb, { dryRun?, allowDestructive? })`, `db.createMaterializedView(name, selectSql, { primaryKey?, indexes?, refreshStrategy? })`, `db.listMaterializedViews()`, `db.registerVirtualTable(name, provider, { primaryKey?, ttlMs? })`, `db.table<T>(name, { primaryKey?, schema?, cacheStatements? })` (`insert`, `insertMany`, `insertArrow`, `upsert`, `upsertMany`, `upsertArrow`, `findMany`, keyset `findPage`, `close()`), `db.loadArrowIpc(table, source, { createTable?, upsertMatching? })`, `ndjsonToArrowStream()` / `csvToArrowStream()` / `arrowToNdjsonStream()` / `arrowToCsvStream()`, `db.pipeline()`, `db.preparePipeline()`, `db.queryColumnar()`, `db.queryColumnarStream()`, `db.queryArrow()`, `db.queryArrowStream()` (`decodeArrowIpcBatches`), `db.queryStream<T>()`, `db.prepare(sql)`, `` sql`...` `` & `createTypedSql<DB>(db)`
- **Auto-synced quantized vector, hybrid BM25 search, semantic cache & RAG packer**: `createSemanticCache(db, { similarityThreshold?, ttlMs?, maxEntries?, quantization? })` (`FB_SEMANTIC_CACHE$`), `mmrRerank()` (`diversityLambda` on `vectorSearch` & `hybridSearch`), `packRagContext(hits, { tokenBudget, dedupeOverlap? })`, `createVectorIndex(db, { table, column, quantization?: 'int8' | 'binary', autoSync?: true })`, `createFtsIndex(db, { table, columns, autoSync?: true })`, `hybridSearch()`, `quantizeVectorInt8()`, `quantizeVectorBinary()`, `hammingDistance()`, `asReplicationIndexHook()`
- **Collaborative presence, cryptographic audit chains & deterministic PII anonymizer / seeder**: `createPresenceRoom({ peerId, roomId?, broadcastChannel?, websocket?, httpSse? })` + `createPresenceHub()` (`usePresence` / `createPresence`), `createAuditLog(db, { actorResolver?, signKey?, signAlgorithm? })` (`FB_AUDIT_LOG$`, `verifyChain()`, `computeAuditMerkleRoot()`, CLI `verify-audit`), `anonymizeDatabase(src, dstOrInPlace, { rules, seed? })` (CLI `anonymize`), `seedDatabase(db, { rowsPerTable?, seed? })` (CLI `seed`)
- **Guarded MCP server, incremental RAG ingester, OpenTelemetry `/metrics` & encrypted `.fbkp` backups**: `createFirebirdMcpServer(db, { allowWrites?, maxRows?, audit?, enableGraphRag?, enableAdvisor? })` (`npx firebird-wasm mcp`), `chunkDocument()` + `createRagIngester(db, { embed, chunkOptions?, quantization?, semanticCache? })`, `createOtelInstrumentation()` + `parseTraceparent()` / `generateTraceparent()` + `formatPrometheusMetrics()` (`GET /metrics` on `serve-sync`), `createEncryptedBackup()` / `verifyBackupArchive()` / `restoreEncryptedBackup()` (`FBKP\x01`, CLI `backup` & `verify-backup`)
- **Durable job queue & workflows, `WITH RECURSIVE` GraphRAG, zero-downtime online migrator & index advisor**: `createJobQueue(db)` (`enqueue`, `claimNext`, `schedule`, `startWorker`, crash-safe `runWorkflow`, `parseCronExpression`, `nextCronRunAfter`, CLI `worker`), `createKnowledgeGraph(db)` + `compileGraphPatternSql()` + `graphRagSearch()` (`FB_GRAPH_NODES` / `FB_GRAPH_EDGES`, MCP `graph_search`), `createOnlineMigrator(db, plan)` (`expand`, `backfill`, `verifyParity`, `contract`, `rollback`, `runAll`, CLI `migrate-online`), `createWorkloadAdvisor(db)` (`analyze`, `applyRecommendations`, MCP `advise_workload`, CLI `advise`)
- **Time-series rollups & LTTB, 2D spatial R-Tree, CloudEvents v1.0 CDC sink & WinterCG Edge SQL gateway**: `createTimeSeriesStore(db)` (`bucketQuery` with `locf`/`linear` gap-filling, `lttbDownsample()`, `registerPolicy`, `refreshRollup`, `applyRetention`, `registerTimeSeriesFunctions` `TS_BUCKET`), `createSpatialIndex(db, { table, column, autoSync? })` + `RTreeIndex` + `registerSpatialFunctions()` (`ST_DISTANCE_M`, `ST_DWITHIN`, `ST_CONTAINS`, `ST_INTERSECTS`, `ST_AREA_M2`, `ST_ASGEOJSON`), `createChangeStreamSink(db, { sinkId, sink })` + `createHttpWebhookSink()` + `signWebhookPayload()` / `verifyWebhookSignature()` (CLI `cdc-sink`), `createEdgeSqlGateway(db, opts)` + `KeyValuePageVFS`
- **Bitemporal history tables, Event Sourcing CQRS, Auto-GraphQL/REST gateway & Multi-DB `ATTACH` sharded federation**: `createTemporalTable(db, { table, primaryKey? })` (`FB_THIST$<TABLE>`, `queryAsOf`, `queryBetween`, `rewriteTemporalSql` `FOR SYSTEM_TIME AS OF` / `BETWEEN`, `diffRowHistory`, `revertRowAsOf`), `createEventStore(db, { upcasters?, autoProject? })` (`FB_EVENT_STORE$`, `ConcurrencyConflictError`, `loadAggregate`, `registerProjection`, `runProjections`, CLI `projections`), `createAutoApiGateway(db, opts?)` (`POST /graphql` FK batching, `/rest/<table>`, `GET /openapi.json`, CLI `serve-api`), `createDatabaseFederation(db)` (`ATTACH '<uri>' AS <alias>`) + `createShardedPool(shards, opts)` (`rebalanceTable`)
- **Electric Postgres v1.x parity, `JSONB` GIN, `pg_trgm` fuzzy search & Prisma adapter**: `createWasmShapeServer(db, { tables })` (CDN `immutable` chunks + `ETag` `304`, `live_sse=true`, `DELETE /v1/shape`, `subset__*` + `POST` snapshots, relational `IN (SELECT ...)` `move-in`/`move-out` & exact `replica=full` `old_value`), `syncShapeToTable(..., { syncMode: 'on-demand' | 'progressive', autoCreateTable })` (`requestSubset`), `createJsonGinIndex(db, opts)` + `registerJsonbFunctions()` (`FB_JSON_GIN$`, `@>` `contains`, `hasKey`), `createTrigramIndex(db, opts)` + `registerTrigramFunctions()` (`FB_TRGM_INDEX$`, `SIMILARITY`, `WORD_SIMILARITY`, `LEVENSHTEIN`), `createFirebirdPrismaAdapter(db)` (`firebird-wasm/prisma`) + `uuidv7()` / `ulid()`
- **TanStack DB sync collections, algebraic `Z-Set` IVM, `pgwire` v3 server, Electric Auth Proxy & `AGE` property graph**: `createFirebirdCollection(db, opts)` + `electricFirebirdCollectionOptions()` + `createLiveDifferentialView()` (`firebird-wasm/tanstack-db`), `createIncrementalView(db, opts)` (`FB_IVM_VIEWS$` `O(Δ)` `Z-Set` incremental joins & `GROUP BY`), `createPgWireServer(db, opts)` + `createPgWireSession()` (`firebird-wasm/pgwire`, CLI `serve-pgwire`), `createElectricProxy(upstream, opts)` + `createShapeWebhookSink(db, opts)` (`FB_WEBHOOK_OUTBOX$`), `createGraphStore(db, opts)` (`FB_AGE_GRAPHS$` Cypher `*min..max` matching, Dijkstra `shortestPath`, `pageRank`, `connectedComponents`)
- **Collaborative `RGA`/`OR-Map` CRDTs, Apache Parquet `PAR1`, `pgwire` `COPY`, declarative SQL `RLS` & distributed `2PC`/Saga**: `createCollaborativeDoc(db, opts)` (`FB_CRDT_DOCS$`, `encodeStateVector`, `encodeUpdateSince`, `applyUpdate`, `createRichCrdtConflictResolver`), `writeParquet()` / `readParquet()` / `exportParquet()` / `loadParquet()` (`firebird-wasm/parquet`, row-group `min`/`max` pushdown, CLI `export-parquet` / `import-parquet`), `pgwire` `COPY FROM STDIN` / `COPY TO STDOUT` + `pg_catalog`, `createRlsPolicyEngine(db)` (`FB_RLS_POLICIES$` PSQL `BEFORE` triggers + `SELECT` rewriting), `createTwoPhaseCommitCoordinator(db)` (`FB_2PC_TX$`) + `executeSaga()`
- **Apache Iceberg v2 lakehouse, `pgwire` `LISTEN`/`NOTIFY` + `pgoutput` logical replication, `ltree` / range exclusion, blind-index E2EE & connection pool / TypeORM**: `createIcebergTable(opts)` (`FB_ICEBERG_TABLES$`, `appendRows`, `overwritePartition`, `evolveSchema`, `readSnapshot`, `expireSnapshots`, CLI `export-iceberg`), `pgwire` `LISTEN` / `NOTIFY` (`createPgWirePubSubHub`) + `START_REPLICATION ... LOGICAL pgoutput` (`decodePgOutputXLogData`), `createLtreeIndex(db, opts)` + `registerLtreeFunctions()` (`FB_LTREE_INDEX$`) + `createRangeExclusionIndex(db, opts)` (`FB_EXCLUSION_INDEX$`), `createSearchableEncryption(db, opts)` (`FB_BLIND_INDEX$`, `wrapDekWithKek` / `unwrapDekWithKek`), `createConnectionPool(factory, opts)` + `createFirebirdTypeOrmDriver(source)` (`firebird-wasm/typeorm`)
- **Electric write-path ingest & custom mutators, CoW database branching & 3-way merge, `pgwire` `SCRAM-SHA-256` / TLS / `PgBouncer` pooler, `SPARSEVEC`/`ColBERT`/`PQ` vectors & OLAP sketches / Sequelize**: `createElectricIngestServer(db, opts)` + `defineMutator()` + `createIngestWriteSender()` (`FB_MUTATION_LEDGER$`), `createCowPageStore()` + `createBranchManager(db, opts)` (`FB_BRANCHES$`, `diffBranch`, `mergeBranch`, CLI `branch`), `createScramVerifier()` + `createPgCancelRegistry()` + `createPgWirePooler(pool, opts)`, `parseSparseVec()` / `createSparseVectorIndex()` + `colbertMaxSim()` / `createColbertLateInteractionIndex()` + `trainPqCodebook()` / `createPqVectorIndex()` (`FB_VECTOR_PQ$`), `createHyperLogLog()` / `createCountMinSketch()` / `createTDigest()` / `createSketchStore(db)` (`FB_SKETCHES$`, `registerSketchFunctions`), `createFirebirdSequelizeDialect(source)` (`firebird-wasm/sequelize`)
- **Atomic multi-shape barriers, Delta Lake + DuckDB analytical SQL, `pg_partman` partitioning, bi-temporal agentic memory & Arrow Flight / MikroORM**: `createAtomicMultiShapeSync(db, opts)` + `topologicalSortTablesByFk()` (`FB_SHAPE_BARRIERS$`), `createDeltaLakeTable(opts)` (`FB_DELTA_TABLES$`, `_delta_log`, `createCheckpoint`, `vacuum`, CLI `export-delta`) + `rewriteAnalyticalSql()` / `executeAnalyticalSql()` (`QUALIFY`, `PIVOT`, `UNPIVOT`, `GROUP BY ALL`, `SELECT * EXCLUDE`), `createPartitionManager(db)` + `rewritePartitionedSelect()` (`FB_PARTITIONS$`), `createAgentMemoryStore(db)` (`FB_AGENT_MEMORY$`, `FB_AGENT_CHECKPOINTS$`), `createArrowFlightServer(db, opts)` + `createArrowFlightClient()`, `createFirebirdMikroOrmDriver(source)` (`firebird-wasm/mikro-orm`)
- **PowerSync Merkle sync buckets, Roaring Bitmaps + `ASOF JOIN`, Dynamic Data Masking / Differential Privacy, `HALFVEC` / `DiskANN` & SQL/MED FDW / Knex.js**: `defineSyncBucket()` + `createSyncBucketEngine(db, opts)` (`FB_SYNC_BUCKETS$`), `createRoaringBitmap()` + `createRoaringBitmapStore(db)` + `registerRoaringFunctions()` (`FB_ROARING_BITMAPS$`) + `rewriteAsofJoinSql()` / `executeAsofJoin()` / `executePositionalJoin()`, `createDataPrivacyEngine(db, opts)` + `fpeTokenize()` / `fpeDetokenize()` (`FB_MASKING_POLICIES$`, `FB_PRIVACY_BUDGET$`), `encodeHalfVec()` / `decodeHalfVec()` + `createMatryoshkaIndex()` + `createDiskAnnIndex(db, opts)` (`FB_DISKANN_INDEX$`), `createForeignDataWrapper(db, opts)` (`FB_FDW_TABLES$`), `createFirebirdKnexClient(source)` (`firebird-wasm/knex`)
- **`Zero` query-driven AST sync & `HLC` per-column CRDTs, Zone Maps + Split-Block Bloom / `MATCH_RECOGNIZE`, `DBOS` durable workflows & `Zanzibar` ReBAC, `BITVEC`/`RaBitQ` + `GraphRAG` & `pg_graphql` / `Replicache`**: `createZeroQuerySync(db)` + `createHlcColumnCrdt(db, opts)` (`FB_QUERY_SUBSCRIPTIONS$`, `FB_HLC_META$`), `createZoneMapIndex(db, opts)` + `SplitBlockBloomFilter` (`FB_ZONEMAP_INDEX$`) + `executeMatchRecognize()` + `rewriteGroupingSetsSql()`, `createDurableWorkflowEngine(db)` (`FB_DBOS_WORKFLOWS$`) + `createZanzibarEngine(db)` (`FB_ZANZIBAR_TUPLES$`), `encodeBitVec()` / `decodeBitVec()` + `createRaBitQIndex(db, opts)` (`FB_RABITQ_INDEX$`) + `createGraphRagEngine(db)` (`FB_GRAPH_COMMUNITIES$`), `createGraphqlEngine(db)` (`FB_GRAPHQL_META$`), `createFirebirdReplicacheAdapter(db, opts)` (`firebird-wasm/replicache`)
- **Standard Schema v1 & errors**: `Zod` / `Valibot` / `ArkType` / `createRowSchema` validation (`{ schema }`, `SchemaValidationError`), structured `FirebirdError` (`gdscode`, `sqlcode`, `sqlState`, `hint`), `[Symbol.asyncDispose]()` (`await using db = ...`)
- **Replication, SSE Fanout, Column E2EE, JWKS/RLS Auth, Arrow Bootstrap, Read/Write Router, S3/R2 WAL PITR & CLI `serve-sync`**: `createSseReplicationHub()` + `createSseReplicationClient()` (`Last-Event-ID` catch-up, `liveSse: true`), `createColumnEncryptionTransformer()` (`enc:v1:<kid>:...` AES-256-GCM + AAD + `rotateKey()`), `createJwksKeyProvider({ jwksUrl, cacheTtlMs? })` + `signSyncJwt()` / `verifySyncJwt()` / `createJwtTenantAuthResolver()` (with fine-grained per-table `rls` row predicates & live token rotation via `client.setAuthToken()` / `wsPeer.refreshAuth()`), `createTenantReplicationSlice({ primary, replica, tenantColumn, tenantId, bootstrapStrategy: 'arrow-ipc' })` (`TenantIsolationError`), `createReplicaRouter({ primary, replicas, consistency: 'read-your-writes', failover })`, `syncDatabases()`, `db.syncWith()`, `startCliReplicationServer()` (`npx firebird-wasm serve-sync --jwt-secret / --jwks-url`, `schema-diff`, `schema-push`, `export-arrow`, `import-arrow`), `createObjectStoreReplicationTarget({ checkpointEverySegments, autoPruneBeforeCheckpoint })` + `restoreDatabaseToPointInTime()` (AWS SigV4), `createWebRtcReplicationPeer()`, `createResilientWebSocketPeer()`
- **Durable optimistic local-first outbox, Undo/Redo & reactive live queries**: `createUndoRedoManager(db, { optimisticStore?, broadcastChannel? })` (`useUndoRedo` / `createUndoRedo`), `createOptimisticMutationStore(db, { persist: true, broadcastChannel?, syncHandle? })` (`hydrate()`, `rebase()`), `useTable<T>()` / `createTable<T>()`, `useOptimisticMutation()` / `createOptimisticMutation()`, `db.live()`, `db.liveIncremental(sql, params?, { key, table? })` (structural row-reference sharing + `applyChanges()`), `db.liveColumnar(sql, params?)`, `db.listen()`, `db.notify()`
- **Transactions**: `db.transaction(fn, options?)`, `tx.savepoint(fn)`, `tx.rollback()`
- **Schema & migrations**: `db.describeQuery(sql)`, `db.explain(sql, options?)`, `db.introspect()`, `db.migrate(migrations)`, `diffSchema()`, `generateMigration()`
- **Bulk & BLOB streaming**: `db.copyFromStream()`, `db.copyToStream()`, `db.createBlobStream()`, `db.openBlobStream()`, `db.dumpDataDir()`, `db.dumpDataStream()`, `db.loadDataStream()`
- **Snapshots & encryption**: `db.snapshot()`, `db.restoreSnapshot()`, `db.branch()`, `db.exportDiff()`, `db.applyDiff()`, AES-256-GCM `encryptionKey`
- **Extensibility & observability**: `db.registerFunction()`, `db.registerProcedure()`, `db.live()`, `db.listen()`, `db.notify()`, `db.databaseInfo()`, `db.sweep()`, `db.onQuery()`, `db.monitorStats()`

Full documentation:

- [Integration Guide](https://github.com/mariuz/electric-firebird/blob/main/docs/integration.md)
- [API Reference](https://github.com/mariuz/electric-firebird/blob/main/docs/api.md)
- [Browser / WASM Storage & Encryption](https://github.com/mariuz/electric-firebird/blob/main/docs/browser.md)
- [Database Replication Guide](https://github.com/mariuz/electric-firebird/blob/main/docs/replication.md)
- [Roadmap & PGlite Comparison](https://github.com/mariuz/electric-firebird/blob/main/docs/roadmap.md)

## Testing

```bash
FIREBIRD_PASSWORD=masterkey npm test
```

## License

Apache-2.0
