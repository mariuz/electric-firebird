# Changelog

All notable changes to `firebird-wasm`, `firebird-wasm-engine-st`, and
`firebird-wasm-engine-mt`. This project follows
[semantic versioning](https://semver.org/); stable subpath exports are locked by
[`docs/api-stability.md`](./docs/api-stability.md).

## 1.1.0 — 2026-12-25

Consolidates milestones **M41–M43** plus the live `/multithreaded/` COOP/COEP SQL Console and Replication Simulator redesign.

### Added

- **Zero-Copy Vite Plugin & Virtual Worker Entry (`M43`, `firebird-wasm/vite`):**
  - Added the new **Stable** subpath `firebird-wasm/vite` (`firebirdWasm()`, `VIRTUAL_WORKER_ID = 'virtual:firebird-wasm/worker'`, `resolveFirebirdEngineAssets()`, `buildVirtualWorkerSource()`), automatically resolving and serving `firebird-wasm-engine-st` and `firebird-wasm-engine-mt` `.js`/`.wasm` assets in `vite dev` & `vite preview`, emitting them cleanly in `vite build`, excluding `firebird-wasm*` from `optimizeDeps`, and optionally injecting `COOP`/`COEP` headers (`crossOriginIsolation: true | 'credentialless'`).
  - Eliminated custom `copy-engine.mjs` scripts in Vite apps (`examples/vite`) and expanded the locked API surface snapshot to **30 subpaths** (**15 Stable**, **4,234 locked TypeScript symbols**).
- **Out-of-Band `SharedCancelChannel` & Zero-Loss Preemptive Worker Respawn (`M42`):**
  - Added `SharedCancelChannel` (16-byte lock-free `Int32Array(4)` over `SharedArrayBuffer` + `Atomics`) bound automatically during `WorkerTransport.init()` so `cancelOperation()`, `AbortSignal`, and `{ timeoutMs }` signal cancellation immediately without waiting behind queued `postMessage` frames.
  - Upgraded `WorkerTransport` and `FirebirdBrowser` to accept `() => Worker` factories that preemptively terminate wedged synchronous WASM Workers in `< 1 ms` upon statement timeout or `AbortController.abort()` and transparently restore `idb://`, `opfs://` (with `SyncAccessHandle` lock-release backoff), and `memory://` state on the next query with zero lost committed rows.
- **Fast ODS Template `.fdb` Database Cloning & `DB_GUID` Refresh (`M41`, `3x–7x` Faster Creation):**
  - Added lazy detached `.fdb` template caching (`templateCache?: boolean`, default `true`) on `DirectTransport` and `FirebirdBrowser`, bypassing repeated catalog bootstrap on subsequent `createDatabase()` calls while patching each clone's 16-byte mixed-endian `Firebird::Guid` (`DB_GUID`) across both **ODS 13** (Firebird 5.0 LTS) and **ODS 14** (Firebird 6.0) headers so native `"FBCHANGELOG\0"` replication sees distinct database identities.
  - Added `scripts/cleanup-npm-tags.mjs` to audit and clean up stale `next` dist-tags and superseded pre-releases across all three npm packages.
- **Multi-Threaded GitHub Pages Console (`/multithreaded/`) & Replication Simulator Redesign:**
  - Added a path-scoped COOP/COEP Service Worker (`coi-sw.js`) and `/multithreaded/` SQL Console on GitHub Pages so `SharedArrayBuffer`, `-pthread`, and preemptive statement timeouts run alongside the zero-header single-threaded root console.
  - Redesigned `replication.html` with above-the-fold Primary/Replica comparison, live Convergence & Active Scenario banner, category filter tabs, live search, and 1-click log copy.

### Fixed

- **Duplicate `.wasm` Asset Emission in Monorepo Bundler Builds:** `dist/esm/wasm-loader.js` no longer triggers Vite 8 / Webpack 5 static `new URL(..., import.meta.url)` asset duplication when local `dist/wasm/` artifacts are present.
- **GitHub Pages Deploy Workflow (`deploy-demo.yml`):** builds `packages/firebird-wasm` before `docs:api`, recursively copies sub-routes (`/api/`, `/multithreaded/`), and falls back across recent `Build WASM` runs when triggered after a `publish_only` workflow.

## 1.0.3 — 2026-12-19

### Fixed

- **Replication journal and temporal-table timestamps were off by the local UTC offset:** the capture triggers computed epoch milliseconds from a zoneless `TIMESTAMP '1970-01-01 00:00:00'` literal, which Firebird reads in the session time zone. In Europe/Bucharest every journal `TS` (and so `entry.timestamp` and `entry.hlc`) was two hours ahead of `Date.now()`, and `last-write-wins` between nodes in different time zones compared the wrong times. The literal is now `... 00:00:00 UTC`, in the replication capture trigger and in the temporal-table history trigger. Firebird 3 has no time zones and rejects that literal, so on a Firebird 3 server the triggers keep the zoneless form and `TS` stays the server’s local wall-clock time; `installReplicationTriggers` chooses from the engine version, and `buildReplicationTriggerDdl` takes a new `utcTimestamps` option (default `true`). Triggers already installed keep the old expression until they are installed again (`installReplicationTriggers`, or `createPublication` with `installTriggers: true`); rows journalled before the fix keep their shifted `TS`.

## 1.0.2 — 2026-12-19

Repairs `1.0.0`, whose engine packages reached npm without the engine. Use this version instead of `1.0.0`. (`1.0.1` was tagged but never published to npm: its new tarball check did not understand the JSON that npm 12 prints, and refused the publish.)

### Fixed

- **Engine packages published without their engine (`firebird-wasm-engine-st`, `firebird-wasm-engine-mt`):** `1.0.0-rc.1` and `1.0.0` of both engine packages reached npm with 5 files and no `wasm/firebird-embedded*.{js,wasm}`, so a default `npm install firebird-wasm` failed with `firebird-embedded-st.js not found` and `cdnArtifacts()` pointed at files that do not exist. npm 12 (used by the publish job) applies a nested `.gitignore` even to paths listed in `"files"`; the `wasm/.gitignore` in each engine package is gone and the staged binaries are ignored from the repository root instead. Each engine package's `prepublishOnly` check now asks `npm pack --dry-run` whether the engine files are really in the tarball.

## 1.0.0 — 2026-12-18

First stable release (published under the `latest` npm dist-tag). Everything in `1.0.0-rc.1`, plus one fix.

### Fixed

- **Single-file bundles lost module constants (`dist/esm/package.json`):** `dist/esm/package.json` no longer declares a `"sideEffects"` list. With it, an esbuild bundle that imported both `openDatabase` and a replication export such as `createPublication` skipped the initialiser of modules that the browser client also loads with dynamic `import()`, so `createPublication()` failed with `TypeError: Cannot read properties of undefined (reading 'trim')` (`DEFAULT_REPL_JOURNAL_TABLE` was `undefined`). Unused declarations are still tree-shaken; measured on 0.30.1 the gzipped bundles grow by 0–3 kB and stay inside the `check:bundle` budgets, which now also load such a bundle and call `createPublication`.

## 1.0.0-rc.1 — 2026-12-13

First release candidate for `1.0.0` (published under the `next` npm dist-tag), consolidating **M39** (Release Hardening & API Stability) and **M40** (Optional WASM Engine Packages Split).

### Added

- **Optional WASM Engine Packages & 78%-Smaller Slim Core (`M40`):**
  - Split the compiled WebAssembly binaries into dedicated packages [`firebird-wasm-engine-st`](https://www.npmjs.com/package/firebird-wasm-engine-st) (default single-threaded engine in `optionalDependencies`) and [`firebird-wasm-engine-mt`](https://www.npmjs.com/package/firebird-wasm-engine-mt) (opt-in multi-threaded `SharedArrayBuffer` / `-pthread` engine), shrinking the core `firebird-wasm` tarball from **8.70 MB → 1.93 MB** packed (**29.15 MB → 9.18 MB** unpacked).
  - Added `wasmEnginePackage(threads)` and updated `cdnArtifacts()` to point jsDelivr and unpkg URLs directly at `firebird-wasm-engine-{st,mt}@<version>/wasm/`.
  - Added zero-WASM slim install support (`npm install firebird-wasm --omit=optional`) for Node.js native-driver and CDN-only apps.
- **29-Subpath API Stability Tiers, `.d.ts` Breaking-Change Gate & TypeScript API Reference (`M39`):**
  - Classified all 29 export subpaths into **Stable** (14), **Beta** (11), and **Experimental** (4) in `docs/api-stability.md`, locking 4,192 Stable TypeScript declarations in `api-surface.snapshot.json` via `npm run check:api`.
  - Added static HTML TypeScript API Reference generation (`npm run docs:api` → `/api/` on GitHub Pages), CPU-calibrated WASM benchmark regression gating (`docs/benchmarks.baseline.json`), shared `itWithEngine` / `FB_REQUIRE_ENGINE=1` test harness, Firebird 5.0 LTS required release gating, Node 24 GitHub Actions upgrades, and an automated post-publish `verify-npm` registry smoke test (`npm audit signatures`, CLI, CJS, ESM, live SQL, and `--omit=optional`).

### Fixed

- **PSQL Module Splitting Without `SET TERM` (`#63`):** `db.exec()` / `splitStatements()` now keeps `CREATE` / `ALTER` / `RECREATE` `PROCEDURE`, `FUNCTION`, `TRIGGER`, `PACKAGE`, and `EXECUTE BLOCK` bodies intact even when scripts omit `SET TERM`.
- **Firebird 5.0 LTS (`ODS 13`) Header Replica Mode (`#61`):** `setWasmDatabaseReplicaMode()` now writes `hdr_flags` (`0x6000` at offset 42) on ODS 13 databases instead of ODS 14's byte-26 `hdr_replica_mode` field.

## 0.30.1 — 2026-12-07

### Added

- **Automated npm OIDC Trusted Publishing (`--provenance`):** `v*` tag releases in `.github/workflows/build-wasm.yml` now automatically verify tag/package version parity, run `check-publish.mjs` + `check-bundle-size.mjs`, and publish `firebird-wasm` to npm with cryptographic SLSA/OIDC provenance attestations (including fast `publish_only` tag dispatch).

## 0.30.0 — 2026-12-07

Consolidates milestones **M18–M38** plus dual ESM + CJS tree-shakeable packaging into a single release.

### Added

- **Dual ESM + CommonJS Packaging & Tree-Shaking (`dist/esm/` + `dist/`, `check:bundle`):**
  - Every subpath export (`firebird-wasm`, `/browser`, `/vector`, `/fts`, `/parquet`, `/pgwire`, `/electric`, `/electric-server`, `/replication`, `/columnar`, `/schema`, `/repl`, `/cli`, UI hooks, and ORM drivers) now ships conditional `"import"` (ESM) and `"require"` (CJS) entrypoints with `"sideEffects"` metadata and bundler-friendly dynamic WASM glue loading (`@vite-ignore` / `webpackIgnore`) so Vite, Next.js, Rollup, Webpack, and esbuild work with zero manual `external` configuration.
- **Unified Database API, Columnar / Apache Arrow IPC & Developer CLI (`M18`–`M24`):**
  - Isomorphic `openDatabase(uri)` (`memory://`, `idb://`, `opfs://`, `file://`, `firebird://`), `await using` (`Symbol.asyncDispose`), structured `FirebirdError` (`gdscode`, `sqlState`, `constraint`, `hint`), `db.table<T>()` typed CRUD/upsert/keyset pagination, `db.pipeline()` / `db.preparePipeline()` (`FBP\x01` / `FBP\x02` wire frames), `db.queryColumnar()`, `db.queryArrow()` / `db.loadArrowIpc()` (Apache Arrow IPC V5 + CSV/NDJSON stream converters), `db.createMaterializedView()`, `db.registerVirtualTable()`, Standard Schema v1 (`Zod` / `Valibot` / `ArkType`) + `createTypedSql<DB>()`, and the `npx firebird-wasm` CLI.
- **Local-First Sync, Electric v1.x Parity, Zero AST Sync, PowerSync Buckets & Replicache (`M19`–`M38`):**
  - One-liner `syncDatabases()` / `db.syncWith()` (`mode: 'native' | 'logical'`), `createReplicaRouter()` (`read-your-writes` LSN fencing), S3/R2 SigV4 WAL shipping & PITR (`createObjectStoreReplicationTarget`, `restoreDatabaseToPointInTime`), WebRTC `RTCDataChannel` P2P sync, SSE fanout hub (`createSseReplicationHub`), JWT/JWKS tenant & RLS sync guards, durable optimistic outbox (`FB_OPTIMISTIC_OUTBOX$`) + Undo/Redo, `createWasmShapeServer()` (CDN `/v1/shape` + SSE + `subset__*` + subquery `move-in`/`move-out`), `createElectricIngestServer()` (`FB_MUTATION_LEDGER$`), `createAtomicMultiShapeSync()` (`FB_SHAPE_BARRIERS$`), `createSyncBucketEngine()` (`O(k log N)` Merkle anti-entropy in `FB_SYNC_BUCKETS$`), `createZeroQuerySync()` + `createHlcColumnCrdt()` (`FB_QUERY_SUBSCRIPTIONS$`, `FB_HLC_META$`), TanStack DB (`firebird-wasm/tanstack-db`), and Replicache (`firebird-wasm/replicache`).
- **Open Lakehouse Trio, Columnar Pruning & DuckDB Analytical SQL (`M33`–`M38`):**
  - Zero-dependency Apache Parquet (`PAR1`) reader/writer (`firebird-wasm/parquet`, `writeParquet`, `readParquet`), Apache Iceberg v2 snapshots & schema evolution (`createIcebergTable`, `FB_ICEBERG_TABLES$`), Delta Lake `_delta_log` + `PAR1` checkpoints (`createDeltaLakeTable`, `FB_DELTA_TABLES$`), Apache Arrow Flight SQL RPC (`createArrowFlightServer`), `SplitBlockBloomFilter` (`SBBF`) + Min/Max Zone Maps (`createZoneMapIndex`, `FB_ZONEMAP_INDEX$`), `RoaringBitmap` (`RB32` in `FB_ROARING_BITMAPS$`), `HyperLogLog` / `Count-Min Sketch` / `T-Digest` (`FB_SKETCHES$`), `rewriteAnalyticalSql()` (`QUALIFY`, `PIVOT`, `UNPIVOT`, `GROUP BY ALL`, `SELECT * EXCLUDE`), `executeAsofJoin()`, `executeMatchRecognize()` (SQL:2016 CEP), and `rewriteGroupingSetsSql()` (`GROUPING SETS` / `ROLLUP` / `CUBE`).
- **Vector Quantization (`FLOAT32` / `INT8` / `HALFVEC` / `SPARSEVEC` / `PQ` / `BITVEC` / `RaBitQ`), `DiskANN` & `GraphRAG` (`M25`–`M38`):**
  - Persistent `HnswIndex` (`int8` & binary quantization, `autoSync`), `HALFVEC` (`float16`), Matryoshka (`MRL`) 2-pass funnel search, `Vamana` Filtered-DiskANN (`FB_DISKANN_INDEX$`), `SPARSEVEC` (`SPLADE`), `ColBERT` `MaxSim`, Product Quantization (`FB_VECTOR_PQ$`), 1-bit `BITVEC` + SIGMOD `RaBitQ` (`32x` compression in `FB_RABITQ_INDEX$`), Louvain `GraphRAG` community search (`FB_GRAPH_COMMUNITIES$`), bi-temporal `createAgentMemoryStore()` (`FB_AGENT_MEMORY$`), semantic query cache (`FB_SEMANTIC_CACHE$`), and guarded MCP server (`createFirebirdMcpServer`).
- **PostgreSQL `pgwire` v3, Enterprise Extensions, Security & 7 ORM Drivers (`M28`–`M38`):**
  - `firebird-wasm/pgwire` (`SCRAM-SHA-256`, `SSLRequest` TLS, `COPY` CSV/binary `PGCOPY`, `LISTEN`/`NOTIFY`, `START_REPLICATION ... LOGICAL pgoutput`, `CancelRequest`, `createPgWirePooler`), `JSONB` GIN (`FB_JSON_GIN$`), `pg_trgm` (`FB_TRGM_INDEX$`), `ltree` & range exclusion (`FB_LTREE_INDEX$`, `FB_EXCLUSION_INDEX$`), `Apache AGE` Cypher graphs (`FB_AGE_GRAPHS$`), `Z-Set` IVM (`FB_IVM_VIEWS$`), `pg_partman` (`FB_PARTITIONS$`), SQL/MED `FDW` (`FB_FDW_TABLES$`), `pg_graphql` (`FB_GRAPHQL_META$`), SQL `RLS` (`FB_RLS_POLICIES$`), `DBOS` durable workflows (`FB_DBOS_WORKFLOWS$`), `Zanzibar` ReBAC (`FB_ZANZIBAR_TUPLES$`), Dynamic Data Masking + Feistel `FPE` + Differential Privacy (`FB_MASKING_POLICIES$`, `FB_PRIVACY_BUDGET$`), blind-index E2EE (`FB_BLIND_INDEX$`), and first-class adapters for **Kysely**, **Drizzle**, **Prisma**, **TypeORM**, **Sequelize**, **MikroORM**, and **Knex.js**.

## 0.20.3 — 2026-11-10

### Added

- **Journal compaction & automated retention policies (`compactJournal` / `applyRetentionPolicy`):** coalesce superseded per-row mutations (`INSERT` + `UPDATE` → `INSERT`, `UPDATE` + `UPDATE` → `UPDATE`, `INSERT` + `DELETE` → elided) in `FB_REPL_JOURNAL$` while preserving the high-water LSN, and enforce `maxEntries` / `maxAgeMs` retention limits with optional pre-prune encrypted PITR archive rotation.
- **Replication telemetry & Prometheus / OpenTelemetry export (`createReplicationMetricsCollector` / `formatPrometheusReplicationMetrics`):** collect live replication metrics (`lagEntries`, `lagMs`, `journalDepth`, `activeSlots`, `dlqDepth`, `throughputEntriesPerSec`, `conflictRate`, `bytesTransferred`) and export in Prometheus text exposition or OpenTelemetry format; surface `FB_REPL_DLQ$` quarantined entries in `<firebird-repl>`.
- **Schema-aware replication & DDL compatibility guard (`classifyDdlStatement` / `resolveDdlConflict` / `checkReplicationSchemaCompatibility`):** classify DDL operations into additive vs. destructive changes, support `ddlPolicy: 'apply' | 'idempotent' | 'additive-only'` on subscribers, and inspect source vs. replica catalogs to detect schema drift and generate remediation DDL.
- **Replication Simulator v3 (`demo/public/replication.html`):** interactive 3-node Hub-and-Spoke / Mesh cluster panel, live `watermarks[subscriber][publisher]` matrix, journal compaction controls, `FB_REPL_DLQ$` quarantine/retry inspector, and CI Playwright E2E gate.

### Fixed

- **Publishing:** the npm 0.20.1 package shipped `firebird-embedded.wasm` and `firebird-embedded-st.wasm` that trap on every attach under Node (`createDatabase` and `attachDatabase` alike: `RuntimeError: null function or function signature mismatch`, so no statement runs); they were not the CI build of the same sources, whose files (byte-identical to 0.16.0's) run. `prepublishOnly` now runs each engine build in `dist/wasm` before publishing (`scripts/check-engine.mjs`, also `npm run check:engine`): it creates a database, answers `SELECT 1 FROM rdb$database` and keeps a row, each build in a child process with a time limit (`CHECK_ENGINE_TIMEOUT_MS`, 60 s), since the threaded build's trap leaves the engine silent rather than throwing. Republishing with the CI-built engine attached to the `v0.20.2` release fixes installs of 0.20.x.

## 0.20.2 — 2026-11-07

### Fixed

- **Replication on real Firebird WASM:** quoted the `"PUBLICATION"` column in `FB_REPL_JOURNAL$`, `FB_REPL_SLOTS$` and `FB_REPL_MIRROR$` DDL/DML/queries (`PUBLICATION` is a reserved keyword in Firebird 4.0+).
- **Replication triggers via `FirebirdBrowser`:** `installReplicationTriggers` now executes `CREATE OR ALTER TRIGGER` inside a single transaction statement (`execPsqlDdl`) rather than top-level `exec()`, avoiding `splitStatements()` semicolon truncation on PSQL variable declarations and blocks.
- **Unified LSN sequence & trigger/mirror deduplication:** `recordDml()` and `captureTableChanges()` now draw LSNs from `FB_REPL_LSN_GEN$` (when installed) and normalize primary-key JSON values (`looseKey`) so tables with active PSQL capture triggers are not double-journalled or collided on `FB_REPL_JOURNAL$.LSN` during `sync()`.

## 0.20.1 — 2026-11-06

### Fixed

- **Replication:** `gzipBytes` / `gunzipBytes` awaited `writer.write()` before reading the output stream, which deadlocks in browsers once `CompressionStream` applies backpressure. This hung encrypted/compressed journal segments (`encodeEncryptedJournalSegment`, `exportJournalArchive`) in the browser; the output is now consumed concurrently.
- **Replication Simulator demo:** the "promoted" topology badge no longer resets on the next render, and the binary segment dump decodes its header via `decodeNativeJournalSegment` instead of reading wrong offsets.
- **E2E:** corrected `replication-demo.spec.ts` assertions to match the simulator's real output.

## 0.20.0 — 2026-11-06

### Added

- **Replication (`firebird-wasm/replication`)** — journal-based logical replication on top of `FB_REPL_JOURNAL$`: publications/subscriptions, replication slots, HLC + per-column CRDT conflict resolution, row filters and column projection, HTTP/SSE, BroadcastChannel and WebSocket transports, and Firebird 4/5 binary journal segments (`0x52444246`).
- **Failover & time travel** — `promoteReplica()`, `asOfLsn()` and `rewindToLsn()`; AES-256-GCM + Gzip encrypted journal segments (`0x53444246`).
- **Multi-node topologies** — `createReplicationMesh()` / `createReplicationHub()` with transitive origin routing, `watermarkMatrix()` and quorum `pruneQuorum()`.
- **Dead-letter queue** — `FB_REPL_DLQ$`, `onApplyError`, `validateEntry`, `listDlq()`, `retryDlq()`, `discardDlq()`.
- **PII masking & row transforms** — `transformRow` and `createPiiMaskingTransformer()`.
- **PITR archives** — `exportJournalArchive()` / `applyJournalArchive()`.
- **`<firebird-repl>` replication tab**, the Replication Simulator v2 demo (`replication.html`), `docs/replication.md`, and a Playwright E2E suite for the simulator.

## 0.16.0 — 2026-11-02

### Added

- **JavaScript User-Defined Functions & Procedures (`db.registerFunction()` & `db.registerProcedure()`).**
  - Added `db.registerFunction(name, options, fn)` and `db.registerProcedure(name, options, fn)` on both `FirebirdBrowser` and `FirebirdLite`, plus a static C++ `"JS"` `IExternalEngine` UDR plugin (`JsExternalEngine` in `fb_wasm_api.cpp`) and a transparent PSQL catalog stub + JS expression bridge (`UdrManager`) supporting scalar functions in `SELECT`, `WHERE`, and `COMPUTED BY` columns as well as selectable table-valued procedures (`SELECT * FROM proc(...)`) and `EXECUTE PROCEDURE`.
- **Client-side vector similarity & hybrid RAG search (`firebird-wasm/vector`).**
  - Added the `firebird-wasm/vector` subpath export with `encodeVector`, `decodeVector`, `formatVectorText`, `vectorColumnType`, `cosineDistance`, `cosineSimilarity`, `l2Distance`, `squaredL2Distance`, `dotProduct`, `innerProductDistance`, `vectorNorm`, `normalizeVector`, `registerVectorFunctions(db)`, and hybrid SQL + KNN `vectorSearch(db, options)`.
- **Direct page-level OPFS VFS (`OPFSVFS` & `SyncAccessHandle` PIO).**
  - Added `OPFSVFS` (`firebird-wasm/browser`) mounting an Emscripten filesystem node backed directly by `FileSystemSyncAccessHandle.read(buf, { at })` and `.write(buf, { at })` for zero-MEMFS-copy page-level I/O (`readPage`, `writePage`, `importDatabase`, `exportDatabase`).
- **WebCrypto AES-256-GCM page encryption at rest (`encryptionKey` & `encryptionPassword`).**
  - Added transparent page-level AES-256-GCM encryption at rest (`encryptPage`, `decryptPage`, `deriveEncryptionKey`, `generateEncryptionKey`, `exportEncryptionKey`, `importEncryptionKey`) across `IndexedDBVFS`, `OPFSVFS`, and `FirebirdBrowserOptions` (`encryptionKey`, `encryptionPassword`, `encryptionSalt`) with per-page IVs and AAD binding page numbers to prevent page-swapping attacks.
- **Point-in-time Copy-on-Write snapshots & database branching (`db.snapshot()`, `db.restoreSnapshot()`, `db.branch()`).**
  - Added content-addressable FNV-1a Copy-on-Write page snapshots (`SnapshotStore`, `db.snapshot()`, `db.restoreSnapshot()`, `db.listSnapshots()`, `db.deleteSnapshot()`, and `db.branch()`) on `FirebirdBrowser` and `FirebirdLite` for instant O(changed pages) rollback and isolated database branches.
- **Cross-tab reactive live queries (`BroadcastChannel` invalidation).**
  - Extended `createLiveQuery` (`firebird-wasm/browser`, `firebird-wasm/react`, `firebird-wasm/vue`, `firebird-wasm/svelte`, `firebird-wasm/solid`) with automatic cross-tab `BroadcastChannel` table invalidation (`crossTab`, `channelName`, `notifyTablesChanged`) so writes in one browser tab immediately refresh subscribed queries in sibling tabs.
- **Multi-table transactional Electric shape sync (`syncShapes`).**
  - Added `syncShapes(db, options)` (`firebird-wasm/electric`) coordinating multiple Electric shapes with topological foreign-key ordering (`resolveShapeTableOrder`) and shared atomic batch transactions across parent and child tables.
- **Pushed-down `WHERE` join filtering & batched delta queries in `firebird-wasm/electric-server`.**
  - `createShapeServer` now pushes `where` predicates into a single `ELECTRIC_CHANGES LEFT JOIN <table>` SQL query during incremental delta syncs, batches primary-key lookups (`IN (...)`), and exposes `server.applyWrite()` and `replica=full` old-value diffs.
- **Query profiler & `MON$` telemetry (`db.onQuery()`, `db.monitorStats()`, and `<firebird-repl>` Profiler tab).**
  - Added `QueryProfiler`, `db.onQuery(listener)`, `db.monitorStats()`, `db.resetMonitorStats()` (combining `MON$IO_STATS`, `MON$MEMORY_USAGE`, `MON$TRANSACTIONS`, `MON$STATEMENTS`, and prepare-cache hit rates), and an interactive **Profiler** tab in `<firebird-repl>`.
- **Svelte 5 & SolidJS reactive adapters (`firebird-wasm/svelte` & `firebird-wasm/solid`).**
  - Added `firebird-wasm/svelte` (`createFirebirdStore`, `createLiveQueryStore`, `createQueryStore`) and `firebird-wasm/solid` (`createFirebirdResource`, `createLiveQuerySignal`).

### Changed

- Migrated the unit and WASM console integration test suite from Jest (`ts-jest`) to **Vitest**.

## 0.15.0 — 2026-11-02

### Added

- **Statement handle execution by ID (`_fb_execute_stmt`, `_fb_execute_batch_stmt`, `_fb_query_stmt`, `_fb_query_stmt_binary`, `_fb_cursor_open_stmt`).**
  - Prepared statements (`db.prepare(sql)` and `tx.prepare(sql)`) now execute, batch-execute, query, and stream cursors directly by their pinned integer `StmtHandle` across `DirectTransport`, `serveEngine`, `WorkerTransport`, and `SharedEngineTransport` with zero SQL string re-allocation or marshalling on subsequent calls.
- **Nested transactions / Savepoints (`tx.savepoint(fn)` and `tx.savepoint(name, fn)`).**
  - Added first-class savepoint helpers on both `FirebirdBrowserTransaction` and `FirebirdTransaction` (`SAVEPOINT <name>`, `RELEASE SAVEPOINT <name> ONLY`, and automatic `ROLLBACK TO SAVEPOINT <name>` on error), supporting arbitrary nesting depth.
- **Statement cancellation & query timeouts (`AbortSignal`, `timeoutMs`, `db.cancelOperation()`, and `stmt.setTimeout()`).**
  - Exposed `IAttachment::cancelOperation` (`_fb_cancel_operation`) and `IStatement::setTimeout` (`_fb_stmt_set_timeout`) in the WASM C bridge, transports, `FirebirdBrowser`, and `FirebirdLite`, supporting `{ signal, timeoutMs }` execution options across `query()`, `exec()`, `executeBatch()`, `queryStream()`, and prepared statements.
- **Streaming CSV & JSONLines (`'jsonl'` / `'ndjson'`) import & export (`db.copyFromStream()` / `db.copyToStream()`).**
  - Added Web `ReadableStream` / `WritableStream` bulk table import and export (`copyFromStream` and `copyToStream` on `FirebirdBrowser`, `FirebirdBrowserTransaction`, `FirebirdLite`, and `FirebirdTransaction`) with RFC 4180 CSV and NDJSON parsing/serialization and configurable batch sizes.
- **Interactive Schema Inspector & Migration Viewer in `<firebird-repl>`.**
  - Added a toggleable `.inspector` sidebar panel with **Schema** and **Migrations** tabs (plus programmatic `el.schema()`, `el.migrations()`, `el.toggleInspector()`, and `el.refreshInspector()` methods) rendering live `db.introspect()` catalog metadata and `FB_MIGRATIONS$` history with one-click `SELECT` query population.
- **Drizzle Kit & Kysely Codegen introspection adapters (`generateDrizzleSchema` & `generateKyselyTypes`).**
  - Added `generateDrizzleSchema`, `generateDrizzleSchemaFromCatalog`, `generateKyselyTypes`, and `generateKyselyTypesFromCatalog` (exported from `firebird-wasm/drizzle`, `firebird-wasm/kysely`, `firebird-wasm`, and `firebird-wasm/browser`) to generate typed Drizzle `firebirdTable(...)` definitions (with topological FK sorting, indexes, composite keys, and `relations(...)`) and Kysely `Database` interfaces directly from `db.introspect()`.
- **Pluggable conflict resolution strategies in `createWriteQueue` (`onConflict`).**
  - Added `onConflict` (`'client-wins'`, `'server-wins'`, `'merge'`, or custom resolver callback), `WriteConflict`, `mergeWriteConflict`, `getServerRow`, and `onConflictResolved` to `firebird-wasm/electric` (`createWriteQueue`), handling conflicts both when flushing offline mutations after reconnect and when reconciling live Electric shape batches.

## 0.14.0 — 2026-10-27

### Added

- **Zero-copy `FBR\x01` binary result buffer transfer across `WorkerTransport` and `SharedEngineTransport`.**
  - `DirectTransport`, `WorkerTransport`, `SharedEngineTransport`, and `serveEngine`
    now execute `query` and `cursor_fetch` over the packed `"FBR\x01"` binary
    wire format (`_fb_query_binary` and `_fb_cursor_fetch_binary`), copying a
    single contiguous `ArrayBuffer` slice from `HEAPU8`, transferring its
    ownership zero-copy across `Worker.postMessage` / `MessagePort.postMessage`
    via the `transfer` list, and decoding on the consumer side with
    `decodeBinaryResultSet` + `peekBinaryResultShapeId` + lazy `shape_columns`
    hydration.
  - Added `patchBinaryResultSetColumns(buffer, columns)` in
    `firebird-wasm/browser` (`binary-result.ts`) to inline column descriptors
    into a shape-ID-addressed `"FBR\x01"` buffer when needed.
- **Firebird 5.0 LTS (`v5.0-release`, ODS 13.1) & Firebird 6.0 (`master`, ODS 14.0) WASM build support.**
  - `wasm/build.sh` now accepts `--firebird-ref <ref>` (and `FB_GIT_REF`, with
    shorthands `5` / `5.0` / `v5.0` → `v5.0-release` and `6` / `6.0` / `v6.0` →
    `master`), detects Firebird's major version, selects version-specific patches
    under `wasm/patches/v5.0/` when targeting Firebird 5.0, and automatically
    invalidates native bootstrap and Emscripten build caches when the Firebird
    `HEAD` commit changes.
  - `wasm/CMakeLists.txt` adapts source lists across Firebird 5.0 and 6.0 (conditional
    `Schema.epp` / `Update.cpp`, `StatementMetadata.cpp`, `Savepoint.cpp`,
    `CharSetContainer.cpp`, `Monitoring.cpp`, and `LocalStatus.h` shim for 5.0).
  - Added `_fb_wasm_purge_cached_statements` in `fb_wasm_api.cpp` so idle unpinned
    cached statements are released before DDL / database drop operations.
  - Added a `build-wasm-v5` job to `.github/workflows/build-wasm.yml` that builds
    and tests the Firebird 5.0 LTS WASM engine (`firebird-wasm-v5.0` artifact)
    alongside Firebird 6.0.

## 0.13.0 — 2026-10-27

### Added

- **Prepared statement cursor streaming (`stmt.queryStream(params?, options?)`).**
  `PreparedStatement` (`db.prepare(sql)` and `tx.prepare(sql)`) on both
  `FirebirdBrowser` and `FirebirdLite` now exposes `stmt.queryStream(params?, options?)`
  returning an `AsyncIterableIterator<T>` that streams rows in configurable
  batches (`batchSize`, `rowMode`) without re-preparing the SQL statement.
- **Schema introspection & transactional migrations (`db.introspect()` and `migrate()`).**
  Added `db.introspect()`, `db.migrate(migrations, options?)`, `migrate(db, migrations, options?)`,
  and `getAppliedMigrations(db, options?)` across `FirebirdBrowser` and
  `FirebirdLite`, querying Firebird's `RDB$RELATIONS`, `RDB$RELATION_FIELDS`,
  `RDB$FIELDS`, `RDB$INDICES`, `RDB$RELATION_CONSTRAINTS`, `RDB$REF_CONSTRAINTS`,
  `RDB$TRIGGERS`, and `RDB$GENERATORS` into typed `DatabaseSchema` metadata
  (`tables`, `views`, `sequences`) and running ordered transactional SQL/callback
  migrations tracked in `FB_MIGRATIONS$`.
- **Database maintenance & garbage-collection sweep (`db.sweep()` and `<firebird-repl>` `Sweep` button).**
  Exposes `isc_dpb_sweep = isc_dpb_records` via `_fb_sweep` in the WASM C bridge
  and `db.sweep()` on both `FirebirdBrowser` and `FirebirdLite` (plus a `Sweep`
  button in `<firebird-repl>`), returning a `SweepResult` with before/after
  `DatabaseInfo` snapshots, `oitAdvancedBy`, and `reclaimedPages`.
- **Durable offline write queue for Electric sync (`createWriteQueue` persistence & pre-image rollback).**
  `createWriteQueue` in `firebird-wasm/electric` now persists pending mutations
  along with captured `BEFORE_JSON` row pre-images in a local `FB_WRITE_QUEUE$`
  table inside Firebird, surviving page reloads, automatically restoring local
  rows when the server rejects a write (`WriteRejected`) or when `discard(id)` /
  `clear()` is called, and providing `pause()`, `resume()`, `onFlush`, and
  automatic `online` event flushing.
- **Segmented BLOB streaming (`db.openBlobStream()` and `db.createBlobStream()`).**
  Exposes `IBlob::getSegment` and `IBlob::putSegment` through `_fb_blob_create`,
  `_fb_blob_put_segment`, `_fb_blob_open_id`, `_fb_blob_open_query`,
  `_fb_blob_get_segment`, and `_fb_blob_close` in the WASM C bridge and Web
  `ReadableStream<Uint8Array>` / `BlobWritableStream` APIs (`db.openBlobStream()`,
  `tx.openBlobStream()`, `db.createBlobStream()`, `tx.createBlobStream()`) on
  both `FirebirdBrowser` and `FirebirdLite`, with direct `BlobHandle` binding in
  parameterized `INSERT`/`UPDATE` statements.
- **Packed binary result buffer across the WASM C bridge (`_fb_query_binary` & `_fb_cursor_fetch_binary`).**
  Added the `"FBR\x01"` binary result wire format (`encodeBinaryResultSet()` and
  `decodeBinaryResultSet()` in `firebird-wasm/browser`, plus `_fb_query_binary`
  and `_fb_cursor_fetch_binary` in `fb_wasm_api.cpp`), packing inline column
  descriptors or compact cached `shapeId` headers, per-row null bitmasks, and
  tagged `BOOL`, `INT32`, `FLOAT64`, `UTF8`, and `BYTES` cells in WASM linear
  memory to eliminate `JSON.stringify` / `JSON.parse` and base64 BLOB overhead.

## 0.12.0 — 2026-10-26

### Added

- **Zero-config reactive queries (`db.live(sql, onChange)` and `useLiveQuery(sql)` without manual `events`).**
  `db.live()` and `useLiveQuery()` (in `firebird-wasm/react` and
  `firebird-wasm/vue`) now make `events` optional. When omitted,
  `extractReferencedTables()` extracts the user tables referenced by the query
  (skipping CTEs, selectable procedures, and system tables) and auto-installs an
  idempotent `AFTER INSERT OR UPDATE OR DELETE POSITION 32767` trigger
  (`FB_LIVE$<hash>`) once per table per session.
- **Query execution plans (`db.explain(sql, options?)` and `<firebird-repl>` `Explain` button).**
  Exposes `IStatement::getPlan(status, detailed)` through `_fb_explain` in the
  WASM C bridge and `db.explain(sql, { detailed?: boolean })` (plus `tx.explain`
  and `sql` tagged-template overloads) on both `FirebirdBrowser` and
  `FirebirdLite`, returning either the compact `PLAN (...)` string or Firebird's
  structured explained plan tree without executing the statement. Added an
  `Explain` button to `<firebird-repl>`.
- **Node `describeQuery()` input parameter metadata (`params`) parity.**
  `FirebirdLite.describeQuery(sql)` and `FirebirdTransaction.describeQuery(sql)`
  now read `statementHandle.getInputMetadataAsync` and populate full `FieldInfo[]`
  metadata on `params`, matching `FirebirdBrowser.describeQuery(sql)`.
- **Database diagnostics & OIT/OAT transaction health (`db.databaseInfo()` and `<firebird-repl>` `Info` button).**
  Exposes `IAttachment::getInfo` via `_fb_database_info` in the WASM C bridge and
  `db.databaseInfo()` on both `FirebirdBrowser` and `FirebirdLite` (plus an
  `Info` button in `<firebird-repl>`), reporting `pageSize`, `allocatedPages`,
  `databaseSizeBytes`, `odsVersion`, `odsMinorVersion`, `oldestTransaction`
  (OIT), `oldestActive` (OAT), `oldestSnapshot` (OST), `nextTransaction`,
  `transactionGap`, `currentMemory`, `maxMemory`, `pageBuffers`, `reads`,
  `writes`, `fetches`, and `marks`.
- **Explicit prepared statement handles (`db.prepare(sql)` and `tx.prepare(sql)`).**
  Complements the internal 64-entry SQL statement cache with an explicit
  `PreparedStatement` handle (`stmt.sql`, `stmt.fields`, `stmt.params`,
  `stmt.statementType`, `stmt.hasResultSet`, `stmt.closed`, `stmt.query(params?, options?)`,
  `stmt.exec(params?)`, `stmt.execBatch(rows)`, `stmt.close()`) on
  `FirebirdBrowser`, `FirebirdBrowserTransaction`, `FirebirdLite`, and
  `FirebirdTransaction`, backed by `_fb_prepare` / `_fb_stmt_close` in the WASM
  C bridge and native `Statement` handles on Node.
- **Streaming & gzip-compressed database dump and restore (`dumpDataStream()` and `loadDataStream()`).**
  `db.dumpDataStream({ chunkSize?, compression?: 'none' | 'gzip' })`,
  `db.loadDataStream(source, options?)`, and `options.loadDataStream` on both
  `FirebirdBrowser` and `FirebirdLite` export and import database images in
  64 KiB page-aligned chunks (with automatic `DecompressionStream('gzip')`
  detection on `0x1f 0x8b` headers) without allocating a single contiguous
  `Uint8Array` of the entire database file in memory.
- **Optional lazy-loaded ICU locale tailoring packs (`db.loadIcuLocaleData()` and `buildIcuLocalePack()`).**
  Added `wasm/tools/build-icu-data.sh --locales`, `_fb_load_icu_data`
  (`fb_wasm_register_icu_data` registering a second `udata_setCommonData()` slot
  in `fb_wasm_icu_data.cpp`), `db.loadIcuLocaleData(data)`,
  `FirebirdBrowserOptions.icuLocaleData`, and `buildIcuLocalePack(locales?)` so
  locale-specific collations (`CREATE COLLATION ... FOR UTF8 FROM UNICODE
  'LOCALE=de_DE'`, `es_ES`, `fr_FR`, `ja_JP`) can be lazy-loaded on demand
  (raw `.dat` or gzipped `.dat.gz`) without increasing the default WASM binary
  size.

## 0.11.0 — 2026-10-25

### Added

- **Embedded ICU 68 collation data (`UNICODE`, `UNICODE_CI`, `UNICODE_CI_AI`).**
  The WASM engine now ships a stripped ICU 68 common data package
  (`icudt68l.dat`, ~343 KB uncompressed / ~130 KB gzipped) containing the DUCET
  root collation table (`coll/ucadata.icu`, `coll/root.res`), Unicode
  normalization tables (`nfc.nrm`, `nfkc.nrm`), and character property resources,
  embedded at `/icu/icudt68l.dat` via `--embed-file` and registered with
  `udata_setCommonData()` inside `fb_init()`:
  - `COLLATE UNICODE`, `COLLATE UNICODE_CI` (case-insensitive), and
    `COLLATE UNICODE_CI_AI` (case- and accent-insensitive) now work out of the
    box in `CREATE TABLE`, `ORDER BY`, `WHERE` (`=`, `LIKE`, `CONTAINING`,
    `STARTING WITH`), `GROUP BY`, `DISTINCT`, and expression indexes (`CREATE
    INDEX`) on both `firebird-embedded-st` and `firebird-embedded`.
  - Fixed the static-ICU function pointer signature mismatch on
    `ucol_getContractionsAndExpansions` (`void` in ICU 68 vs `int32_t` expected
    by Firebird's `UnicodeUtil::ICU::ucolGetContractionsAndExpansions` under
    WASM's strict indirect-call type checking) via the
    `wasmUcolGetContractionsAndExpansions` wrapper in patch `0002`.

## 0.10.1 — 2026-10-25

### Fixed

- **Rebuilt WASM binaries in the published npm tarball.** The `0.10.0` npm
  package was packed before the local WASM rebuild ran and shipped the `0.9.0`
  `dist/wasm/firebird-embedded.{js,wasm}` and
  `dist/wasm/firebird-embedded-st.{js,wasm}` binaries (missing
  `_fb_cursor_open` / `_fb_cursor_fetch` / `_fb_cursor_close` for
  `queryStream()`, `DECFLOAT` decoding, and C bridge formatting fast paths).
  `0.10.1` ships the rebuilt `0.10.x` WASM artifacts in both the npm package
  and the GitHub release.
- **Multi-row `INSERT`s in Kysely and Drizzle now execute via `execBatch`.**
  Multi-row `INSERT` statements without `RETURNING` in `firebird-wasm/kysely`
  and `firebird-wasm/drizzle` now route through `db.execBatch('INSERT INTO …
  VALUES (?, …)', rows)` instead of `INSERT INTO … SELECT ? FROM RDB$DATABASE
  UNION ALL …`, avoiding Firebird SQL error `-804` (`Data type unknown`) on
  untyped `?` parameter markers in `SELECT` projection lists.
- **WASM build script (`wasm/build.sh`) and CI fixes.** Passes `-C1` to
  `git apply --reverse --check` when verifying already-applied patches, passes
  `-DCMAKE_C_FLAGS="-std=gnu11 -Wno-implicit-int"` during the native host
  bootstrap configure for GCC 15 compatibility, and pins Playwright CI jobs to
  `ubuntu-24.04`.

## 0.10.0 — 2026-10-24

### Added

- **Kysely and Drizzle ORM dialects (`firebird-wasm/kysely` and
  `firebird-wasm/drizzle`).** Both run against `FirebirdBrowser` and
  `FirebirdLite`:
  - `firebird-wasm/kysely` exports `FirebirdDialect`, `FirebirdDriver`,
    `FirebirdQueryCompiler`, `FirebirdAdapter`, `FirebirdIntrospector`, and
    `createKysely(db, config?)`. Compiles `?` positional parameters, Firebird
    `OFFSET ? ROWS FETCH NEXT ? ROWS ONLY` pagination (and `ROWS ?` on
    `UPDATE` / `DELETE`), multi-row `INSERT INTO … SELECT … FROM RDB$DATABASE
    UNION ALL …`, `UPDATE OR INSERT INTO … MATCHING (…)` upserts on
    `onConflict`, `INSERT` / `UPDATE` / `DELETE … RETURNING`, Firebird DDL
    (`GENERATED BY DEFAULT AS IDENTITY` before `PRIMARY KEY`, `CREATE GLOBAL
    TEMPORARY TABLE`, `ALTER TABLE … ADD / DROP / ALTER COLUMN … TO …`),
    transactions with Firebird isolation levels and savepoints, cursor
    streaming over `queryStream()`, system-table introspection
    (`RDB$RELATIONS` / `RDB$RELATION_FIELDS`), and bijective lowercase/uppercase
    identifier folding (`identifierCase: 'lower' | 'preserve'`).
  - `firebird-wasm/drizzle` exports `drizzle(db, config?)`,
    `FirebirdDrizzleDialect`, `FirebirdDrizzleSession`,
    `FirebirdDrizzlePreparedQuery`, `FirebirdDrizzleTransaction`,
    `FirebirdDrizzleDatabase`, `firebirdTable`, column builders, and query
    operators. Supports relational queries (`db.query.*.findMany()`),
    multi-row inserts, omitted identity/default columns, `onConflictDoUpdate`
    via `UPDATE OR INSERT … MATCHING`, `RETURNING`, `db.$count()`,
    transactions, and nested savepoints.
- **Cursor / streaming query API (`queryStream()`).** `queryStream(sql,
  params?, options?)` on `FirebirdBrowser`, `FirebirdBrowserTransaction`,
  `FirebirdLite`, and `FirebirdTransaction` (including `sql` tagged-template
  overloads) returns an `AsyncIterable<QueryResult<T>>` yielding batches of
  `batchSize` rows (default `500`) over an open cursor (`_fb_cursor_open`,
  `_fb_cursor_fetch`, `_fb_cursor_close` in the WASM C bridge;
  `ResultSet.fetch({ fetchSize })` on Node). Breaking out of `for await` early
  closes the cursor and finishes its autocommit transaction immediately without
  fetching the rest of the table.
- **Node backend `types` and `FieldInfo` parity.** `FirebirdLite` and
  `FirebirdTransaction` now accept `types: { bigint, dates, binary, parsers,
  serializers }` at database construction and per-query (`QueryOptions.types`),
  populate full `FieldInfo` metadata (`type`, `typeName`, `subType`, `scale`,
  `length`, `nullable`) from the native statement metadata, and normalize wire
  values (`BIGINT`, `INT128`, scaled `NUMERIC` / `DECIMAL`, `DATE`, `TIME`,
  `TIMESTAMP`, `TIME WITH TIME ZONE`, `TIMESTAMP WITH TIME ZONE`, `DECFLOAT`,
  text/binary `BLOB`s, and `OCTETS`) to match `FirebirdBrowser`.
- **Shape server `replica=full`, `applyWrite`, `DECFLOAT`, and batched change
  fetches.**
  - `firebird-wasm/electric-server` now supports `?replica=full`: the update
    and delete triggers record prior column values in `OLD_VALUES` on
    `ELECTRIC_CHANGES`, and `replica=full` responses include `old_value` on
    updates (changed columns) and deletes (all non-key columns).
  - `server.applyWrite(write)` executes a `PendingWrite` from
    `createWriteQueue` directly against the Firebird source table in one
    transaction and returns `{ txid }` for immediate write-queue confirmation.
  - `changesAfter` batches row fetches for changed keys with `IN (?, …)` in
    chunks of 200 instead of issuing one `SELECT` per changed key.
  - `DECFLOAT(16)` and `DECFLOAT(34)` (`SQL_DEC16 = 260`, `SQL_DEC34 = 262`)
    are decoded in the C bridge, mapped in `firebird-wasm/electric-server`, and
    accepted by `firebird-wasm/electric`.
- **Native `IBatch` in `FirebirdLite.execBatch` (`node-firebird-drivers#178`).**
  When `statementHandle.createBatchAsync` is available on the native client
  (merged upstream in [`asfernandes/node-firebird-drivers#178`](https://github.com/asfernandes/node-firebird-drivers/pull/178)),
  `FirebirdLite.execBatch` and `FirebirdTransaction.execBatch` execute batches
  through Firebird 4.0+'s `IBatch` API (including `addBlobAsync` with
  `TAG_BLOB_POLICY = BLOB_ID_ENGINE` so `BLOB` parameters take no per-row round
  trips), falling back automatically to `EXECUTE BLOCK` on older drivers or
  Firebird 3.0 servers.

### Changed

- **Zero-copy OPFS reads and writes on the default single-threaded build.**
  When `HEAPU8.buffer` is a plain `ArrayBuffer` (`firebird-embedded-st`),
  `mountOpfs` passes the WASM heap subarray directly to
  `FileSystemSyncAccessHandle.read` and `.write` without allocating or copying
  through an intermediate scratch buffer.
- **Faster C bridge value formatting.** `SQL_FLOAT` uses `std::to_chars`,
  offset-based `SQL_TIME_TZ` and `SQL_TIMESTAMP_TZ` (`0..2878`) are decoded in
  C without `IUtil`, and `appendScaledDecimal` writes directly into the JSON
  buffer without temporary string shifts.
- **Incremental WASM rebuilds, GCC 15 host bootstrap, and CI verification.**
  `wasm/build.sh` preserves the timestamps of unchanged `autoconfig.h`,
  `parse.h` / `parse.cpp`, and `epp-generated` outputs across native bootstrap
  rebuilds, passes `-DCMAKE_C_FLAGS="-std=gnu11 -Wno-implicit-int"` so
  Firebird's `Configure.cmake` checks succeed under GCC 15 (`-std=gnu23`),
  checks already-applied patches with `-C1`, and `build-wasm.yml` runs an
  incremental rebuild check after wiping `build-native-config` and
  `.wasm-patches-applied` and touching `fb_wasm_api.cpp`.

## 0.9.0 — 2026-10-19

### Changed

- **Closing the last database frees the engine.** A module used to stay for
  the life of the page or process; now the transports count the databases
  that use one, and the last `close()` disposes it, unless whoever called
  `loadFirebirdWasm()` still owns it. The next database loads a new module
  (0.33–0.43 s without threads, about 1 s threaded); to keep one loaded
  across closes, call `loadFirebirdWasm()` once, which owns it. A `memory://` database
  went with its `close()` already; nothing else kept state in the module. An
  `opfs://` database's access handle is now closed on `close()` too, so the
  same Worker can open it again.
- **The build without threads is the default.** `wasmGlueFile()`,
  `loadFirebirdWasm()`, `DirectTransport` and `cdnArtifacts()` now pick
  `firebird-embedded-st` unless asked for threads, in Node and in a cross-origin
  isolated page too; until now `'auto'` picked the threaded build wherever it
  could run. The build without threads needs no `SharedArrayBuffer` and no
  Worker, starts in about a third of the time (0.33–0.43 s against
  0.87–1.06 s), and was not slower in anything measured; `firebird-quake2`
  plays the same on it (a 5 ms tic on demo1 either way). What it gives up is
  statement and idle timeouts. To keep the threaded build, ask for it:
  `wasmGlueFile(true)` (or `wasmGlueFile(self.crossOriginIsolated)` for
  threads where the page allows them), `loadFirebirdWasm({ threads: true })`,
  `new DirectTransport({ threads: true })`, `cdnArtifacts({ threads: true })`.

### Added

- **`disposeFirebirdWasm(mod)`** ends a module and lets it go: every database
  detached, the engine shut down (`_fb_dispose`, which calls `fb_shutdown`),
  the threaded build's workers terminated, and the module out of the cache.
  Two things held a dropped threaded module: its 32 workers (about 400 MB in
  Node) and the main thread's `Atomics.waitAsync` on its mailbox. Over ten
  load/dispose cycles in Node, RSS levels off at about 200 MB without threads
  and 300 MB threaded. Needs a rebuilt artifact.
- **Bytes as parameters.** A `Uint8Array` or `ArrayBuffer` binds as its own
  bytes into a `BLOB` or a `BINARY` / `VARBINARY` (`OCTETS`) column, on both
  backends and by every route (`exec`, `query`, transactions, `execBatch`).
  The browser engine marks the bytes as bytes, so any other column refuses
  them instead of reading them as text; `FirebirdLite` hands them to the
  driver as a `Buffer`. They used to throw.
- **`bytea` syncs.** `firebird-wasm/electric` decodes Electric's `\x…` hex
  into bytes, and `tableFromSchema` maps `bytea` to `BLOB SUB_TYPE BINARY`
  (`VARCHAR(255) CHARACTER SET OCTETS` in a key). The shape server serves a
  binary `BLOB`, `BINARY` and `VARBINARY` as `bytea`, byte for byte.
- **`syncShapesToTables`: several tables, one transaction per batch.** The
  shapes are followed together and each batch is applied to every table in
  one Firebird transaction with every shape's position, so a Postgres
  transaction that wrote to two tables never shows in one of them alone. A
  batch waits until every shape has reached up-to-date after its last change,
  and until all are at the same `global_last_seen_lsn` where the server sends
  it; a shape behind is refreshed. The shape server now sends
  `global_last_seen_lsn` (its log position) as Electric does.
  `syncShapeToTable` is the one-shape case of the same code.
- **A write path: `createWriteQueue`.** `insert`, `update` and `delete`
  apply to the synced table at once and are recorded in `ELECTRIC_WRITES`
  in the same transaction (so they survive a reload and an offline spell),
  then go to the app's API through `send`, in order, retried on failure. A
  sync given `writes` applies the pending writes again after every batch, so
  the source's older state never shows over them, and drops each write once
  its change comes back: by the transaction id `send` returned (Electric's
  `txids`, which the shape server now sends too), by the row changing, or
  after `confirmTimeoutMs`. A `WriteRejected` rolls the write back by
  fetching the table's shape again. Syncs and the queue now run their
  transactions on a database one at a time.
- **The shape server takes `where`, pages its snapshots, prunes its log,
  wakes on events, and runs beside others.**
  - `where` (and Electric's `params[n]`) is parsed and written as Firebird
    SQL with every value bound; functions, casts and subqueries are refused
    with a 400. Each `where` and `columns` is a shape with its own handle,
    and a row that stops matching leaves as a delete.
  - Snapshots are served `snapshotPageRows` (10 000) rows a response, by
    key.
  - The log is pruned of changes older than `retainLogMs` (7 days), or by
    `prune(before)`; a client further behind is sent back to a snapshot.
  - Commits wake live requests through the `ELECTRIC_CHANGES` event, with
    polling (now every 1 s) as the fallback.
  - Numbering takes a lock, so several servers can serve one database.
- **An example app that syncs from two servers:
  [`examples/electric`](./examples/electric).** Two lists of notes, each a
  table in the page's Firebird: one follows Postgres through Electric, the
  other a Firebird server through `firebird-wasm/electric-server`. Writes go
  to the source and come back down the shape; `db.live()` draws the lists;
  `<firebird-repl>` queries the local copy. A Node server and a
  `docker-compose.yml` run the sources. CI runs it in Chromium against real
  containers, with both engine builds.

### Fixed

- **The statement cache sees DDL it did not run.** It emptied itself before
  DDL the bridge ran, but not for DDL inside `EXECUTE STATEMENT`, a
  procedure, or another attachment: a kept `SELECT` of a table dropped that
  way went on returning the dropped table's rows, and a kept call of a
  procedure altered that way ran its old body. The engine now counts each
  committed metadata change (patch 0007), and a database's kept statements go
  when the count has moved. Reads and writes never move it, so the cache
  works as before for them; `_fb_metadata_commits()` reads the count.
  Calling `_fb_statement_cache()` after such DDL is no longer needed. Needs a
  rebuilt artifact.
- **`EXECUTE STATEMENT` runs in the browser engine.** It did nothing, without
  an error: an `INSERT` through it inserted no row, `INTO` gave `NULL`, and
  `FOR EXECUTE STATEMENT … DO` gave no rows. It runs through Firebird's
  External Data Sources (`jrd/extds`) even without `ON EXTERNAL`, and the
  build replaced that directory with no-op stubs. It is compiled now, so
  parameters, `WITH AUTONOMOUS TRANSACTION` and the caller's transaction work
  as in Firebird, and its errors are reported.
  Needs a rebuilt artifact: 170–200 KB larger, 54–55 KB gzipped (+2 %).
- **The browser engine reads `BINARY` and `VARBINARY` (`OCTETS`) values as
  bytes**, as it reads a binary `BLOB`: base64 by default, a `Uint8Array`
  with `types: { binary: true }`. They were read as text, which turned bytes
  that are not UTF-8 into replacement characters (`GEN_UUID()` among them).
- **Two `syncShapeToTable` calls started together on a new database no
  longer stop one of them.** Both found no `ELECTRIC_SHAPES` table and both
  created it; the second creation failed ("unsuccessful metadata update")
  and that sync stopped before it began. The loser now looks again and goes
  on with the table the other made. Found by the example, which starts its
  two syncs at once.
- **Closing a shape server while a live request waits no longer crashes the
  process.** `close()` disconnected at once, and a waiting live request's next
  poll started a transaction on the closed connection, where the native
  client segfaults rather than throwing. `close()` now waits for whatever is
  running on the connection, and the requests still waiting end with a 503.
  Found as an intermittent crash of `browser-firebird-shapes.spec.ts`, which
  closes its server while the browser is still following it.

## 0.8.0 — 2026-10-18

### Security

- **Importing the library no longer starts an engine server, and a page's
  window is never served.** `firebird-wasm/browser` re-exported
  `serveEngine` from the Worker entry, which started serving as soon as it
  was loaded wherever `self.postMessage` existed, and a page's `window` has
  one. So every page that imported the library listened for engine requests
  on its window. With the engine on the page thread (the build without
  threads, new in 0.7.0) that listener shared the page's engine, and any
  window able to `postMessage` to the page, a frame or an opener of another
  origin, could run SQL against its databases. With the engine in a Worker it
  had no engine to reach. Now `serveEngine` lives in a module without side
  effects, the Worker entry starts only in a dedicated Worker, and
  `serveEngine` refuses a scope that has a `document`. Upgrade from 0.7.0 if
  you run the engine on the page thread.

### Added

- **`firebird-wasm/electric-server`: a Firebird server's tables over
  Electric's protocol.** `createShapeServer({ database, tables })` returns a
  Node HTTP handler that `syncShapeToTable` syncs from as it would from
  Electric, so a table on a Firebird server reaches Firebird in the browser
  with no Postgres. Triggers log each changed row's key; the server numbers
  the log in commit order before every read, so a transaction that wrote
  first and committed last is never skipped, and a connection opened before
  the capture was installed is captured too. Tested on Firebird 3, 4 and 5,
  and end to end into the engine in Chromium.
- **`firebird-wasm/electric`: sync a Postgres table through Electric.**
  `syncShapeToTable(db, { shape, table, shapeKey })` keeps a Firebird table in
  step with an Electric shape: each batch Electric marks up-to-date applied in
  one transaction with the sync position, a resume from that position after a
  reload, a full reload in one transaction on must-refetch, Postgres text
  converted exactly per column type (and unmapped types refused by name), and
  an event per batch for `live()` and the hooks. `tableFromSchema()` writes a
  `CREATE TABLE` from a shape's schema to review. Read-only, as Electric is.
  `@electric-sql/client` is an optional peer dependency. Tested against a real
  Postgres and Electric in CI. A Postgres `int8` is bound as its text, which
  converts into `BIGINT` exactly and which the Node driver can bind.
- **`firebird-wasm/repl`: a SQL console as a custom element.**
  `defineFirebirdRepl()` registers `<firebird-repl>`; give it a database
  through its `db` property. Ctrl+Enter runs a script statement by statement
  (`SET TERM` included) and stops at the first error; rows show as a table,
  other statements with the rows they changed; ArrowUp and ArrowDown walk the
  history. Values are drawn as text, never as HTML. A `db` set before the
  element was defined, as frameworks do, is kept.
- **`firebird-wasm/react` and `firebird-wasm/vue`.** `useQuery` runs a
  statement and re-runs it when its SQL or parameters change by value;
  `useLiveQuery` re-runs it each time one of its events fires (`live()`
  under a hook). Both give `rows`, `error`, `loading` and `refresh()`, keep
  the previous rows while the next ones load, drop results that arrive after
  the component moved on, and unsubscribe on unmount, StrictMode's double
  mount included. React through `FirebirdProvider`, Vue through
  `provideFirebird(db)` or `app.provide(FIREBIRD, db)`; the statement and
  parameters may be refs or getters in Vue. React 18+ and Vue 3.3+ are
  optional peer dependencies.
- **`examples/vite` and `examples/webpack`.** Minimal apps built by their own
  bundlers from the package, run by CI in Chromium with and without
  cross-origin isolation.

### Fixed

- **`FirebirdLite` binds a string into a DATE, TIME or TIMESTAMP parameter,
  exactly.** The native driver takes a JS `Date` there and failed on a string
  (`date.getFullYear is not a function`), so `firebird-wasm/electric`'s
  `syncShapeToTable`, which sends dates and times as text, could not write to
  a `FirebirdLite` database. Such a string is now sent as text and Firebird
  converts it, as the browser engine does: to 1/10000 s, with no detour
  through milliseconds or the process's time zone, and `WITH TIME ZONE` too
  (with a Firebird 4 or later client library). A `Date` binds as before.
- **`FirebirdLite` binds a string into an integer or NUMERIC parameter digit
  for digit.** The driver binds those as doubles: `'9007199254740993'` into
  a BIGINT arrived as 9007199254740992, and `syncShapeToTable` sends `int8`
  and `numeric` as text. Such a string is now sent as text too; a JS number
  is unchanged, and `execBatch` declares a block's parameter as the column's
  own type rather than DOUBLE PRECISION.
- **A bad parameter beside a BLOB no longer kills the process.** The driver
  wrote a BLOB parameter while encoding the others, under a `Promise.all`
  that rejected as soon as one failed, and the transaction was rolled back
  under the blob's native calls: a date as a string, or a string too long for
  its VARCHAR, beside a BLOB ended Node with a segmentation fault (seen in
  Jest syncing a shape into a `FirebirdLite` database). `FirebirdLite` now
  writes the blob before the driver encodes anything, so the failure is the
  error it should be.
- **An event posted right after subscribing is no longer lost.** A
  subscription's first delivery from the engine is a baseline, not news, and
  the bridge absorbed whatever it said. With threads that delivery comes from
  the engine's watcher thread some time after the subscription returns, so a
  `POST_EVENT` that committed first was folded into it and never reported: a
  `live()` query missed its first change in about one browser run in three.
  Subscribing now waits for the baseline before returning (the build without
  threads delivered it in time already).
- **`live()` no longer drops an event heard during a refresh.** It ran one
  refresh at a time by ignoring events while one ran, but that refresh may
  have read before the change committed, so the rows stayed stale until some
  later event. An event during a refresh now earns exactly one more. `live()`
  also subscribes before its first query rather than after, so a change
  committed between the two is no longer in neither, and releases the
  subscription if that query fails.
- **`FirebirdLite` binds a string into a BLOB parameter.** The native driver
  takes a `Buffer` there and refused a string ("Unrecognized type used as
  BLOB"); a string bound to a BLOB parameter is now passed as its UTF-8
  bytes, in `exec`, `query`, transactions and `execBatch`. The browser engine
  had the same gap, fixed above.
- **A string binds into a BLOB parameter.** `INSERT INTO notes (body) VALUES
  (?)` with a `BLOB SUB_TYPE TEXT` column failed in the browser engine ("BLOB
  and array data types are not supported for move operation"): a BLOB
  parameter takes a blob's id, and the bridge only converted values. It now
  writes the text as a blob in the statement's transaction and binds its id,
  through `exec`, `query`, transactions and `execBatch` alike, with no size
  limit of its own (text parameters were capped at 64 KB). A batch with a
  BLOB parameter runs as one execute per row, since Firebird's batch takes no
  blob written outside it.
- **`firebird-wasm/browser/worker-entry` can be imported.** The package's
  `exports` did not list it, so the import the integration guide showed failed
  in any bundler that honours `exports` (Vite and webpack both). It is now
  exported, and so is `./package.json`.
- **`firebird-wasm/browser/worker-entry` imported with a bundler.** In a
  Worker that imported the library before setting
  `FIREBIRD_WORKER_OPTIONS`, the side effect above started the engine without
  them, so its `.wasm` was looked for next to the Worker script.
- **A `CHAR(n)` in UTF-8 reads back as n characters.** Firebird pads a
  `CHAR` to its length in bytes, four a character in UTF-8, and the browser
  engine returned all of them: a `CHAR(36)` holding a uuid came back as the
  uuid and 108 spaces. It is now cut to n characters, its own padding kept
  (`'ab'` in a `CHAR(5)` is `'ab   '`, `'žš'` is `'žš   '`), as other
  Firebird drivers return it. `OCTETS` and `NONE` columns, one byte a
  character, are unchanged.

### Changed

- **A quoted column name keeps its case in results.** `query` upper-cased
  every column name, so `SELECT title AS "title"` gave `TITLE`, unlike what
  the integration guide said, and `SELECT "camelCase" FROM t` gave
  `CAMELCASE`. Names are now as Firebird reports them, in the browser engine
  and in `FirebirdLite` alike: unquoted names are still upper case (Firebird
  folds them), so only quoted names change. Code that read a quoted name by
  its upper-cased key (`row.CAMELCASE`) must use the name as written
  (`row.camelCase`), or drop the quotes from the alias.

## 0.7.0 — 2026-10-18

### Fixed

- **A second open of the same database in one page is refused at once.** It
  used to wait out `lockTimeoutMs` (5 s by default) for a tab that did not
  exist and then report the database "already open in another tab"; in Node,
  which has no Web Locks, it was not refused at all, and two instances shared
  one file. The page now records the names it holds:
  `DatabaseLockedError.heldBy` is `'this-page'` and the message says so. An
  instance that fails to open now releases its name, so a new one can try
  again without closing the broken one first.

### Added

- **`cdnArtifacts()` and `VERSION`.** The engine's URLs on jsDelivr (or
  unpkg, or any mirror) at this package's exact version: the glue to
  `importScripts()` and the `locateFile` that sends its `.wasm` to the same
  place, which a Worker needs because imported glue looks for the binary next
  to the Worker. Both builds load this way; jsDelivr and unpkg send the
  `Cross-Origin-Resource-Policy` an isolated page needs for the threaded one.
- **A size budget.** `npm run size` prints each artifact raw, gzipped and
  brotli-compressed (each `.wasm` is 8.7–8.8 MB, 2.9 MB and 2.05 MB) and fails
  past 9.5 MB raw or 3.2 MB gzipped; CI runs it after every WASM build.

- **A build without threads.** `dist/wasm/firebird-embedded-st.{js,wasm}`
  needs no `SharedArrayBuffer`, so no cross-origin isolation and no
  COOP/COEP service worker, and no Worker either: nothing in it blocks, so it
  can run on a page's own thread. It gives up statement and idle timeouts,
  which need the engine's timer thread. Pick it with
  `loadFirebirdWasm({ threads: false })` (also on `DirectTransport` and
  `FirebirdBrowser`) in Node, and in a browser by loading its glue:
  `wasmGlueFile()` names the build a page can run. `hasSharedHeap(mod)` tells
  them apart. The threaded build stays the default, and loading it in a page
  that is not isolated now fails with a message instead of hanging. Against
  the threaded build, alternating: start 0.33–0.43 s against 0.87–1.06 s,
  one row of ten columns 34–49 µs against 54–76, a one-row update 28–41 µs
  against 45–66.

### Changed

- **A kept statement's columns are described once.** Every query wrote every
  column's description again (name, type, scale, length, nullable) and
  decoded it again in JS, which was most of what a small query cost. A kept
  statement's columns cannot change, so the C bridge now works out their
  layout and their JSON once and keeps them with the statement, and the JS
  keeps the decoded field list by that JSON; each call still gets field
  objects of its own. `bench:calls`, alternating with 0.6.1, two rounds:
  one row of ten columns 48–59 µs a call before, 34–40 now; ten columns and
  no row 35–40 before, 22–24 now; one value 24–34 before, 19–26 now. Needs a
  rebuilt artifact.
- **…and then named by an id.** With the new `fb_query` flag
  `FB_QUERY_SHAPE_IDS` (2), which `DirectTransport` sets, a kept statement's
  result is `{"shape":N,"rows":[…]}`, the columns being sent no more; the
  transport keeps what each id means and asks the new `_fb_shape_columns(N)`
  once for an id it has not seen. Ids are never reused, so a remembered one is
  never wrong. Without the flag, or for a statement that is not kept, results
  describe their columns as before. Same machine, the flag off and on
  alternating: the decode of ten columns and no row 5.7–7.0 µs before,
  1.1–1.4 now (779 bytes of JSON to 21); the whole query 22–28 µs before,
  16–21 now. Needs a rebuilt artifact.
- **Values are written without `snprintf`.** The C bridge decodes DATE, TIME
  and TIMESTAMP with the engine's own calendar arithmetic and writes them,
  integers, NUMERICs and doubles straight into the result with
  `std::to_chars`, instead of `IUtil` calls, `snprintf`, a temporary string
  and an escaping pass. Per value written, alternating with the previous
  artifact: TIMESTAMP 1.9 µs to 0.7, DATE 1.1 to 0.55, DOUBLE PRECISION 0.95
  to 0.65, INTEGER, BIGINT and NUMERIC 0.75–0.85 to 0.55. A double is now
  its shortest round-trip text (`0.1`, not `0.10000000000000001`), the same
  number when parsed; 3000 doubles and 98 708 rows of dates, times and
  numbers across years 1 to 9999 parse identically before and after. Needs a
  rebuilt artifact.
- **Garbage is collected by the statements, not by a thread.** Every database
  is opened with `GCPolicy = cooperative` (in the DPB). Under the engine's
  default, `combined`, a statement and the garbage collector thread fought
  over the same pages, and every handoff between them was a futex wait and
  wake between Web Workers: updating and reading back 300 rows took
  16.0–16.3 ms a round, and now takes 2.1–2.3. Smaller updates, bulk
  inserts, deletes and updates, and scans over a deleted table's garbage cost
  the same as before, and each database starts one thread fewer.
  `RDB$CONFIG` reports the setting with the source `<DPB>`. Needs a rebuilt
  artifact.

## 0.6.1 — 2026-10-10

### Changed

- **`execBatch` on Node sends up to 200 rows per round trip.** The Node
  driver binds no `IBatch` (nor does upstream `master`), so `FirebirdLite`
  packed nothing: one execute and one round trip per row. It now runs the rows
  as `EXECUTE BLOCK`s of up to 200, each repeating the statement with its
  parameters declared as the types the driver binds, so the values and their
  conversions are the ones a row-by-row execute makes. Against a local
  Firebird 3 server, alternating with the old loop, three rounds: three
  columns 152–174 µs a row before, 18–35 µs now; ten columns with a text
  `BLOB` 504–585 before, 245–319 now (each `BLOB` value still costs a round
  trip of its own). `INSERT`, `UPDATE`, `DELETE` and `EXECUTE PROCEDURE`
  without `RETURNING`; anything else runs row by row as before. A block that
  will not prepare is halved until it does, and a failing block's rows run one
  by one, so the error is the failing row's own and the batch stays all or
  nothing. The parameter types are read from the driver's statement
  internals; if those ever change shape, `execBatch` falls back to the loop.

## 0.6.0 — 2026-10-10

### Added

- **`statementCache` on `FirebirdLite`: prepared statements kept on Node.**
  `new FirebirdLite(path, { statementCache: 64 })` keeps the connection's
  last 64 prepared statements by SQL text, as the browser engine has since
  0.5.0, so a repeated statement skips the prepare, a round trip to the
  server. Measured against a local Firebird 3 server, off and with the cache
  alternating, three rounds each: a primary-key `SELECT` 1.3–2.1 ms off,
  1.0–1.1 ms with it (0.25–0.43 ms with `sharedReads` as well); an `UPDATE`
  through `exec()` 2.2–2.3 ms off, 1.6–1.9 ms with it. DDL run through the
  connection empties the cache first, a failed statement is dropped, and
  concurrent calls with the same text each get their own statement. Off by
  default: on a server, another connection's `DROP TABLE` waits while a
  kept statement reads the table, and a kept statement keeps running a
  procedure's old body after another connection alters it.

- **`sharedReads`: autocommit reads in a shared read-only transaction.** An
  option on `new FirebirdBrowser(name, { sharedReads: true })` and
  `new FirebirdLite(path, { sharedReads: true })`, off by default; on the
  module it is `_fb_read_transaction(dbHandle, on)`, per database (an
  `EngineTransport` supports it through the optional `setSharedReads`). On
  Node against a local Firebird 3 server a primary-key `SELECT` went from
  1.4–1.8 to 0.9–1.0 ms; there the shared transaction lives across
  consecutive reads only, because an open transaction that has read a table
  makes a server refuse `DROP TABLE` and `exec()` does not know it is running
  DDL. In the browser engine, when on, an autocommit `SELECT` runs in a
  READ COMMITTED READ CONSISTENCY read-only transaction each database keeps
  open, instead of starting and committing one around the call; each
  statement still reads everything committed before it starts. Measured from
  Node on the `firebird-quake2` demo1 database, off and on alternating, three
  rounds each: a primary-key `SELECT` 44–45 µs a call off, 20–22 µs on; a
  trivial `SELECT` 37–41 µs off, 15–16 µs on. A `SELECT` that writes is run
  again in its own transaction and remembered (its non-transactional effects,
  such as `RDB$SET_CONTEXT`, happen twice on that first call), and rows left
  in an `ON COMMIT DELETE ROWS` table outlive the call: see `docs/api.md`.
  Needs a rebuilt artifact.

### Fixed

- **Closing one database no longer rolls back another's transactions.**
  `fb_detach_database` rolled back every open transaction in the engine,
  not only the closing database's: the transaction table did not record
  which database a transaction was started on. With two databases open in
  one engine (two `FirebirdBrowser`s sharing a worker or a transport, or two
  handles on the module), closing one lost the other's work still open in a
  `transaction()`, and its commit then failed with "unknown transaction
  handle". Needs a rebuilt artifact.
- **`query('EXECUTE PROCEDURE …')` returns the procedure's outputs.** A
  procedure with output parameters has columns but no cursor. The browser
  engine opened a cursor for any statement with columns, so the call failed
  with "Cannot open cursor for non-SELECT statement"; the Node backend ran it
  as a plain execute and returned no rows, and inside `transaction()` its
  `executeQuery` refused it. Both now run it once and return its outputs as
  one row, in autocommit and inside a transaction. The browser fix needs a
  rebuilt artifact.

## 0.5.0 — 2026-10-10

### Changed

- **Prepared statements are kept, per database, by their SQL text.** Each
  database keeps its last 64 prepared statements, most recently used first,
  and `query()`, `exec()` and their transaction forms take them from there
  instead of preparing on every call. Only `SELECT`, `INSERT`, `UPDATE`,
  `DELETE` and `EXECUTE PROCEDURE` / `EXECUTE BLOCK` are kept; DDL is never
  kept and empties the database's cache before it runs, a statement whose
  execution fails is dropped, and closing frees them all. Measured on a
  one-row primary-key `SELECT` from Node (two runs each, alternating with
  0.4.2): inside a transaction 45–47 µs a call before, 25–36 µs now; in
  autocommit, where starting and committing a transaction per call is now the
  larger cost, 60–63 µs before and 46–47 µs now. `_fb_statement_cache(size)`
  on the module sets the size (0 turns it off) and empties the caches, which
  is also how to drop statements made stale by DDL run inside an
  `EXECUTE STATEMENT`, which the cache cannot see. Needs a rebuilt artifact.

### Fixed

- **The root entry loads without the native driver.** `firebird-wasm` imported
  `node-firebird-driver-native` at the top of the module, so an install with
  `--omit=optional` (the one the README recommends for the browser engine)
  could not `require('firebird-wasm')` at all: `sql`, `statementKind` and
  `loadFirebirdWasm` failed with a bare `MODULE_NOT_FOUND` along with
  `FirebirdLite`. The driver is now loaded when a `FirebirdLite` first
  connects, and its absence there is an error that names the package and the
  `firebird-wasm/browser` alternative.

## 0.4.2 — 2026-10-10

A maintenance release: the published TypeScript and the engine artifact behave
exactly as in 0.4.1. What changed is building and checking the project.

### Fixed

- **`wasm/build.sh` survives a rebuild on a stock machine.** It checks for the
  host's ICU headers before the native bootstrap and names the package to
  install, where the build used to die minutes in with `unicode/ucnv.h: No such
  file`. An empty `dsql/parse.cpp` placeholder lets CMake 3.28's generate step
  pass (it stopped with no Makefile at all); the parse target overwrites it.
  And `autoconfig.h` is refreshed from the native build on every run, so a
  rebuild that has to make `gpre_boot` again no longer compiles that native
  tool against the 32-bit WASM edits (`conflicting declaration 'typedef int
  ISC_LONG'`).

### Internal

- **The linter runs.** `npm run lint` had a script and dependencies but no
  configuration; `.eslintrc.cjs` now applies `eslint:recommended` and
  `@typescript-eslint/recommended`, and CI runs it on every pull request. Its
  two findings are fixed: an unused type import, and a deliberate `require` in
  the Node test that now says why.
- **Roadmap** updated with what `firebird-quake2` measured, and live queries
  marked done.

## 0.4.1 — 2026-10-10

### Changed

- **`execBatch` runs on Firebird's `IBatch`.** The rows' messages are packed
  at the metadata's aligned stride into one buffer and handed to the engine as
  one batch request, where 0.4.0 executed the prepared statement once per row.
  Measured in Node on the same artifact build: 5,000 rows of five columns take
  41–55 ms (65–71 ms in 0.4.0; 127–136 ms as one `exec()` per row inside a
  transaction). In `firebird-quake2`'s map load, which 0.4.0's batch had left
  13 % slower than its PSQL chunk loaders (each row was still a statement
  execute inside the engine, while a procedure's `INSERT` is a node of one
  compiled request), the batch is now 5 % faster than those loaders, with
  the 37,000-row `face_verts` table a quarter faster. The row that fails is
  still named, the record count still covers the whole batch, and a statement
  without parameters still runs once per row. Needs a rebuilt artifact: the
  TypeScript is unchanged.

## 0.4.0 — 2026-10-10

### Added

- **Typed (binary) parameter binding in the browser.** A `number` or an
  in-range `bigint` now crosses to the engine with its binary form beside its
  text, and the engine binds the binary form where it is the exact one: a
  double for a `DOUBLE PRECISION`/`FLOAT` parameter, an `INT64` for a
  `SMALLINT`/`INTEGER`/`BIGINT` one. Everything else keeps the text, so a
  `NUMERIC`, `VARCHAR` or date destination is bound exactly as before. The
  reason: Firebird's text-to-double conversion is off by one ulp for about one
  value in six (490 of 3,000 measured), which a consumer had been working
  around by sending every double as mantissa and exponent. The packed
  buffer's per-parameter null byte became a flags byte: the new bridge still
  reads buffers from older TypeScript, but an older artifact cannot read the
  new buffer, so `dist/wasm` must be from this build or later.

- **`db.execBatch(sql, rows)` and `tx.execBatch(sql, rows)`.** One statement,
  prepared once, run for every row of parameters in one transaction, all or
  nothing, with a failing row named in the error. In the browser every row
  crosses to the engine in a single call (`fb_execute_batch`): 5,000 rows of
  five columns take 65 ms, against 130 ms as one `exec()` per row inside a
  transaction. On the Node backend it prepares once and loops.

### Documented

- [`docs/plans/sab-free-build.md`](docs/plans/sab-free-build.md): what a
  build without `SharedArrayBuffer` would take, why it is not a link flag, and
  the route to one. Such a build would free consumers from COOP/COEP headers
  and the service workers that exist only to supply them.

## 0.3.0 — 2026-08-12

### Added

- **`db.listen(names, cb)` and `db.notify(name)`.** The event pair on its own:
  `listen()` reports only the names that fired, each with a count — Firebird
  counts events rather than queueing them, so two posts in quick succession
  arrive as one call with a count of 2 — and `notify()` posts one without
  needing a trigger, binding the name rather than interpolating it. `live()` is
  now built on `listen()` rather than beside it, so the subscription, polling
  and teardown exist once.

- **Live queries — `db.live(sql, { events }, onChange)`.** Re-runs a statement
  when a named `POST_EVENT` fires, with `onChange` called once immediately so
  there is no separate initial-value path. Event names are the caller's to
  give: nothing in Firebird connects a posted event to the tables a query
  reads. Unblocked by fixing event delivery under Emscripten — the engine had
  delivered exactly one event per subscription and then stopped.

- **OPFS storage — `opfs://name`.** The engine's own page reads and writes land
  in an Origin Private File System file, through a custom Emscripten filesystem
  backed by `FileSystemSyncAccessHandle`. Unlike the IndexedDB path there is no
  image copy and no persist step: `persist()` is a no-op because the bytes were
  already written, and the database is not bounded by what fits in memory. Needs
  a Worker — sync access handles exist nowhere else — and says so plainly if it
  does not have one. No cross-tab Web Lock either: OPFS refuses a second handle
  on the same file itself, which is a stronger guarantee than the lock it
  replaces.

- **`dumpDataDir()` and `loadDataDir`.** `db.dumpDataDir()` returns the
  database as a `Uint8Array`, read from the live engine filesystem rather than
  from IndexedDB — so writes that have not been persisted are included, and a
  `memory://` database can be dumped at all. `new FirebirdBrowser(name, {
  loadDataDir })` seeds a database that does not exist yet. A stored database
  always wins: an application passes the option on every load, so a seed that
  replaced what was there would reset the user's data to the snapshot on every
  reload. To load a snapshot regardless, open it as `memory://`.

- **`memory://` databases.** `new FirebirdBrowser('memory://')` opens a
  database that is never stored: no IndexedDB store is created — not even an
  empty one — no cross-tab lock is taken, `persist()` is a no-op, and the file
  is discarded on `close()`. The engine has always run from memory, so this
  removes the durability copy rather than adding a mode. Two instances of one
  `memory://name` are two databases: every instance in a page shares one WASM
  filesystem, and a shared path would silently join two callers who each
  believe they own theirs. No equivalent on the Node backend, where Firebird
  has no in-memory engine.

- **Binary BLOBs travel beside the JSON, not inside it.** With
  `types: { binary: true }` the engine now publishes binary `BLOB` bytes in a
  side buffer and leaves a `{"$blob": N}` reference in the result, instead of
  base64 inside the JSON. Same `Uint8Array` values a caller already got; 6.3×
  faster to decode on a blob-heavy result set (11.3 ms → 1.8 ms on 500 rows of
  4 KB), with the JSON shrinking from 2.61 MB to 1.96 MB across both channels.
  Across a Worker the buffers are transferred rather than cloned, which a
  base64 string could never be. Nothing changes for callers who did not opt in:
  the side channel is a flag on the query, off by default, and they still get
  base64.

- **`describeQuery()`.** Reports a statement's shape without running it:
  result columns, parameters, and what kind of statement it is
  (`'SELECT' | 'INSERT' | 'DDL' | …`). The statement is prepared and dropped,
  so describing an `INSERT` inserts nothing — asserted against the real engine
  rather than assumed. Needed a new C entry point, `fb_describe`, which reads
  the input and output metadata Firebird already has after a prepare; both are
  encoded in the same per-field shape result sets use, so one decoder reads
  either. On the Node backend `params` is `undefined` rather than `[]`: the
  native driver exposes no input metadata, and an empty array would claim the
  statement takes no parameters, which is a different and wrong statement about
  `WHERE id = ?`.

- **`rowMode: 'object' | 'array'`.** A per-query option on both backends:
  `'array'` returns each row as its values in column order, with the names
  still in `fields`. Two reasons, and the smaller one is speed — 1.11× on
  10,000 rows, because the generated constructor had already cut object
  building to a tenth of a decode that `JSON.parse` dominates. The real reason
  is that `SELECT a.ID, b.ID` has two columns and one `ID` key in object mode,
  where the second value wins and the first is unreachable; positional rows
  keep both. The mode travels with the query rather than being applied to the
  result, because with a Worker transport the decode happens on the far side.

- **Custom `parsers` and `serializers`.** `types: { parsers, serializers }` on
  `FirebirdBrowser` opens both conversion paths to application code. A parser
  is keyed by Firebird SQL type code and **replaces** the built-in conversion
  for that type, which is how `dates` gets overridden — useful for `TIMESTAMP`,
  where the built-in truncates the 100 µs Firebird stores and a parser can keep
  it. Parsers receive the `FieldInfo`, because a type code alone does not
  separate `NUMERIC` from `BIGINT` or a text BLOB from a binary one.
  Serializers are a *list* rather than a map keyed by type: an outgoing
  parameter has no declared type to key on — every value crosses as text and
  Firebird converts it — so each serializer inspects the value and declines by
  returning `undefined`. Neither is called for `null`. Browser backend only;
  the Node driver reports no column type codes, so there is nothing to key a
  parser on.

- **The `` sql`…` `` template tag.** Values interpolated into a tagged
  template become `?` parameters rather than text, so a value can never be read
  as SQL. Accepted by `query()` and `exec()` on both backends and inside
  transactions, in place of a `(sql, params)` pair. Fragments nest, which is
  what makes a conditional `WHERE` bearable. What cannot be a parameter gets
  three named helpers instead of one permissive one: `sql.identifier()` quotes
  a name (doubling any `"`), `sql.join()` expands a list into placeholders, and
  `sql.unsafe()` escapes nothing and says so at the call site. Passing a
  fragment together with parameters throws rather than binding values that
  could not reach a placeholder.

  `FirebirdLite.exec()` gained a `params` argument along the way — it had none,
  so a tagged fragment would have had nowhere to bind.

- **Opt-in typed result values.** `types: { bigint, dates, binary }` on
  `FirebirdBrowser` converts values on the way out: `BIGINT` → `bigint`,
  binary `BLOB` → `Uint8Array`, and `DATE`/`TIMESTAMP` → `Date`. Off by
  default; each conversion trades something away and the defaults are
  unchanged. `dates` loses 100 µs of precision and anchors to UTC, which is
  documented rather than discovered. `TIME` and the time-zone-carrying types
  are never converted, because `Date` cannot represent them.

- **`tx.rollback()` on the Node backend.** The browser backend has had it since
  0.1.0; the Node one had only `exec` and `query`, so abandoning a transaction
  there meant throwing an error you did not mean and catching it again. Both
  now behave the same way: the enclosing `transaction()` does not commit
  afterwards, the callback's return value is still returned, statements issued
  after a rollback throw rather than running outside any transaction, and
  `tx.isFinished` reports the state.

### Fixed

- **`query()` silently discarded `INSERT`, `UPDATE`, `DELETE` and DDL on the
  browser backend.** `fb_query` prepared such a statement, serialised the empty
  result and committed — without ever executing it — so the call reported
  success and wrote nothing. The Node backend has always executed them, so the
  same code wrote the row there and lost it in the browser. Found by a test
  written against the real engine.

- **Only the first event of a subscription was ever delivered.** Firebird's
  event manager caches the process block from `mapObject`, which mmaps the
  shared-memory file a second time; under Emscripten a second mmap of one fd is
  a private copy rather than an alias, so the watcher thread waited on a counter
  no poster could reach. It now uses the primary mapping (patch 0005), and
  delivery continues for the life of a subscription. This unblocked live
  queries and `listen()`/`notify()`.

- **Subscribing reported a phantom event.** Registration produces one delivery
  before anything is posted, which reached callers as a spurious change at
  startup and left every subsequent count one behind. The first delivery is now
  absorbed as the baseline it is.

- **`FirebirdLite.query()` leaked its prepared statement and result set when a
  statement failed.** A retry loop — the usual response to a lock conflict —
  leaked one per attempt until the attachment refused new statements. Both are
  released in `finally` now, in the transaction class as well.

- **A custom parser could run twice on one value**, when a result set names two
  columns the same (`SELECT a.ID, b.ID`) and the row holds one `ID`.

- **A parser registered with the nullable bit set never fired.** `580` and
  `581` name the same type; registration keys are normalised now, and
  registering both throws rather than leaving one silently dead.

- **`toStatement()` sent a `{ sql, params }` look-alike to the engine as
  statement text**, which reached it as `[object Object]` with the values
  dropped. A fragment does not survive `structuredClone` or JSON — it carries a
  symbol brand — so one posted from a Worker arrived as exactly such an object.
  It throws now, and names the clone boundary.

- **`query('… WHERE id = ?', 5)` ran with no parameters at all**, because a
  non-array second argument was taken for transaction options. It throws now.

## 0.2.0

### Added

- **`multiTab: 'shared'` — many tabs, one engine.** Previously a second tab on
  the same database was refused; it can now be served. One tab wins the same
  Web Lock that already provided multi-tab safety and runs the engine; the
  others proxy their calls to it over a `BroadcastChannel` and never
  instantiate an engine at all. `worker` accepts a factory for this reason —
  a follower must not download and start a 9 MB engine it will never use.

  Chosen over a `SharedWorker` owning the engine: this reuses machinery already
  built and works anywhere Web Locks do, without depending on a SharedWorker
  being able to spawn the nested Workers that pthreads require.

- **`FirebirdBrowser.isLeader`** — whether this tab runs the engine. Useful for
  work that should happen once per application rather than once per tab, such
  as a migration.

### Unchanged

- The compiled engine is byte-identical to 0.1.1 — every change in this release
  is TypeScript. Nothing under `wasm/` was touched.

### Notes on failover

When the leading tab disappears the lock releases, a follower is promoted and
starts its own engine from the last persisted image, and every tab re-attaches
to it. A call in flight at that moment is treated according to what it is: a
read is re-issued, since running a query twice is indistinguishable from
running it once; a write is rejected with an error stating its outcome is
unknown, because the old leader may have committed it and died before replying.
Retrying it could apply it twice, and an error a caller can see beats a
duplicate row it cannot.

## 0.1.1

### Fixed

- **`TransactionOptions` are honoured by the browser backend.** They were
  accepted and silently dropped: `query()` and `transaction()` both named the
  parameter and never read it, the transport had no way to carry it, and the C
  side started every transaction with a null parameter buffer. Identical
  application code asking for `SNAPSHOT` therefore got it on Node and got the
  engine default in the browser, with nothing raised.

  ```ts
  // Now does what it says in both backends.
  await db.transaction(fn, { isolationLevel: 'SNAPSHOT' });
  await db.query('SELECT * FROM ledger', [], { readOnly: true });
  ```

  `READ_COMMITTED` is registered with `isc_tpb_rec_version` rather than left to
  the engine, because which version tag the engine chooses on its own has
  changed across releases.

  An unknown isolation level now throws instead of falling back to the default
  — the same bug in a different disguise, and reachable from JavaScript callers
  who have no compiler to stop them.

### Added

- `fb_start_transaction_ex(db, isolation, readOnly)` in the C ABI, building a
  transaction parameter buffer through `IXpbBuilder`. `fb_start_transaction`
  remains as a defaults-only wrapper, so a caller asking for nothing still gets
  a null buffer — which is not the same as an empty one.
- `isolationCode()` and `hasTransactionOptions()` are exported from
  `firebird-wasm/browser` for anyone driving the transport directly.

### Changed

- `query()` with transaction options now runs inside a transaction carrying
  them, matching the Node backend. Without options it still uses the engine's
  auto-commit path, which is one fewer round trip to the Worker.

### Documentation

- `architecture.md` documents the isolation mapping for both backends, with the
  TPB tags each level produces. It previously described the Node path as though
  it were the only one.
- `browser.md` and `integration.md` state that transaction options are applied,
  and what each isolation level actually does.
- The roadmap records why **live queries are blocked**, in detail: Firebird's
  event manager initialises and `queEvents` succeeds, but the watcher thread
  delivers exactly one event and then never wakes again. The C API is on the
  `events-wip` branch. Also recorded: the delivery baseline count is 1 rather
  than 0, and bounding the indefinite `pthread_cond_wait` — which looks like
  the `sem_timedwait` fix this port already carries — does not help.
- The package README's roadmap was four items, three of them already shipped
  and the fourth ("Firebird 4 & 5 support") never the actual gap: the build
  tracks `master` and the engine reports `ENGINE_VERSION 6.0.0`.

## 0.1.0

First working release. The Firebird 6.0 engine compiled to WebAssembly and
running in a browser tab, with IndexedDB persistence.

- The engine, compiled from source with Emscripten and shipped in the package
- Parameterised queries, transactions, and multi-statement scripts
- Typed column metadata; exact `BIGINT`/`NUMERIC`/`DECFLOAT` as decimal strings
- Atomic, incremental, automatic IndexedDB persistence
- Multi-tab safety — a cross-tab Web Lock refuses a second writer rather than
  letting it overwrite the first
- A [live demo](https://mariuz.github.io/electric-firebird/) on GitHub Pages

See [ANNOUNCEMENT.md](./ANNOUNCEMENT.md) for the full introduction, and
[docs/porting.md](./docs/porting.md) for how the engine was ported.
