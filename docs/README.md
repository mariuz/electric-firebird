# electric-firebird Documentation

**electric-firebird** (`firebird-wasm`) runs the [Firebird](https://firebirdsql.org) SQL database engine in **WebAssembly** (browsers, Web Workers, Edge runtimes, and Node.js) and natively in Node.js — with an async TypeScript API inspired by [PGlite](https://pglite.dev).

**[Live SQL Console (ST) ↗](https://mariuz.github.io/electric-firebird/)** · **[Live SQL Console (MT / SharedArrayBuffer) ↗](https://mariuz.github.io/electric-firebird/multithreaded/)** · **[Replication Simulator ↗](https://mariuz.github.io/electric-firebird/replication.html)** · **[TypeScript API Reference ↗](https://mariuz.github.io/electric-firebird/api/)**

---

## Start Here

| Guide | What You'll Learn |
|-------|-------------------|
| [Installation](./installation.md) | Choosing between `npm i firebird-wasm`, `firebird-wasm-engine-mt`, and `--omit=optional` |
| [Integration Guide](./integration.md) | Web Workers, CDN vs self-hosted WASM, Vite/Webpack/Next.js, exact types, transactions & troubleshooting |
| [Runnable Examples](../examples/README.md) | Copy-pasteable Node/WASM scripts, browser bundler apps, and full-stack ElectricSQL sync |

## Core Guides

| Guide | What You'll Learn |
|-------|-------------------|
| [Browser Storage, Encryption & Snapshots](./browser.md) | `opfs://` vs `idb://` vs `memory://`, AES-256-GCM encryption at rest, snapshots, branching & multi-tab sharing |
| [Database Replication & Local-First Sync](./replication.md) | `syncDatabases()`, logical & native `"FBCHANGELOG\0"` replication, CRDTs, S3/R2 WAL PITR, and multi-node topologies |
| [Engine Builds: Single-Threaded vs Threaded](./builds.md) | When to stick with the zero-COOP/COEP default (`firebird-wasm-engine-st`) vs opting into pthreads (`firebird-wasm-engine-mt`) |

## API Reference & Performance

| Resource | Description |
|----------|-------------|
| [Searchable TypeScript API Reference ↗](https://mariuz.github.io/electric-firebird/api/) | Interactive HTML reference covering all 29 subpaths, stability badges, and `.d.ts` signatures |
| [Markdown API Reference](./api.md) | Narrative examples and type definitions for `openDatabase`, `FirebirdBrowser`, `FirebirdLite`, and subpath modules |
| [API Stability & Deprecation Policy](./api-stability.md) | **Stable** / **Beta** / **Experimental** subpath classification and CI `.d.ts` breaking-change rules |
| [Benchmarks & Bundle Footprint](./benchmarks.md) | Reproducible WASM SQL, columnar Arrow/Parquet, vector ANN, and tree-shaken bundle sizes |

## Architecture, Internals & Operations

| Document | Description |
|----------|-------------|
| [Architecture](./architecture.md) | How the 3 published packages, `FBR\x01` binary ABI, VFS storage layers, and Node driver fit together |
| [How Firebird Was Ported to WASM](./porting.md) | Engineering deep dive into 32-bit `wasm32` memory alignment, Emscripten `mmap` events, and embedded ICU collations |
| [Roadmap](./roadmap.md) | Milestone history (`M0`–`M40`) and PGlite capability comparison |
| [Contributing](./contributing.md) | Local development setup, shared `itWithEngine` test harness, and benchmarks |
| [Releasing](./releasing.md) | Automated GitHub Actions OIDC Trusted Publishing and post-publish verification |
| [Changelog](../CHANGELOG.md) | Release history |

---

## Published npm Packages

| Package | Role |
|---------|------|
| [`firebird-wasm`](../packages/firebird-wasm) | Core TypeScript/JS library (`~1.9 MB` packed dual ESM + CJS across 29 subpaths) |
| [`firebird-wasm-engine-st`](../packages/firebird-wasm-engine-st) | Default single-threaded WASM engine (`optionalDependencies` — works everywhere without COOP/COEP) |
| [`firebird-wasm-engine-mt`](../packages/firebird-wasm-engine-mt) | Optional multi-threaded (`-pthread` / `SharedArrayBuffer`) WASM engine |
