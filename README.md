# electric-firebird

Run Firebird embedded in WASM, similar to [PGlite](https://pglite.dev) for PostgreSQL.

## Overview

This monorepo contains:

| Package | Description |
|---------|-------------|
| [`packages/firebird-wasm`](./packages/firebird-wasm) | TypeScript library (dual ESM + CJS, ~1.8 MB slim core) — PGlite-style async API for Firebird |
| [`packages/firebird-wasm-engine-st`](./packages/firebird-wasm-engine-st) | Default single-threaded Firebird WASM binary (`optionalDependencies` — zero COOP/COEP needed) |
| [`packages/firebird-wasm-engine-mt`](./packages/firebird-wasm-engine-mt) | Optional multi-threaded (`-pthread` / `SharedArrayBuffer`) Firebird WASM binary for preemptive timeouts |
| [`examples`](./examples) | Copy-pasteable starter apps (Vite, Webpack, ElectricSQL, Local-First Sync, Hybrid RAG + Lakehouse, `pgwire` + GraphQL Server) |
| [`e2e`](./e2e) | Playwright end-to-end browser & demo test suites |
| [`demo`](./demo) | Interactive SQL Console & 32-scenario Replication Simulator published to GitHub Pages |

## Try it

**[Open the SQL Console Demo →](https://mariuz.github.io/electric-firebird/)** · **[Open the Replication Simulator & Demo →](https://mariuz.github.io/electric-firebird/replication.html)**

A SQL console running the real Firebird engine in your browser — no server, nothing uploaded. It ships worked examples for joins and aggregates, bound parameters, recursive CTEs, `EXECUTE BLOCK`, transaction rollback, and exact `BIGINT` / `NUMERIC` / `DECFLOAT` values that a JavaScript `number` could not hold. The database persists in IndexedDB or OPFS across reloads.

For release notes, see [ANNOUNCEMENT.md](./ANNOUNCEMENT.md) and [CHANGELOG.md](./CHANGELOG.md). For performance & size numbers, see [docs/benchmarks.md](./docs/benchmarks.md). To put the engine in your own app, see the [integration guide](./docs/integration.md).

## Quick start

```bash
npm install firebird-wasm
```

`firebird-wasm` pulls the default single-threaded WASM engine (`firebird-wasm-engine-st`) automatically via `optionalDependencies`, so nothing needs building.
- **Slim Node-only or CDN-only install (no `.wasm` downloaded):** `npm install firebird-wasm --omit=optional`
- **Opt-in multi-threaded (`SharedArrayBuffer` / `-pthread`) build:** `npm install firebird-wasm firebird-wasm-engine-mt`

### Isomorphic `openDatabase(uri)` + Explicit Resource Management & One-Liner Sync

`openDatabase(uri)` opens `memory://`, `opfs://`, `idb://` (WASM) or `.fdb` / `firebird://` (Node.js) behind one `FirebirdDatabase` interface with `db.execute()`, `await using` (`Symbol.asyncDispose`), structured `FirebirdError` codes, and zero-boilerplate replication:

```ts
import { openDatabase, syncDatabases, isFirebirdError } from 'firebird-wasm/browser'; // or 'firebird-wasm' in Node.js

await using primary = await openDatabase('memory://primary');
await using replica = await openDatabase('memory://replica');

await primary.execute('CREATE TABLE todos (id INT NOT NULL PRIMARY KEY, title VARCHAR(100))');
await primary.execute('INSERT INTO todos VALUES (?, ?)', [1, 'Ship v0.30.0']);

// Auto-bootstraps schema + initial rows, installs triggers, and keeps peers in sync:
await using sync = await syncDatabases(primary, replica); // or: await primary.syncWith(replica)

try {
  await primary.execute('INSERT INTO todos VALUES (?, ?)', [1, 'Duplicate PK']);
} catch (err) {
  if (isFirebirdError(err)) {
    console.error(err.gdscode, err.sqlState, err.constraint, err.hint); // 335544665, '23000', ...
  }
}
```

### Browser (Dedicated Web Worker + IndexedDB / OPFS / Memory)

```ts
import { FirebirdBrowser } from 'firebird-wasm/browser';

// Build the worker script from `firebird-wasm/browser/worker-entry`.
// The default build (`firebird-embedded-st.js`) needs no COOP/COEP headers;
// the threaded build (`wasmGlueFile(true)`) adds preemptive timeouts on isolated pages.
const db = new FirebirdBrowser('opfs://mydb', {
  worker: new Worker('/firebird-engine-worker.js'),
});

await db.exec('CREATE TABLE items (id INTEGER NOT NULL PRIMARY KEY, name VARCHAR(100))');
await db.exec('INSERT INTO items VALUES (?, ?)', [1, 'hello']);

// Automatically watches referenced tables via generated FB_LIVE$ triggers:
const live = await db.live('SELECT id, name FROM items ORDER BY id', (rows) => render(rows));
await live.unsubscribe();
await db.close();
```

In React, Vue, Svelte 5, or SolidJS:

```tsx
import { FirebirdProvider, useLiveQuery } from 'firebird-wasm/react'; // or /vue, /svelte, /solid

function Items() {
  const { rows } = useLiveQuery('SELECT id, name FROM items ORDER BY id');
  return <ul>{rows?.map((r) => <li key={r.ID}>{r.NAME}</li>)}</ul>;
}
```

### Node.js (Native Firebird Server / Embedded Driver)

```ts
import { FirebirdLite } from 'firebird-wasm';

const db = new FirebirdLite('localhost:/tmp/my-app.fdb', {
  username: 'SYSDBA',
  password: 'masterkey',
});

await db.exec('CREATE TABLE items (id INTEGER, name VARCHAR(100))');
await db.query('INSERT INTO items VALUES (?, ?)', [1, 'hello']);
console.log((await db.query('SELECT * FROM items')).rows); // [{ ID: 1, NAME: 'hello' }]
await db.close();
```

---

## Capability Matrix

Rather than shipping only a bare SQL wrapper, `firebird-wasm` provides tree-shakeable modules across seven database domains (see [docs/api.md](./docs/api.md) and [docs/roadmap.md](./docs/roadmap.md)):

| Domain | Capabilities & Key APIs |
|--------|-------------------------|
| **1. Core SQL, PSQL & Exact Types** | Full Firebird 5.0 SQL (`WITH RECURSIVE`, `LEFT JOIN LATERAL`, `EXECUTE BLOCK`, `UPDATE OR INSERT`, `RETURNING`, window functions), exact string-preserved `BIGINT` / `INT128` / `NUMERIC(38,10)` / `DECFLOAT`, reusable `db.prepare()` handles, nested `tx.savepoint()`, `AbortSignal` / `timeoutMs` cancellation, JavaScript UDRs (`db.registerFunction()` / `db.registerProcedure()`), `UNICODE_CI_AI` + on-demand ICU locale packs (`loadIcuLocaleData`), `db.table<T>()`, and `db.pipeline()` (`FBP\x01`/`FBP\x02` wire frames). |
| **2. Storage, Encryption & Branching** | Incremental changed-page `IndexedDBVFS`, zero-MEMFS-copy `OPFSVFS` (`SyncAccessHandle` PIO), chunked `KeyValuePageVFS`, Web Locks multi-tab safety & `multiTab: 'shared'` leader election, WebCrypto AES-256-GCM page encryption at rest, column-level E2EE + `HMAC-SHA256` blind-index search (`createSearchableEncryption`), CoW page snapshots (`db.snapshot()`, `db.exportDiff()`), Neon/Dolt-style 3-way database branching (`createBranchManager`), and Merkle-verified `.fbkp` encrypted backups (`createEncryptedBackup`). |
| **3. Local-First Sync & Replication** | Logical (`FB_REPL_JOURNAL$`) & native `"FBCHANGELOG\0"` (`IReplicator`) replication (`syncDatabases`, `createReplicaRouter`), S3/R2 SigV4 WAL shipping & PITR (`createObjectStoreReplicationTarget`), WebRTC P2P & SSE fanout (`createSseReplicationHub`), ElectricSQL `/v1/shape` client + server + write ingest + FK multi-shape barriers (`firebird-wasm/electric`, `createWasmShapeServer`, `createElectricIngestServer`, `createAtomicMultiShapeSync`), `Zero`-style query-driven AST sync & per-column `HLC` CRDTs (`createZeroQuerySync`, `createHlcColumnCrdt`), PowerSync Merkle buckets (`createSyncBucketEngine`), `RGA`/`OR-Map` collaborative docs (`createCollaborativeDoc`), `TanStack DB`, `RxDB`, and `Replicache`. |
| **4. Columnar, Arrow & Open Lakehouses** | Zero-copy `FBR\x01` columnar decode (`db.queryColumnar()`), Apache Arrow IPC V5 (`db.queryArrow()`, `db.loadArrowIpc()`, CSV/NDJSON stream converters, `createArrowFlightServer`), zero-dependency Apache Parquet `PAR1` (`writeParquet`, `readParquet`), Apache Iceberg v2 (`createIcebergTable`), Delta Lake `_delta_log` (`createDeltaLakeTable`), Min/Max Zone Maps + Parquet Split-Block Bloom Filters (`createZoneMapIndex`), `RoaringBitmap` (`RB32`), `HyperLogLog` / `Count-Min` / `T-Digest` sketches, and DuckDB-style `PIVOT` / `QUALIFY` / `ASOF JOIN` / `MATCH_RECOGNIZE` / `GROUPING SETS`. |
| **5. Vector, Hybrid RAG & Graph Search** | Persistent `HnswIndex`, `Vamana` Filtered-DiskANN (`createDiskAnnIndex`), Matryoshka (`MRL`) 2-pass funnel search, `FLOAT32` / `HALFVEC` (`float16`) / `INT8` / `SPARSEVEC` (`SPLADE`) / `ColBERT` `MaxSim` / Product Quantization (`PQ`) / `BITVEC` / SIGMOD `RaBitQ` (`32x` compression), Okapi BM25 + RRF + MMR `hybridSearch()`, Louvain `GraphRAG` community search (`createGraphRagEngine`), `Apache AGE` Cypher graphs (`createGraphStore`), bi-temporal agentic memory (`createAgentMemoryStore`), semantic query cache, and guarded MCP JSON-RPC server (`createFirebirdMcpServer`). |
| **6. Postgres Wire, Security & Extensions** | Binary PostgreSQL v3 `pgwire` server (`createPgWireServer`: `SCRAM-SHA-256`, TLS, `COPY` CSV/`PGCOPY`, `LISTEN`/`NOTIFY`, `pgoutput`, `CancelRequest`, `createPgWirePooler`), `JSONB` GIN (`createJsonGinIndex`), `pg_trgm` (`createTrigramIndex`), `ltree` & range exclusion, `Z-Set` IVM (`createIncrementalView`), `pg_partman` (`createPartitionManager`), SQL/MED `FDW` (`createForeignDataWrapper`), `pg_graphql` (`createGraphqlEngine`), SQL `RLS` (`createRlsPolicyEngine`), `DBOS` durable workflows (`createDurableWorkflowEngine`), `Zanzibar` ReBAC (`createZanzibarEngine`), Dynamic Data Masking + Feistel `FPE` + Differential Privacy (`createDataPrivacyEngine`), temporal tables (`FOR SYSTEM_TIME AS OF`), and 2D spatial R-Trees. |
| **7. ORMs, UI Frameworks, REPL & CLI** | First-class drivers for **Kysely**, **Drizzle**, **Prisma**, **TypeORM**, **Sequelize**, **MikroORM**, and **Knex.js**; reactive hooks/stores for **React**, **Vue 3**, **Svelte 5**, **SolidJS**, and **TanStack Query**; Standard Schema v1 (`Zod`/`Valibot`/`ArkType`); `<firebird-repl>` custom element with 7 inspector tabs; OpenTelemetry + Prometheus `/metrics`; and the 25+ command `npx firebird-wasm` CLI. |

---

## Subpath exports

Every subpath ships dual ESM (`import`) and CommonJS (`require`) builds with TypeScript `.d.ts` definitions and an explicit stability tier (see [docs/api-stability.md](./docs/api-stability.md)):

| Import | Stability | Description |
|--------|-----------|-------------|
| `firebird-wasm` | **Stable** | `openDatabase`, `FirebirdLite`, `FirebirdError` — Node.js native/WASM unified entry + shared modules |
| `firebird-wasm/browser` | **Stable** | `openDatabase`, `FirebirdBrowser`, `DirectTransport`, `WorkerTransport`, `IndexedDBVFS`, `OPFSVFS`, snapshots & encryption |
| `firebird-wasm/browser/worker-entry` | **Stable** | Dedicated Web Worker entry point for the WASM engine |
| `firebird-wasm/react` · `/vue` · `/svelte` · `/solid` | **Stable** | Reactive hooks & stores (`useLiveQuery`, `useTable`, `useSyncStatus`, `useOptimisticMutation`, `useUndoRedo`, `usePresence`) |
| `firebird-wasm/tanstack` · `/tanstack-db` | Beta | TanStack Query options & TanStack DB sync collections + live differential joins |
| `firebird-wasm/rxdb` · `/replicache` | Beta / *Exp.* | RxDB storage adapter (`getRxStorageFirebird`, Beta) & Replicache Pull/Push v1 adapter (`createFirebirdReplicacheAdapter`, Experimental) |
| `firebird-wasm/electric` · `/electric-server` | **Stable** / Beta | ElectricSQL `/v1/shape` sync client (`syncShapeToTable`, Stable) & shape server (`createWasmShapeServer`, Beta) |
| `firebird-wasm/pgwire` | Beta | PostgreSQL v3 wire server, `SCRAM-SHA-256`, TLS, `COPY`, `LISTEN`/`NOTIFY`, `pgoutput`, and `createPgWirePooler` |
| `firebird-wasm/parquet` | Beta | Zero-dependency Apache Parquet (`PAR1`) columnar writer & predicate-pushdown reader (`writeParquet`, `readParquet`) |
| `firebird-wasm/kysely` · `/drizzle` · `/prisma` | **Stable** / Beta | Type-safe SQL builders (`kysely` & `drizzle` Stable), Prisma driver adapter (Beta), and schema codegen |
| `firebird-wasm/knex` · `/typeorm` · `/sequelize` · `/mikro-orm` | Beta / *Exp.* | Knex.js dialect (Beta) and TypeORM / Sequelize / MikroORM drivers (Experimental) |
| `firebird-wasm/vector` · `/fts` | Beta | Dense/sparse/quantized vector indexes (`HNSW`, `DiskANN`, `RaBitQ`), `GraphRAG`, BM25 FTS, and `hybridSearch` |
| `firebird-wasm/columnar` · `/schema` | **Stable** | Zero-copy `FBR\x01` columnar + Apache Arrow IPC V5 codec & Standard Schema v1 validation |
| `firebird-wasm/replication` | **Stable** | Logical & `"FBCHANGELOG\0"` replication, `syncDatabases`, S3/R2 SigV4 WAL PITR, `createReplicaRouter`, JWT/JWKS RLS |
| `firebird-wasm/cli` · `/repl` | **Stable** / Beta | `npx firebird-wasm` developer CLI (Stable) & `<firebird-repl>` interactive SQL console element (Beta) |

See [docs/api-stability.md](./docs/api-stability.md), [docs/integration.md](./docs/integration.md), [docs/replication.md](./docs/replication.md), [docs/builds.md](./docs/builds.md), [docs/benchmarks.md](./docs/benchmarks.md), and [docs/api.md](./docs/api.md).

---

## Example apps

Runnable examples live in [`examples/`](./examples/README.md):

- [`examples/local-first-sync`](./examples/local-first-sync) — Zero-setup Node/WASM script demonstrating bidirectional `syncDatabases()`, offline disjoint-column `HLC` CRDT merges (`createHlcColumnCrdt`), and `Zero`-style query subscriptions (`createZeroQuerySync`).
- [`examples/hybrid-rag-lakehouse`](./examples/hybrid-rag-lakehouse) — Hybrid `HALFVEC` + `32x` `RaBitQ` + BM25 search, Apache Parquet `PAR1` predicate-pushdown export, and DuckDB-style `PIVOT` / `QUALIFY` analytics.
- [`examples/pgwire-graphql-server`](./examples/pgwire-graphql-server) — Launches a live PostgreSQL v3 `pgwire` TCP server (`psql` / DBeaver compatible) alongside a zero-config `pg_graphql` Relay/CRUD HTTP endpoint over embedded Firebird WASM.
- [`examples/vite`](./examples/vite) & [`examples/webpack`](./examples/webpack) — Minimal browser bundler setups verified in CI both with and without COOP/COEP isolation.
- [`examples/electric`](./examples/electric) — End-to-end Postgres + Firebird ElectricSQL shape sync app with Docker Compose.

---

## Setup & Development

### Install & Build

```bash
npm install
npm run build -w packages/firebird-wasm
```

### Run tests & benchmarks

```bash
# Unit & real-WASM integration suites (58 test files)
npm test -w packages/firebird-wasm

# Tree-shaking, bundle budgets & WASM binary size budgets
npm run check:bundle -w packages/firebird-wasm
npm run size -w packages/firebird-wasm

# Reproducible decode & end-to-end WASM engine benchmarks
npm run bench
npm run bench:report -w packages/firebird-wasm

# Playwright browser & simulator E2E suites
npm run build:demo
npm run test:demo
(cd e2e && npx playwright test --config playwright.wasm.config.ts)
```

### Build the WASM module from C++ source (optional)

The Emscripten SDK is vendored at `third_party/emsdk` and pinned in `packages/firebird-wasm/wasm/emsdk-version.txt`:

```bash
cd third_party/emsdk
./emsdk install $(cat ../../packages/firebird-wasm/wasm/emsdk-version.txt)
./emsdk activate $(cat ../../packages/firebird-wasm/wasm/emsdk-version.txt)
source ./emsdk_env.sh
cd ../..

npm run build:wasm -w packages/firebird-wasm
```

## Architecture

```
┌────────────────────────────────────────────────────────┐
│  Application / ORMs / Sync / Vector / Lakehouse APIs   │
├──────────────────────┬─────────────────────────────────┤
│  FirebirdLite        │  FirebirdBrowser                │
│  (Node.js native)    │  (WASM + IndexedDB / OPFS)      │
├──────────────────────┼─────────────────────────────────┤
│  libfbclient / embed │  firebird-embedded(-st).wasm    │
│                      │  + IndexedDB / OPFS / memory:// │
└──────────────────────┴─────────────────────────────────┘
```

## Project Direction & Roadmap Methodology

`electric-firebird` evolves in focused, 5-deliverable milestones (`M1`–`M38+`) tracked in [docs/roadmap.md](./docs/roadmap.md). Each milestone is selected by intersecting four lenses against what is already shipped:

1. **Parity Matrix Against Reference Engines**
   - **Local-First & Sync Engines** (*ElectricSQL, TanStack DB, Zero, PowerSync, Replicache*): closing end-to-end read-shape (`/v1/shape`) and write-path (`/v1/ingest`, optimistic outboxes, `HLC` CRDTs, Merkle buckets, causal `txid` confirmation) workflows.
   - **PGlite & Postgres Extensions** (*`pgvector`, `pg_trgm`, `ltree`, `Apache AGE`, `postgresql-hll`, `pg_roaringbitmap`, `pg_partman`, `pg_graphql`, `pgwire` v3, `RLS`*): layering high-value Postgres capabilities onto Firebird 5.0 via its native C++ `IExternalEngine` JavaScript UDR bridge (`db.registerFunction()`), PSQL triggers, and `FB_*$` catalog tables.
   - **Embedded OLAP & Open Lakehouse Formats** (*DuckDB-Wasm, Apache Arrow IPC & Flight, Apache Parquet `PAR1`, Apache Iceberg v2, Delta Lake*): enabling zero-copy columnar analytics, Zone Map / Split-Block Bloom predicate pushdown, and snapshot time-travel directly in browsers, workers, and Node.
   - **Serverless & Cloud Database Primitives** (*Neon, Turso/libSQL, PlanetScale, Dolt, DBOS, Zanzibar*): bringing instant copy-on-write database branching, 3-way data merges, durable workflows, ReBAC permissions, WinterCG Edge HTTP gateways, and `PgBouncer`-style connection multiplexing to embedded Firebird.
2. **Closing "Last-Mile" Production Gaps in Existing Subsystems**
   - Auditing existing packages and wire protocols so features graduate from prototypes to production completeness (for example, extending `pgwire` from basic query framing to `COPY`, `pg_catalog`, `LISTEN`/`NOTIFY`, `pgoutput` logical replication, `SCRAM-SHA-256` SASL auth, TLS upgrades, and transaction pooling).
3. **Strict Universal Runtime & Modularity Guardrails**
   - **Zero Native Addon Lock-In**: Shared features are authored in pure TypeScript over Web Crypto, Web Streams, and TypedArrays so they run identically in Chromium/Firefox/Safari, Cloudflare Workers / Deno / Bun, and Node.js.
   - **Real Engine Integration & `< 1,000`-Line Hygiene**: Every non-test `.ts` source file in `packages/firebird-wasm/src` is enforced by CI tests to stay strictly `< 1,000` lines, backed by real Firebird WASM Vitest suites and Chromium Playwright E2E tests.
4. **Balanced 5-Pillar Milestones**
   - Rather than clustering five items in a single niche, each milestone pairs advances across **(1) Sync & Replication**, **(2) Storage / Lakehouse / Branching**, **(3) Wire Protocols / Security / SQL Engine**, **(4) AI / Vector / Analytical Search**, and **(5) ORM / Developer Tooling + `<firebird-repl>` Inspectors + Guided Simulator Scenarios**.

## CI

Both CI workflows use the official [firebirdsql/firebird](https://hub.docker.com/r/firebirdsql/firebird) Docker image.

| Workflow | Job | Trigger |
|----------|-----|---------|
| [CI](.github/workflows/ci.yml) | Build, unit tests, decode benchmark | push / PR |
| [CI](.github/workflows/ci.yml) | The Node driver's tests against Firebird 3, 4 and 5 servers | push / PR |
| [E2E](.github/workflows/e2e.yml) | Playwright browser tests (no Firebird needed) | push / PR |
| [E2E](.github/workflows/e2e.yml) | Playwright e2e tests (against Firebird) | push / PR |
| [Build WASM](.github/workflows/build-wasm.yml) | Compiles the engine from source, runs all real-engine suites, attaches WASM binaries to `v*` GitHub Releases, and publishes to npm via OIDC Trusted Publishing (`--provenance`) | push / PR / `v*` tag |
| [Deploy demo](.github/workflows/deploy-demo.yml) | Publishes the playground to GitHub Pages | push to `main` |

## License

Apache-2.0
