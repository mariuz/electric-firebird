# API Stability Tiers & Deprecation Policy

`firebird-wasm` exposes **30 tree-shakeable export subpaths** classified into three explicit stability tiers as the project prepares for `1.0`:

| Tier | Subpaths | SemVer & Compatibility Contract |
|------|----------|---------------------------------|
| **Stable** | 15 | Locked public signatures enforced in CI via `api-surface.snapshot.json`. No exported symbol may be removed or narrowed without a major version increment. |
| **Beta** | 11 | Production-tested subsystems whose options or edge signatures may still gain minor refinements; breaking changes follow the deprecation policy below. |
| **Experimental** | 4 | Adapters tracking fast-moving third-party ORM or sync protocols; signatures may evolve between minor `0.x` / `1.x` releases with release-note callouts. |

---

## Deprecation Policy

1. **Advance Notice**: Before any **Stable** or **Beta** symbol is removed or incompatibly changed, it is marked with a `@deprecated` TSDoc annotation naming its replacement and emits a one-time runtime deprecation warning for **at least one minor release**.
2. **Changelog Accounting**: Every release records newly deprecated APIs under a dedicated `### Deprecated` heading in [CHANGELOG.md](../CHANGELOG.md).
3. **Automated CI Gate**: `npm run check:api -w packages/firebird-wasm` (executed in `CI` and `prepublishOnly`) parses all generated TypeScript `.d.ts` entry points with the TypeScript Compiler API and fails the build if:
   - Any `package.json` export subpath lacks a registered stability tier;
   - Any **Stable** export is removed, changes symbol kind, or changes its type signature/member set relative to [`api-surface.snapshot.json`](../packages/firebird-wasm/api-surface.snapshot.json); or
   - Intentional additive exports on a **Stable** subpath have not yet been recorded via `npm run update:api -w packages/firebird-wasm`.

---

## Subpath Stability Matrix

| Subpath Import | Stability Tier | Exported Symbols | Purpose |
|----------------|----------------|------------------|---------|
| `firebird-wasm` | **Stable** | 1718 | Unified Node.js & WASM entry point (`openDatabase`, `FirebirdLite`, `FirebirdBrowser`, `FirebirdError`). |
| `firebird-wasm/browser` | **Stable** | 1761 | Browser/Worker WASM entry point (`FirebirdBrowser`, `DirectTransport`, `WorkerTransport`, `IndexedDBVFS`, `OPFSVFS`). |
| `firebird-wasm/browser/worker-entry` | **Stable** | 2 | Dedicated Web Worker engine runtime entry point (`serveEngine`). |
| `firebird-wasm/react` | **Stable** | 48 | React provider & reactive hooks (`FirebirdProvider`, `useLiveQuery`, `useTable`, `useOptimisticMutation`). |
| `firebird-wasm/vue` | **Stable** | 42 | Vue 3 plugin & reactive composables (`provideFirebird`, `useLiveQuery`, `useTable`). |
| `firebird-wasm/svelte` | **Stable** | 51 | Svelte 4/5 stores & rune-ready reactive queries (`setFirebirdContext`, `createLiveQuery`). |
| `firebird-wasm/solid` | **Stable** | 50 | SolidJS context & signal-backed reactive queries (`setFirebirdContext`, `createLiveQuery`). |
| `firebird-wasm/kysely` | **Stable** | 18 | Kysely SQL query-builder dialect & TypeScript schema codegen (`FirebirdDialect`, `generateKyselyTypes`). |
| `firebird-wasm/drizzle` | **Stable** | 70 | Drizzle ORM query builder & Firebird schema codegen (`drizzle`, `firebirdTable`, `generateDrizzleSchema`). |
| `firebird-wasm/electric` | **Stable** | 53 | ElectricSQL `/v1/shape` sync client, write queue, and atomic multi-shape barriers (`syncShapeToTable`, `createWriteQueue`). |
| `firebird-wasm/replication` | **Stable** | 352 | Logical (`FB_REPL_JOURNAL$`) & native `"FBCHANGELOG\0"` replication, `syncDatabases`, S3/R2 WAL PITR, and JWT RLS. |
| `firebird-wasm/columnar` | **Stable** | 29 | Zero-copy `FBR\x01` columnar decode, Apache Arrow IPC V5 codecs, and CSV/NDJSON stream converters. |
| `firebird-wasm/schema` | **Stable** | 13 | Standard Schema v1 (`Zod` / `Valibot` / `ArkType`) runtime SQL result validation & typed query helpers. |
| `firebird-wasm/cli` | **Stable** | 11 | Programmatic `npx firebird-wasm` CLI runner & replication server (`runCli`, `startCliReplicationServer`). |
| `firebird-wasm/vite` | **Stable** | 16 | Zero-copy Vite bundler plugin (`firebirdWasm`, `virtual:firebird-wasm/worker`) for automatic WASM & Worker asset serving. |
| `firebird-wasm/electric-server` | Beta | 26 | Firebird-backed ElectricSQL `/v1/shape` & `/v1/ingest` server (`createFirebirdShapeServer`, `createWasmShapeServer`). |
| `firebird-wasm/tanstack` | Beta | 21 | TanStack Query v5 reactive query options & event invalidation helpers. |
| `firebird-wasm/tanstack-db` | Beta | 13 | TanStack DB sync collections, differential live joins, and optimistic mutations. |
| `firebird-wasm/vector` | Beta | 156 | Dense, `HALFVEC`, `SPARSEVEC`, `ColBERT`, `PQ`, `BITVEC`, `RaBitQ`, `HNSW`, `DiskANN`, and `GraphRAG` search. |
| `firebird-wasm/fts` | Beta | 65 | Okapi BM25 full-text search, Porter stemmer UDRs, and Reciprocal Rank Fusion (`hybridSearch`). |
| `firebird-wasm/parquet` | Beta | 13 | Zero-dependency Apache Parquet (`PAR1`) columnar writer & predicate-pushdown reader (`writeParquet`, `readParquet`). |
| `firebird-wasm/pgwire` | Beta | 81 | PostgreSQL v3 wire-protocol server (`SCRAM-SHA-256`, TLS, `COPY`, `LISTEN`/`NOTIFY`, `pgoutput`, `createPgWirePooler`). |
| `firebird-wasm/repl` | Beta | 45 | `<firebird-repl>` Web Component SQL console with 7 interactive inspector tabs. |
| `firebird-wasm/prisma` | Beta | 12 | Prisma Driver Adapter (`PrismaFirebirdAdapter`) & Prisma schema introspection. |
| `firebird-wasm/knex` | Beta | 8 | Knex.js Firebird query-builder & schema-builder dialect (`createFirebirdKnexClient`). |
| `firebird-wasm/rxdb` | Beta | 21 | RxDB `RxStorage` plugin backed by embedded Firebird (`getRxStorageFirebird`). |
| `firebird-wasm/typeorm` | *Experimental* | 10 | TypeORM-compatible DataSource, Repository & decorator query runner over Firebird. |
| `firebird-wasm/sequelize` | *Experimental* | 10 | Sequelize-compatible Model & QueryInterface adapter over Firebird. |
| `firebird-wasm/mikro-orm` | *Experimental* | 8 | MikroORM Identity-Map `EntityManager` & `UnitOfWork` driver over Firebird. |
| `firebird-wasm/replicache` | *Experimental* | 14 | Replicache Push/Pull v1 sync adapter (`createFirebirdReplicacheAdapter`). |
