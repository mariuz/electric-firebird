# firebird-wasm

Run the [Firebird](https://firebirdsql.org) SQL database engine embedded in **WebAssembly** (browsers, Web Workers, Edge runtimes, and Node.js) or natively in Node.js — with an async TypeScript API inspired by [PGlite](https://pglite.dev).

**[SQL Console Demo →](https://mariuz.github.io/electric-firebird/)** · **[Replication Simulator →](https://mariuz.github.io/electric-firebird/replication.html)** · **[TypeScript API Reference →](https://mariuz.github.io/electric-firebird/api/)** · **[Guides & Docs →](https://github.com/mariuz/electric-firebird/blob/main/docs/README.md)**

---

## Installation

```bash
npm install firebird-wasm
```

- **Works out of the box:** `firebird-wasm` automatically installs [`firebird-wasm-engine-st`](https://www.npmjs.com/package/firebird-wasm-engine-st) (the single-threaded WASM build that runs in every browser and Node.js with **no** `COOP`/`COEP` headers and **no** native build tools).
- **Opt-in multi-threaded WASM (`SharedArrayBuffer`):** `npm install firebird-wasm firebird-wasm-engine-mt` adds preemptive statement & idle timeouts for cross-origin isolated pages and Node.js.
- **Slim install (CDN-loaded WASM or Node native driver only):** `npm install firebird-wasm --omit=optional` skips downloading `.wasm` binaries (`~1.9 MB` packed).

---

## Quick Start

### Browser, Web Worker, or Node.js (WASM)

```ts
import { openDatabase, syncDatabases } from 'firebird-wasm/browser';

// 'memory://app' (ephemeral), 'idb://app' (IndexedDB), or 'opfs://app' (Worker OPFS)
await using db = await openDatabase('idb://notes');

await db.execute(`
  CREATE TABLE notes (
    id    INT NOT NULL PRIMARY KEY,
    title VARCHAR(200) NOT NULL,
    price NUMERIC(18, 6) NOT NULL
  )
`);
await db.execute('INSERT INTO notes VALUES (?, ?, ?)', [1, 'Hello Firebird', '19.950000']);

const { rows } = await db.query('SELECT id, title, price FROM notes');
console.log(rows); // [{ ID: 1, TITLE: 'Hello Firebird', PRICE: '19.950000' }]

// Auto-updating live query:
const sub = await db.live('SELECT * FROM notes ORDER BY id', (nextRows) => {
  console.log('Updated:', nextRows);
});
await sub.unsubscribe();
```

For dedicated Web Workers or CDN loading without copying `.wasm` files into your build output:

```ts
import { cdnArtifacts } from 'firebird-wasm/browser';

// Inside your Worker:
const { glueUrl, locateFile } = cdnArtifacts(); // version-pinned jsDelivr (or { cdn: 'unpkg' })
importScripts(glueUrl);
self.FIREBIRD_WORKER_OPTIONS = { locateFile };
```

### Node.js Native Server / Embedded (`FirebirdLite`)

When connecting to a Firebird 3 / 4 / 5 server (requires `libfbclient` on the host):

```ts
import { FirebirdLite } from 'firebird-wasm';

const db = new FirebirdLite('localhost:/var/lib/firebird/app.fdb', {
  username: 'SYSDBA',
  password: process.env.FIREBIRD_PASSWORD,
});

await db.transaction(async (tx) => {
  await tx.exec('INSERT INTO notes (id, title, price) VALUES (?, ?, ?)', [2, 'From Node', '9.500000']);
});
await db.close();
```

---

## Tree-Shakeable Subpaths

Every subpath ships dual ESM (`import`) and CommonJS (`require`) entry points with `.d.ts` declarations:

| Import | Stability | Description |
|--------|-----------|-------------|
| `firebird-wasm` | **Stable** | Unified Node.js + WASM entry (`openDatabase`, `FirebirdLite`, `FirebirdBrowser`, `FirebirdError`) |
| `firebird-wasm/browser` | **Stable** | Browser/Worker WASM driver, `IndexedDBVFS`, `OPFSVFS`, `cdnArtifacts`, AES-256-GCM encryption & branching |
| `firebird-wasm/browser/worker-entry` | **Stable** | Dedicated Web Worker runtime entry |
| `firebird-wasm/react` · `/vue` · `/svelte` · `/solid` | **Stable** | Reactive UI hooks & stores (`useLiveQuery`, `useQuery`, `useTable`, `useOptimisticMutation`) |
| `firebird-wasm/kysely` · `/drizzle` | **Stable** | Type-safe SQL builders & TypeScript schema codegen (`generateKyselyTypes`, `generateDrizzleSchema`) |
| `firebird-wasm/electric` · `/replication` | **Stable** | ElectricSQL `/v1/shape` sync client & Firebird logical/native replication (`syncDatabases`, S3 WAL PITR) |
| `firebird-wasm/columnar` · `/schema` · `/cli` | **Stable** | Columnar + Apache Arrow IPC V5 codec, Standard Schema (`Zod`/`Valibot`) validation & `npx firebird-wasm` CLI |
| `firebird-wasm/electric-server` · `/pgwire` · `/parquet` | Beta | Electric `/v1/shape` server, PostgreSQL v3 `pgwire` TCP server, and Apache Parquet `PAR1` reader/writer |
| `firebird-wasm/vector` · `/fts` · `/repl` | Beta | `HNSW`/`DiskANN`/`RaBitQ` vector search, BM25 + hybrid search, and `<firebird-repl>` SQL console element |
| `firebird-wasm/tanstack` · `/tanstack-db` · `/rxdb` | Beta | TanStack Query, TanStack DB collections, and RxDB storage adapter |
| `firebird-wasm/prisma` · `/knex` | Beta | Prisma Driver Adapter and Knex.js dialect |
| `firebird-wasm/typeorm` · `/sequelize` · `/mikro-orm` · `/replicache` | *Experimental* | TypeORM, Sequelize, MikroORM drivers & Replicache sync adapter |

---

## Documentation

- [Installation & Engine Packages](https://github.com/mariuz/electric-firebird/blob/main/docs/installation.md)
- [Integration Guide (Workers, Bundlers, Types & Pitfalls)](https://github.com/mariuz/electric-firebird/blob/main/docs/integration.md)
- [Browser Storage, OPFS, Encryption & Multi-Tab Sharing](https://github.com/mariuz/electric-firebird/blob/main/docs/browser.md)
- [Database Replication & Local-First Sync](https://github.com/mariuz/electric-firebird/blob/main/docs/replication.md)
- [TypeScript API Reference (Searchable HTML)](https://mariuz.github.io/electric-firebird/api/) · [API Stability Policy](https://github.com/mariuz/electric-firebird/blob/main/docs/api-stability.md)
- [Benchmarks & Bundle Footprint](https://github.com/mariuz/electric-firebird/blob/main/docs/benchmarks.md)

## License

Apache-2.0
