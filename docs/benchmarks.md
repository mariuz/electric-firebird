# Benchmarks & Footprint Report

Every number in this document is produced by [`packages/firebird-wasm/scripts/run-benchmarks.mjs`](../packages/firebird-wasm/scripts/run-benchmarks.mjs) and [`packages/firebird-wasm/bench/decode-bench.js`](../packages/firebird-wasm/bench/decode-bench.js) against the real compiled Firebird WebAssembly engine (`firebird-embedded-st.wasm`).

Reproduce on your own machine:

```bash
npm run build -w packages/firebird-wasm
npm run bench:report -w packages/firebird-wasm
npm run bench -w packages/firebird-wasm
```

---

## 1. Test Environment

| Property | Value |
|----------|-------|
| **Engine** | Firebird 5.0 WebAssembly (`firebird-embedded-st.wasm`, single-threaded non-COOP/COEP build) |
| **Runtime** | Node.js `v24.14.1` (V8 WebAssembly baseline + Liftoff/TurboFan) |
| **CPU** | Intel(R) Core(TM) i7-9700K CPU @ 3.60GHz |
| **Platform** | win32 x64 (8 logical cores) |

---

## 2. Download Footprint & Tree-Shaking

### Compiled WebAssembly Engine (`dist/wasm/`)

A browser or Worker downloads **one** of the two `.wasm` builds (`firebird-embedded-st.wasm` by default; `firebird-embedded.wasm` only on COOP/COEP cross-origin isolated pages):

| Artifact | Raw | Gzip (`-9`) | Brotli (`-11`) | Notes |
|----------|----:|------------:|---------------:|-------|
| `firebird-embedded-st.wasm` | 9.86 MB | **3.35 MB** | **2.30 MB** | Includes embedded ICU `UNICODE_CI_AI` root collation |
| `firebird-embedded.wasm` | 9.92 MB | **3.37 MB** | **2.31 MB** | Includes embedded ICU `UNICODE_CI_AI` root collation |

### JavaScript ESM Bundle Sizes (`esbuild --bundle --minify`)

Because `firebird-wasm` ships native ESM (`dist/esm/`) with `"sideEffects"` declarations, bundlers eliminate unused lakehouse, ORM, GraphQL, and sync modules automatically:

| Consumer Entrypoint | Minified | Gzip (`-9`) | Brotli (`-11`) | Budget (Gzip) |
|---------------------|---------:|------------:|---------------:|--------------:|
| DirectTransport low-level WASM driver | 55.2 KB | **18.0 KB** | **16.1 KB** | 24.0 KB |
| Vector HNSW + HALFVEC subpath | 15.7 KB | **5.4 KB** | **4.9 KB** | 12.0 KB |
| Parquet PAR1 reader/writer subpath | 14.4 KB | **4.7 KB** | **4.3 KB** | 16.0 KB |
| openDatabase + FirebirdBrowser (shaken) | 432.0 KB | **128.3 KB** | **105.0 KB** | 145.0 KB |
| Full Browser Barrel (all M1–M38 features) | 1247.6 KB | **381.4 KB** | **299.4 KB** | 420.0 KB |

---

## 3. End-to-End WASM SQL, Columnar, Parquet & Vector Latency

| Workload | Median Latency | Throughput |
|----------|---------------:|-----------:|
| WASM module + first DB cold boot (`CREATE DATABASE` + `SELECT 1`) | **165.5 ms** | one-time per page/worker |
| Warm `memory://` `CREATE DATABASE` + `SELECT 1` + `close()` | **134.6 ms** | 7.4 db/s |
| `db.execBatch()` 1,000 rows (`INT`, `VARCHAR`, exact `NUMERIC(18,6)`) | **12.76 ms** | 78,361 rows/s |
| 100 prepared PK point lookups (`StmtHandle`, exact `NUMERIC(18,6)`) | **5.58 ms** | 17,930 q/s |
| 2,000-row indexed FK `JOIN` + `GROUP BY` + exact `SUM(NUMERIC(18,6))` | **4.02 ms** | 497,698 rows/s |
| 2,000-row full scan — object rows (`db.query()`) | **3.22 ms** | 620,925 rows/s |
| 2,000-row full scan — zero-copy columnar (`db.queryColumnar()`) | **3.01 ms** | 665,391 rows/s |
| 2,000-row Apache Arrow IPC V5 stream encode (`db.queryArrow()`) | **3.10 ms** | 644,818 rows/s |
| 2,000-row Apache Parquet `PAR1` encode (8 row groups) | **1.09 ms** | 1,841,451 rows/s |
| Parquet `PAR1` predicate-pushdown read (1/8 row groups scanned) | **0.19 ms** | 5168 scans/s |
| HNSW ANN `top-10` cosine search (`500 x 64d` `Float32Array`) | **0.036 ms** | 28,011 q/s |
| SIGMOD `RaBitQ` `32x` 1-bit + `HALFVEC` rescore `top-10` (`500 x 64d`) | **0.316 ms** | 3,161 q/s |

---

## 4. Architectural Comparison Across Embedded WASM Databases

| Capability | `firebird-wasm` (`0.30.0`) | `PGlite` (Postgres WASM) | `wa-sqlite` / SQLite WASM | `DuckDB-Wasm` |
|------------|----------------------------|--------------------------|---------------------------|---------------|
| **Compressed `.wasm` (Brotli)** | **~2.30 MB** | ~2.6–3.2 MB (+ extensions) | ~0.35–0.50 MB | ~8.5–11 MB |
| **Runs without COOP/COEP headers** | Yes (`firebird-embedded-st.wasm`) | Yes | Yes | Yes (eh/mvp build) |
| **Multi-threaded `-pthread` build** | Yes (`firebird-embedded.wasm`) | No (single-process mode) | No | Yes (coi build) |
| **Exact `NUMERIC(38,10)` / `DECFLOAT` / `INT128`** | Native hardware-exact decimal strings | `NUMERIC` | 64-bit IEEE float / text | `DECIMAL(38,s)` |
| **Stored procedures & triggers** | Native PSQL (`EXECUTE BLOCK`, triggers) + JS `IExternalEngine` UDRs | PL/pgSQL | Triggers + JS UDFs | Macros / UDFs |
| **Native `POST_EVENT` push notifications** | Built into Firebird engine + cross-tab `BroadcastChannel` | `LISTEN` / `NOTIFY` | Polling / hooks | No |
| **Columnar Arrow IPC + Parquet + Lakehouse** | Built-in `FBR\x01`, Arrow IPC V5, `PAR1`, Iceberg v2 & Delta Lake | Via extensions | External | Native columnar |
| **Built-in Local-First Sync** | Native `FBCHANGELOG\0`, Electric `/v1/shape`, Zero AST, Merkle Buckets, Replicache | ElectricSQL `pg_sync` | `crsqlite` / PowerSync | Read-only analytical |
