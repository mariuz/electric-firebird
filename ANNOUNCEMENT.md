# Firebird runs in the browser, Web Workers, and Node.js

**electric-firebird (`firebird-wasm`) 1.1.0**

The [Firebird](https://firebirdsql.org) relational SQL engine compiled to WebAssembly — running inside browsers, Web Workers, Edge runtimes, and Node.js with zero native build steps. Real transactions, PSQL stored procedures & triggers, lossless `NUMERIC(38,10)` / `DECFLOAT` / `INT128` decimals, local-first sync, columnar Arrow & Parquet analytics, hybrid vector search, and a PostgreSQL `pgwire` v3 server.

### → **[Try the SQL Console](https://mariuz.github.io/electric-firebird/)** · **[Try the Multi-Threaded Console](https://mariuz.github.io/electric-firebird/multithreaded/)** · **[Try the Replication Simulator](https://mariuz.github.io/electric-firebird/replication.html)** · **[Browse the API Reference](https://mariuz.github.io/electric-firebird/api/)**

Everything in the playground runs locally in your browser via WebAssembly; nothing you type is uploaded anywhere.

---

## Highlights

- **Slim `1.9 MB` core + modular WASM engine packages:**
  - `npm install firebird-wasm` installs the tree-shakeable dual ESM + CJS library alongside `firebird-wasm-engine-st` (the single-threaded WASM engine that runs everywhere — including GitHub Pages — with **no** `COOP`/`COEP` headers).
  - `npm install firebird-wasm firebird-wasm-engine-mt` opts into the multi-threaded `SharedArrayBuffer` engine for preemptive statement & idle timeouts.
  - `npm install firebird-wasm --omit=optional` skips `.wasm` downloads altogether for CDN-loaded apps (`cdnArtifacts()`) or Node native server apps (`FirebirdLite`).
- **One `openDatabase(uri)` API across storage & encryption:** Open `'memory://app'`, `'idb://app'` (changed-page IndexedDB), `'opfs://app'` (direct Worker OPFS block I/O), or native `.fdb` / `firebird://` connections, with WebCrypto AES-256-GCM encryption at rest, multi-tab sharing (`multiTab: 'shared'`), instant snapshots, and 3-way database branching.
- **Local-first sync & replication:** One-liner `syncDatabases()` (logical triggers or native `"FBCHANGELOG\0"` engine replication), ElectricSQL `/v1/shape` client & server, Zero-style query sync + per-column `HLC` CRDTs, PowerSync Merkle buckets, S3/R2 WAL point-in-time recovery, TanStack DB, RxDB, and Replicache.
- **Columnar analytics, Vector AI & Postgres `pgwire`:** Zero-copy `db.queryColumnar()`, Apache Arrow IPC V5, zero-dependency Apache Parquet `PAR1`, Iceberg v2 & Delta Lake, persistent `HNSW` / `DiskANN` / `32x` `RaBitQ` vector search + Okapi BM25 `hybridSearch`, zero-config `pg_graphql`, and a PostgreSQL v3 `pgwire` server (`psql` / DBeaver compatible).
- **Zero-copy Vite bundler plugin (`firebird-wasm/vite`):** Drop `firebirdWasm()` into `vite.config.ts` and `import 'virtual:firebird-wasm/worker'` in your Worker — automatic dev serving, production `.wasm` emission, `optimizeDeps` exclusion, and optional `COOP`/`COEP` headers with zero copy scripts.
- **Fast template cloning & `< 1 ms` preemptive Worker timeouts:** `3x–7x` faster `.fdb` creation via cached ODS 13/14 templates with per-clone `DB_GUID` refresh, plus lock-free `SharedCancelChannel` (`SharedArrayBuffer` `Atomics`) and zero-loss preemptive `WorkerTransport` respawn.
- **Locked 1.x Stability Contract:** All 30 export subpaths carry explicit **Stable** (15) / **Beta** (11) / **Experimental** (4) tiers enforced in CI against a 4,234-symbol `.d.ts` snapshot (`docs/api-stability.md`).

---

## Quick Start

```bash
npm install firebird-wasm
```

```ts
import { openDatabase } from 'firebird-wasm/browser';

await using db = await openDatabase('opfs://notes');

await db.execute(
  'CREATE TABLE notes (id INT NOT NULL PRIMARY KEY, title VARCHAR(200), price NUMERIC(18, 6))',
);
await db.execute('INSERT INTO notes VALUES (?, ?, ?)', [1, 'Hello WASM', '19.950000']);

const { rows } = await db.query('SELECT id, title, price FROM notes');
// [{ ID: 1, TITLE: 'Hello WASM', PRICE: '19.950000' }]

// Reactive live query — auto-installs table triggers and re-runs on commit:
const sub = await db.live('SELECT * FROM notes ORDER BY id', (nextRows) => {
  console.log('Updated notes:', nextRows);
});
await sub.unsubscribe();
```

---

## Engineering & Verification

Porting a 30-year C++ relational engine to 32-bit WebAssembly meant tracking down runtime invariants that compiled cleanly and failed silently — from 32-bit `MemHeader` pool alignment (`SIZEOF_VOID_P`) to Emscripten duplicate-`mmap` event wakeups and embedded ICU `UNICODE_CI_AI` collations (read the full story in [docs/porting.md](./docs/porting.md)).

Every release is verified in CI by:
- **61 Vitest suites** against both Firebird 6.0 and Firebird 5.0 LTS WASM builds plus Firebird 3, 4, and 5 native servers,
- **198 Playwright browser tests** and **53 Simulator E2E scenarios** in Chromium (both with and without `COOP`/`COEP` isolation),
- **Automated bundle, tarball, API-surface, benchmark, and post-publish npm provenance smoke gates** (`check-publish.mjs`, `check-api-surface.mjs`, `verify-npm`).

Firebird is licensed under the IPL/IDPL; `electric-firebird` is **Apache-2.0**. Issues and PRs welcome at [github.com/mariuz/electric-firebird](https://github.com/mariuz/electric-firebird).
