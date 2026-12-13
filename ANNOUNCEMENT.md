# Firebird runs in the browser, Workers, and Node

**electric-firebird 1.0.0-rc.1** (`npm install firebird-wasm@next`)

The [Firebird](https://firebirdsql.org) relational engine, compiled to
WebAssembly, running inside browsers, Web Workers, WinterCG Edge runtimes, and
Node.js. No server required, no native build step for consumers — real SQL,
exact `DECFLOAT` / `INT128` / `NUMERIC(38,10)` arithmetic, PSQL triggers &
stored procedures, local-first sync, columnar Arrow/Parquet/Lakehouse storage,
hybrid vector search, and a PostgreSQL `pgwire` v3 server.

### → **[Try the SQL Console](https://mariuz.github.io/electric-firebird/)** · **[Try the Replication Simulator](https://mariuz.github.io/electric-firebird/replication.html)**

Everything in the playground runs on your own machine in WebAssembly; nothing
you type is uploaded anywhere.

---

## What's new in 0.30.0

Since the initial `0.3.0` browser preview, `firebird-wasm` has grown into a
complete embedded relational, local-first, analytical, and AI-ready database
platform:

- **Zero-COOP/COEP single-threaded default + optional multi-threaded build.**
  `firebird-embedded-st.wasm` runs anywhere (including GitHub Pages and static
  hosts without `Cross-Origin-Opener-Policy` headers), while
  `firebird-embedded.wasm` unlocks background threads and preemptive timeouts on
  cross-origin isolated pages. `cdnArtifacts()` serves version-pinned WASM from
  jsDelivr or unpkg out of the box.
- **Dual ESM + CommonJS tree-shakeable packaging.** All 29 subpath exports ship
  both native ESM (`dist/esm/`) and CommonJS (`dist/`) with bundler-friendly
  dynamic glue loading (`@vite-ignore` / `webpackIgnore`), so Vite, Next.js,
  Rollup, Webpack, and esbuild bundle `firebird-wasm/browser` with zero custom
  `external` configuration.
- **Unified `openDatabase(uri)` & encrypted storage.** One API across
  `memory://`, `idb://` (incremental IndexedDB), `opfs://` (zero-MEMFS-copy
  `SyncAccessHandle` PIO), and `file://` / `firebird://`, with WebCrypto
  AES-256-GCM page encryption at rest, Copy-on-Write snapshots, and 3-way
  database branching (`createBranchManager`).
- **End-to-end local-first sync.** Built-in Firebird logical & native
  `"FBCHANGELOG\0"` replication (`syncDatabases`, `createReplicaRouter`),
  ElectricSQL `/v1/shape` client & server (`firebird-wasm/electric`,
  `createWasmShapeServer`, `createElectricIngestServer`, multi-shape FK
  barriers), `Zero`-style query-driven AST sync + per-column `HLC` CRDTs,
  PowerSync-style Merkle sync buckets, `TanStack DB`, `RxDB`, and `Replicache`.
- **Columnar Arrow, Parquet & Open Lakehouses.** Zero-copy `queryColumnar()` &
  Apache Arrow IPC V5 (`queryArrow`, `loadArrowIpc`, Arrow Flight RPC),
  zero-dependency Parquet (`PAR1`), Apache Iceberg v2, Delta Lake (`_delta_log`),
  Split-Block Bloom Filters & Min/Max Zone Maps, Roaring Bitmaps, and DuckDB-style
  `PIVOT` / `QUALIFY` / `ASOF JOIN` / `MATCH_RECOGNIZE` / `GROUPING SETS`.
- **Vector, Hybrid Search & GraphRAG.** JavaScript UDRs (`db.registerFunction` /
  `db.registerProcedure`), persistent `HNSW`, `Vamana` Filtered-DiskANN,
  `FLOAT32` / `HALFVEC` (`float16`) / `INT8` / `SPARSEVEC` / `ColBERT` / `PQ` /
  `BITVEC` / SIGMOD `RaBitQ` (`32x` compression), BM25 + RRF hybrid search,
  Louvain `GraphRAG`, bi-temporal agentic memory, and a guarded MCP server.
- **PostgreSQL `pgwire` v3, Extensions & 7 ORM Drivers.** Connect `psql`,
  DBeaver, or standard Postgres clients via `firebird-wasm/pgwire` (`SCRAM-SHA-256`,
  TLS, `COPY`, `LISTEN`/`NOTIFY`, `pgoutput`, transaction pooling), use
  `JSONB` GIN, `pg_trgm`, `ltree`, `Apache AGE` Cypher, `Z-Set` IVM, `RLS`,
  `DBOS` durable workflows, `Zanzibar` ReBAC, Dynamic Data Masking + Differential
  Privacy, SQL/MED `FDW`, `pg_graphql`, plus first-class drivers for **Kysely**,
  **Drizzle**, **Prisma**, **TypeORM**, **Sequelize**, **MikroORM**, and **Knex.js**,
  and reactive hooks for **React**, **Vue**, **Svelte 5**, and **SolidJS**.

---

## Quick start

```bash
npm install firebird-wasm
```

```ts
import { openDatabase, syncDatabases } from 'firebird-wasm/browser';

await using db = await openDatabase('opfs://notes');

await db.execute(
  'CREATE TABLE notes (id INT NOT NULL PRIMARY KEY, title VARCHAR(200), price NUMERIC(18, 6))',
);
await db.execute('INSERT INTO notes VALUES (?, ?, ?)', [1, 'Hello WASM', '19.950000']);

const { rows } = await db.query('SELECT id, title, price FROM notes');
// [{ ID: 1, TITLE: 'Hello WASM', PRICE: '19.950000' }]

// Live query — automatically installs table change triggers and re-runs on commit:
const sub = await db.live('SELECT * FROM notes ORDER BY id', (nextRows) => {
  console.log('Updated notes:', nextRows);
});
await sub.unsubscribe();
```

---

## How the engine was ported

Getting a thirty-year C++ relational engine to run reliably in WebAssembly was
mostly not a compilation problem — it compiled and linked long before it worked.
What took the time was runtime invariants that broke silently:

- **32-bit allocator alignment (`SIZEOF_VOID_P`):** A host-generated
  `autoconfig.h` recorded `SIZEOF_VOID_P 8` on a 32-bit `wasm32` target,
  shrinking Firebird's `MemHeader` from 16 bytes to 8 and misaligning every pool
  allocation so block arithmetic clobbered live plugin vtables.
- **Emscripten duplicate `mmap` aliasing:** Firebird mapped its shared-memory
  event file twice; under Emscripten a second `mmap` of one file is a private
  copy rather than a shared alias, causing `POST_EVENT` watchers to sleep on a
  counter no writer could advance.
- **Embedded ICU root collations + lazy locale packs:** `UNICODE`,
  `UNICODE_CI`, and `UNICODE_CI_AI` ship embedded inside the `.wasm` via a
  trimmed `icudt68l` root bundle, while heavy locale tailoring packs (`de_DE`,
  `es_ES`, `fr_FR`, `ja_JP`) load on demand via `db.loadIcuLocaleData()`.

The full engineering story is in [docs/porting.md](./docs/porting.md).

---

## Honest Trade-offs & Constraints

- **Binary download size:** Each `.wasm` engine binary (`firebird-embedded-st.wasm`
  or `firebird-embedded.wasm`) is ~`9.9 MB` raw, compressing to **`3.35 MB`
  gzipped** and **`2.30 MB` Brotli** over a CDN. Only one of the two binaries is
  ever fetched by a client.
- **SQL dialect:** The core engine executes Firebird 5.0 SQL and PSQL (`FIRST N
  SKIP M`, `ROWS M TO N`, `UPDATE OR INSERT`, `RETURNING`, `EXECUTE BLOCK`,
  `LEFT JOIN LATERAL`, `RDB$` catalogs). Postgres-style extensions (`pgwire`,
  `JSONB`, `ltree`, `PIVOT`/`QUALIFY`, `ASOF JOIN`, `MATCH_RECOGNIZE`) are
  provided via query rewriters, JavaScript UDRs, and `FB_*$` catalog engines.

---

## Verification

Every release is gated by:

- **58 Vitest suites** running in Node against the real WASM engine and native
  Firebird bindings,
- **198 Playwright browser tests** exercising `FirebirdBrowser`, IndexedDB, OPFS
  `SyncAccessHandle`, Web Locks multi-tab leader election, `<firebird-repl>`,
  framework adapters, and single-threaded non-COOP/COEP pages in real Chromium,
- **53 Playwright Simulator E2E scenarios** against the static demo build served
  without COOP/COEP headers (matching GitHub Pages),
- **`prepublishOnly` engine + bundle-size gates** (`check-publish.mjs`,
  `check-engine.mjs`, `check-bundle-size.mjs`, `size-budget.mjs`).

---

Firebird is licensed under the IPL/IDPL. This project is Apache-2.0.
Issues and pull requests welcome at
[github.com/mariuz/electric-firebird](https://github.com/mariuz/electric-firebird).
