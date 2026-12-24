# Example apps

## Instant Single-Command Examples (No Docker Required)

Run any of these straight from the repository root after `npm run build -w packages/firebird-wasm`:

| Example | What it shows | Run command |
|---------|---------------|-------------|
| [`local-first-sync/`](./local-first-sync) | Bidirectional `syncDatabases()`, per-column `HLC` CRDT offline merges, and `Zero`-style query-driven AST sync with TTL eviction | `node examples/local-first-sync/index.mjs` |
| [`hybrid-rag-lakehouse/`](./hybrid-rag-lakehouse) | `32x` `RaBitQ` vector search + Okapi BM25 FTS, DuckDB-style `QUALIFY` SQL, and Apache Parquet `PAR1` predicate pushdown | `node examples/hybrid-rag-lakehouse/index.mjs` |
| [`pgwire-graphql-server/`](./pgwire-graphql-server) | Live PostgreSQL v3 `pgwire` TCP server (`psql` / DBeaver compatible) + `pg_graphql` Relay/CRUD HTTP server with `O(1)` batched FK joins | `node examples/pgwire-graphql-server/index.mjs --smoke` |

---

## Browser Bundler & Full-Stack Sync Examples

Two minimal browser apps, each built by its own bundler from the `firebird-wasm`
package, and each run by CI in Chromium twice: served with COOP/COEP, where
the page is cross-origin isolated and loads the threaded engine, and without,
where it loads the build without threads.

| | Bundler | Worker built by |
|---|---|---|
| [`vite/`](./vite) | Vite 8 (Rolldown) + `firebird-wasm/vite` | `import 'virtual:firebird-wasm/worker'` (zero `copy-engine` script) |
| [`webpack/`](./webpack) | webpack 5 | the same |

And a full-stack ElectricSQL sync app:

- [`electric/`](./electric): two lists of notes, each a table in the page's
  Firebird kept in step with a server, one Postgres through Electric and one
  a Firebird server through `firebird-wasm/electric-server`, with a Node
  server and a `docker-compose.yml` for the sources. Built with Vite. CI runs
  it against real containers.

```sh
npm run build -w packages/firebird-wasm          # the package, from the repository root
(cd examples/vite && npm install && npm run build)
(cd examples/webpack && npm install && npm run build)
(cd examples/electric && npm install && npm run build)   # its test needs the services: see electric/
cd e2e && npx playwright test --config playwright.examples.config.ts
```

`node examples/serve.mjs <dist> <port> [--isolated]` serves a build by hand.
