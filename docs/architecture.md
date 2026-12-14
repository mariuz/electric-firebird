# Architecture

`electric-firebird` is a TypeScript + C++/Emscripten monorepo publishing **three coordinated npm packages**:

1. **`firebird-wasm`** (`packages/firebird-wasm`) — Slim dual-ESM + CommonJS TypeScript core (`~1.9 MB` packed) exposing `openDatabase`, `FirebirdBrowser`, `FirebirdLite`, and 29 tree-shakeable subpaths.
2. **`firebird-wasm-engine-st`** (`packages/firebird-wasm-engine-st`) — Default single-threaded WebAssembly engine (`firebird-embedded-st.{js,wasm}`), installed automatically via `optionalDependencies`.
3. **`firebird-wasm-engine-mt`** (`packages/firebird-wasm-engine-mt`) — Opt-in multi-threaded (`-pthread` / `SharedArrayBuffer`) WebAssembly engine (`firebird-embedded.{js,wasm}`) for preemptive timeouts.

---

## High-Level Stack

```
┌──────────────────────────────────────────────────────────────────┐
│  Application Code & Tree-Shakeable Subpaths                      │
│  (React / Vue / Svelte / Solid / Kysely / Drizzle / Sync / AI)   │
├──────────────────────────────────────────────────────────────────┤
│  openDatabase(uri) — Unified Async FirebirdDatabase API          │
├──────────────────────────────┬───────────────────────────────────┤
│  FirebirdLite (Node.js)      │  FirebirdBrowser (WASM)           │
│  src/firebird.ts             │  src/browser/firebird-browser.ts  │
├──────────────────────────────┼───────────────────────────────────┤
│  node-firebird-driver-native │  DirectTransport / WorkerTransport│
│  (N-API C++ addon, optional) │  + FBR\x01 / FBP\x01 binary wire  │
├──────────────────────────────┼───────────────────────────────────┤
│  libfbclient.so / .dylib /   │  firebird-wasm-engine-st (or -mt) │
│  fbclient.dll                │  + OPFSVFS / IndexedDBVFS / MEMFS │
└──────────────────────────────┴───────────────────────────────────┘
```

---

## Backend 1 — WebAssembly Engine (`FirebirdBrowser`)

`FirebirdBrowser` runs the embedded Firebird engine inside a Web Worker, browser tab, Edge runtime, or Node.js process without any native libraries:

1. **Engine Resolution (`src/wasm-loader.ts`):** Resolves `firebird-wasm-engine-st` (or `firebird-wasm-engine-mt` when `threads: true`), falling back to local `dist/wasm/` during monorepo development or `cdnArtifacts()` when loaded from jsDelivr/unpkg.
2. **Binary Wire ABI (`wasm/fb_wasm_api.cpp` ↔ `src/browser/binary-result.ts`):**
   - Outgoing bound parameters are packed into binary `FBP\x01` / `FBP\x02` buffers (`encodeParams`, `encodeParamRows`).
   - Incoming result sets and streaming cursors arrive as compact little-endian `FBR\x01` buffers read directly off `HEAPU8` (zero `JSON.parse` overhead, native `BIGINT` / `DOUBLE` / `BOOLEAN` / binary `BLOB` slices, and lossless decimal strings).
   - JavaScript user-defined SQL functions and procedures (`db.registerFunction` / `db.registerProcedure`) execute synchronously inside Firebird SQL queries through a custom C++ `IExternalEngine` bridge (`ENGINE JS`).
   - Native changelog replication (`"FBCHANGELOG\0"`) hooks directly into `IAttachment::createReplicator`.
3. **Storage & Security (`src/browser/`):**
   - `OPFSVFS` (`opfs://`): Direct synchronous block I/O in a Web Worker via `FileSystemSyncAccessHandle`.
   - `IndexedDBVFS` (`idb://`): Stores 8 KiB Firebird pages individually and flushes only dirty pages per commit.
   - `MEMFS` (`memory://`): Ephemeral in-memory database.
   - Optional WebCrypto **AES-256-GCM** page encryption (`src/browser/page-crypto.ts`), Copy-on-Write snapshots, and multi-tab Web Lock / `BroadcastChannel` leader election.

---

## Backend 2 — Node.js Native Driver (`FirebirdLite`)

`FirebirdLite` (`src/firebird.ts`) wraps `node-firebird-driver-native` behind the same `query()`, `exec()`, `execute()`, `prepare()`, `queryStream()`, `transaction()`, and `introspect()` API:

- **Lazy connection & auto-create:** Connects on first query, creating the `.fdb` database file automatically if it does not yet exist.
- **Unified transaction isolation:** Maps `READ_COMMITTED` (`isc_tpb_read_committed` + `isc_tpb_rec_version`), `SNAPSHOT` (`isc_tpb_concurrency`), and `SNAPSHOT_TABLE_STABILITY` (`isc_tpb_consistency`) identically across both native and WASM backends.

---

## Repository Layout

```
electric-firebird/
├── docs/                             ← Guides, architecture, stability & roadmap
├── demo/                             ← SQL Console & 32-scenario Simulator (GitHub Pages)
├── examples/                         ← Node/WASM starters + Vite, Webpack & Electric apps
├── e2e/                              ← Playwright browser, demo & server E2E suites
├── packages/
│   ├── firebird-wasm/                ← Core TypeScript package (dual CJS dist/ + ESM dist/esm/)
│   │   ├── bench/                    ← Decode microbenchmarks & CI ratio guard
│   │   ├── scripts/                  ← ESM builder, API surface gate, size/bundle checks & benchmarks
│   │   ├── src/                      ← Modular TypeScript sources (every file < 1,000 lines)
│   │   └── wasm/                     ← Emscripten CMake build, C++ bridge & patches
│   ├── firebird-wasm-engine-st/      ← Single-threaded WASM engine package
│   └── firebird-wasm-engine-mt/      ← Multi-threaded WASM engine package
└── .github/workflows/                ← CI, E2E, WASM build + OIDC npm release & Pages deploy
```

---

## CI & Release Pipelines

| Workflow | Trigger | Role |
|----------|---------|------|
| `ci.yml` | push / PR | Dual CJS+ESM build, ESLint, `.d.ts` API stability check (`check:api`), Vitest unit tests, decode benchmark, Simulator E2E, and Firebird 3/4/5 native server matrix |
| `e2e.yml` | push / PR | Playwright browser and server-backed end-to-end suites |
| `build-wasm.yml` | push / PR / `v*` tag | Compiles Firebird 6.0 & 5.0 LTS to WASM, checks WASM/tarball budgets & benchmarks, runs real-WASM Playwright + starter examples, publishes all 3 npm packages via OIDC Trusted Publishing, and runs the post-publish `verify-npm` smoke test |
| `deploy-demo.yml` | after `Build WASM` on `main` | Deploys the SQL Console, Replication Simulator, and `/api/` TypeScript Reference to GitHub Pages |
