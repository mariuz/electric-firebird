# electric-firebird (`firebird-wasm`)

Run the real [Firebird](https://firebirdsql.org) SQL engine embedded in **WebAssembly** (browsers, Web Workers, Edge runtimes, and Node.js) or connected natively to a Firebird server — with an async TypeScript API inspired by [PGlite](https://pglite.dev).

**[SQL Console (Single-Threaded) →](https://mariuz.github.io/electric-firebird/)** · **[SQL Console (Multi-Threaded) →](https://mariuz.github.io/electric-firebird/multithreaded/)** · **[Replication Simulator →](https://mariuz.github.io/electric-firebird/replication.html)** · **[TypeScript API Reference →](https://mariuz.github.io/electric-firebird/api/)** · **[Documentation Hub →](./docs/README.md)**

---

## Installation

```bash
npm install firebird-wasm
```

| Use Case | Command | What Gets Installed |
|----------|---------|---------------------|
| **Default (Browser, Worker, or Node WASM)** | `npm install firebird-wasm` | Slim JS/TS core (`~1.9 MB`) + single-threaded WASM engine (`firebird-wasm-engine-st`, needs **no** COOP/COEP headers) |
| **Multi-threaded WASM (COOP/COEP timeouts)** | `npm install firebird-wasm firebird-wasm-engine-mt` | Adds the `-pthread` / `SharedArrayBuffer` engine for preemptive statement & idle timeouts |
| **Slim (CDN-loaded WASM or Node native only)** | `npm install firebird-wasm --omit=optional` | Core TypeScript/JS library only — zero `.wasm` binaries in `node_modules` |

---

## Quick Start

### 1. Embedded WASM (Browser, Web Worker, or Node.js)

`openDatabase(uri)` supports `'memory://name'`, `'idb://name'` (incremental IndexedDB), `'opfs://name'` (direct Origin Private File System I/O in a Worker), and `await using` automatic cleanup:

```ts
import { openDatabase, syncDatabases, isFirebirdError } from 'firebird-wasm/browser';

await using db = await openDatabase('opfs://notes');

await db.execute(`
  CREATE TABLE notes (
    id    INT NOT NULL PRIMARY KEY,
    title VARCHAR(200) NOT NULL,
    price NUMERIC(18, 6) NOT NULL
  )
`);
await db.execute('INSERT INTO notes VALUES (?, ?, ?)', [1, 'Ship 1.0', '19.950000']);

const { rows } = await db.query('SELECT id, title, price FROM notes');
// [{ ID: 1, TITLE: 'Ship 1.0', PRICE: '19.950000' }] — exact decimals stay lossless strings

// Reactive live query (auto-installs change triggers on referenced tables):
const live = await db.live('SELECT * FROM notes ORDER BY id', (updated) => {
  console.log('Notes changed:', updated);
});
await live.unsubscribe();
```

Sync two databases (across tabs, Workers, HTTP/SSE, WebSockets, or Node servers) in one line:

```ts
await using replica = await openDatabase('memory://replica');
await using sync = await syncDatabases(db, replica);
```

### 2. Reactive UI Frameworks (React, Vue 3, Svelte 5, SolidJS)

```tsx
import { FirebirdProvider, useLiveQuery } from 'firebird-wasm/react'; // or /vue, /svelte, /solid

function NotesList() {
  const { rows, loading } = useLiveQuery<{ ID: number; TITLE: string }>(
    'SELECT id, title FROM notes ORDER BY id',
  );
  if (loading) return <p>Loading…</p>;
  return <ul>{rows?.map((n) => <li key={n.ID}>{n.TITLE}</li>)}</ul>;
}
```

### 3. Node.js Native Server / Embedded (`FirebirdLite`)

Connect to a Firebird 3 / 4 / 5 server (or native `libfbclient` embedded file) with the exact same query & transaction API:

```ts
import { FirebirdLite } from 'firebird-wasm';

const db = new FirebirdLite('localhost:/var/lib/firebird/app.fdb', {
  username: 'SYSDBA',
  password: process.env.FIREBIRD_PASSWORD,
});

await db.transaction(async (tx) => {
  await tx.exec('UPDATE accounts SET balance = balance - ? WHERE id = ?', [50, 1]);
  await tx.exec('UPDATE accounts SET balance = balance + ? WHERE id = ?', [50, 2]);
});
await db.close();
```

---

## What's Included

Every capability ships as a tree-shakeable ESM + CommonJS module — bundlers only include what you import:

| Area | Highlights | Learn More |
|------|------------|------------|
| **SQL, PSQL & Exact Types** | Full Firebird SQL (`WITH RECURSIVE`, `LATERAL`, window functions, `RETURNING`), PSQL stored procedures & triggers, lossless `NUMERIC(38,10)` / `DECFLOAT` / `INT128`, `UNICODE_CI_AI` collations, prepared statements, nested savepoints, and JS UDRs (`db.registerFunction`). | [Integration Guide](./docs/integration.md) |
| **Storage, Encryption & Branching** | Incremental changed-page IndexedDB, zero-copy Worker OPFS, multi-tab sharing (`multiTab: 'shared'`), WebCrypto AES-256-GCM page & blind-index encryption, instant snapshots, and 3-way database branching (`createBranchManager`). | [Browser & Storage](./docs/browser.md) |
| **Local-First Sync & Replication** | Logical & native `"FBCHANGELOG\0"` replication (`syncDatabases`), ElectricSQL `/v1/shape` client & server, Zero-style query sync + per-column `HLC` CRDTs, PowerSync Merkle buckets, S3/R2 WAL point-in-time recovery, TanStack DB, RxDB, and Replicache. | [Replication Guide](./docs/replication.md) |
| **Columnar, Arrow & Lakehouses** | Zero-copy columnar queries (`db.queryColumnar`), Apache Arrow IPC V5 & Flight RPC, zero-dependency Apache Parquet (`firebird-wasm/parquet`), Apache Iceberg v2, Delta Lake, Zone Maps / Bloom filters, and DuckDB-style `PIVOT` / `QUALIFY` / `ASOF JOIN`. | [Benchmarks](./docs/benchmarks.md) |
| **Vector, Hybrid Search & AI** | Persistent `HNSW`, `DiskANN`, and `32x`-compressed `RaBitQ` vector indexes (`firebird-wasm/vector`), Okapi BM25 full-text search + RRF `hybridSearch` (`firebird-wasm/fts`), `GraphRAG`, bi-temporal agent memory, and a guarded MCP server. | [API Reference](./docs/api.md) |
| **Postgres Wire, GraphQL & Security** | Connect `psql` or DBeaver over PostgreSQL v3 `pgwire` (`firebird-wasm/pgwire`: `SCRAM-SHA-256`, TLS, `COPY`, `LISTEN`/`NOTIFY`, `pgoutput`), zero-config `pg_graphql` Relay CRUD, declarative SQL `RLS`, `Zanzibar` permissions, and dynamic data masking. | [API Reference](./docs/api.md) |
| **ORMs, UI Hooks, REPL & CLI** | Drivers for **Kysely**, **Drizzle**, **Prisma**, **Knex**, **TypeORM**, **Sequelize**, and **MikroORM**; hooks for **React**, **Vue**, **Svelte**, **Solid**, and **TanStack Query**; `<firebird-repl>` Web Component; and the `npx firebird-wasm` CLI. | [Examples](./examples/README.md) |

---

## Subpath Exports & Stability

All 29 subpaths ship dual ESM (`import`) + CommonJS (`require`) builds and `.d.ts` types. See [docs/api-stability.md](./docs/api-stability.md) for the SemVer contract and deprecation policy:

| Subpath | Stability | Purpose |
|---------|-----------|---------|
| `firebird-wasm` | **Stable** | Unified Node.js + WASM entry (`openDatabase`, `FirebirdLite`, `FirebirdBrowser`, `FirebirdError`) |
| `firebird-wasm/browser` | **Stable** | Browser/Worker WASM engine, `IndexedDBVFS`, `OPFSVFS`, `cdnArtifacts`, encryption & snapshots |
| `firebird-wasm/browser/worker-entry` | **Stable** | Dedicated Web Worker engine entry point |
| `firebird-wasm/react` · `/vue` · `/svelte` · `/solid` | **Stable** | Reactive UI hooks & stores (`useLiveQuery`, `useQuery`, `useTable`, `useOptimisticMutation`) |
| `firebird-wasm/kysely` · `/drizzle` | **Stable** | Type-safe SQL query builders & live schema codegen |
| `firebird-wasm/electric` · `/replication` | **Stable** | ElectricSQL `/v1/shape` client & Firebird peer/server replication (`syncDatabases`) |
| `firebird-wasm/columnar` · `/schema` · `/cli` | **Stable** | Columnar + Arrow IPC codec, Standard Schema (`Zod`/`Valibot`) validation & `npx firebird-wasm` CLI |
| `firebird-wasm/electric-server` · `/pgwire` · `/parquet` | Beta | Electric `/v1/shape` server, PostgreSQL v3 wire server, and Apache Parquet `PAR1` reader/writer |
| `firebird-wasm/vector` · `/fts` · `/repl` | Beta | Vector ANN indexes, BM25 full-text + hybrid search, and `<firebird-repl>` SQL console element |
| `firebird-wasm/tanstack` · `/tanstack-db` · `/rxdb` | Beta | TanStack Query, TanStack DB sync collections, and RxDB storage adapter |
| `firebird-wasm/prisma` · `/knex` | Beta | Prisma Driver Adapter and Knex.js dialect |
| `firebird-wasm/typeorm` · `/sequelize` · `/mikro-orm` · `/replicache` | *Experimental* | Additional ORM drivers and Replicache Push/Pull sync adapter |

---

## Runnable Examples

Try any example in [`examples/`](./examples/README.md):

- [`examples/local-first-sync`](./examples/local-first-sync) — Bidirectional `syncDatabases()`, offline per-column `HLC` CRDT merges, and Zero-style query sync (`node examples/local-first-sync/index.mjs`).
- [`examples/hybrid-rag-lakehouse`](./examples/hybrid-rag-lakehouse) — Hybrid vector + BM25 search, Parquet `PAR1` predicate pushdown, and `QUALIFY` analytics (`node examples/hybrid-rag-lakehouse/index.mjs`).
- [`examples/pgwire-graphql-server`](./examples/pgwire-graphql-server) — Live PostgreSQL `pgwire` TCP server + `pg_graphql` HTTP server over Firebird WASM (`node examples/pgwire-graphql-server/index.mjs`).
- [`examples/vite`](./examples/vite), [`examples/webpack`](./examples/webpack), and [`examples/electric`](./examples/electric) — Browser bundler setups and full-stack Postgres/Firebird ElectricSQL sync.

---

## Monorepo & Development

| Directory | Contents |
|-----------|----------|
| [`packages/firebird-wasm`](./packages/firebird-wasm) | Core TypeScript library (`~1.9 MB` packed dual ESM + CJS) |
| [`packages/firebird-wasm-engine-st`](./packages/firebird-wasm-engine-st) | Default single-threaded WASM engine package (`optionalDependencies`) |
| [`packages/firebird-wasm-engine-mt`](./packages/firebird-wasm-engine-mt) | Opt-in multi-threaded (`-pthread` / `SharedArrayBuffer`) WASM engine package |
| [`demo`](./demo) · [`examples`](./examples) · [`e2e`](./e2e) · [`docs`](./docs/README.md) | Live playground, starter apps, Playwright E2E suites, and guides |

```bash
npm install
npm run build -w packages/firebird-wasm
npm test -w packages/firebird-wasm
npm run check:api -w packages/firebird-wasm
```

See [docs/contributing.md](./docs/contributing.md) for local setup, WASM C++ compilation, and benchmarks. Licensed under **Apache-2.0**.
