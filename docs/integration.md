# Integration Guide

A practical guide to adding `firebird-wasm` to a browser, Web Worker, bundler, or Node.js application.

- Want to try SQL in the browser first? **[Open the Live SQL Console](https://mariuz.github.io/electric-firebird/)**.
- Looking up a specific method or option? **[Search the TypeScript API Reference](https://mariuz.github.io/electric-firebird/api/)** or read [api.md](./api.md).

---

## 1. Pick a Storage URI

`openDatabase(uri)` and `new FirebirdBrowser(uri)` select the storage backend from the URI prefix:

| URI | Persistence | Needs a Worker? | Best For |
|-----|-------------|-----------------|----------|
| `'memory://app'` | None (cleared on `close()`) | No | Tests, scratch queries, ephemeral state |
| `'idb://app'` *(or `'app'`)* | Incremental changed-page IndexedDB | Recommended (keeps UI responsive) | General web apps across all browsers |
| `'opfs://app'` | Direct Origin Private File System block I/O | **Yes** (`SyncAccessHandle` is Worker-only) | Larger databases & write-heavy workloads without `persist()` copies |
| `'localhost:/path/app.fdb'` | Native Firebird server (`openDatabase` in Node) | n/a (Node.js) | Server-side Node.js services (`FirebirdLite`) |

---

## 2. Running in a Web Worker (Browser)

Running the WASM engine inside a dedicated Web Worker keeps long queries off the UI thread and unlocks `opfs://` direct file I/O.

### Option A — Vite Zero-Copy Plugin (`firebird-wasm/vite`, Recommended for Vite)

No `.wasm` files need to be copied into `public/`: `firebirdWasm()` serves `firebird-wasm-engine-{st,mt}` directly from `node_modules` during `vite dev` / `vite preview`, emits the engine assets during `vite build`, and provides `virtual:firebird-wasm/worker`:

```ts
// vite.config.ts
import { defineConfig } from 'vite';
import { firebirdWasm } from 'firebird-wasm/vite';

export default defineConfig({
  // Pass `{ crossOriginIsolation: true }` only if you want SharedArrayBuffer / pthreads
  plugins: [firebirdWasm()],
});
```

```ts
// src/engine-worker.ts
import 'virtual:firebird-wasm/worker';
```

```ts
// src/db.ts
import { FirebirdBrowser } from 'firebird-wasm/browser';

export const db = new FirebirdBrowser('opfs://notes', {
  worker: () => new Worker(new URL('./engine-worker.ts', import.meta.url)),
});
```

### Option B — Zero-Copy CDN Loading (Any Bundler or Static HTML)

No `.wasm` files need to be copied into your `public/` folder. `cdnArtifacts()` points at the exact matching version of `firebird-wasm-engine-st` on jsDelivr (or `{ cdn: 'unpkg' }`):

```js
// src/engine-worker.js
import { cdnArtifacts } from 'firebird-wasm/browser';

const { glueUrl, locateFile } = cdnArtifacts();
importScripts(glueUrl);
self.FIREBIRD_WORKER_OPTIONS = { locateFile };

await import('firebird-wasm/browser/worker-entry');
```

### Option C — Self-Hosted Static WASM Assets (`public/`, Webpack / Custom Servers)

Copy `firebird-embedded-st.js` and `firebird-embedded-st.wasm` from `node_modules/firebird-wasm-engine-st/wasm/` into your static `public/wasm/` directory (see [`examples/webpack/copy-engine.mjs`](../examples/webpack/copy-engine.mjs)):

```js
// src/engine-prelude.js
import { wasmGlueFile } from 'firebird-wasm/browser';

const base = new URL('/wasm/', self.location.href).href;
importScripts(base + wasmGlueFile());
self.FIREBIRD_WORKER_OPTIONS = { locateFile: (file) => base + file };
```

```js
// src/engine-worker.js
import './engine-prelude.js';
import 'firebird-wasm/browser/worker-entry';
```

---

## 3. Bundler Notes (Vite, Webpack, Next.js, esbuild)

Because `firebird-wasm` ships native ESM (`dist/esm/`) with `@vite-ignore` / `webpackIgnore` hints:

- **No manual `external` configuration is required** in Vite, Webpack 5, Rollup, Next.js, or esbuild when importing `firebird-wasm/browser` or any UI/ORM subpath.
- **No `COOP` / `COEP` headers are required** for the default single-threaded engine (`firebird-wasm-engine-st`). That means static hosts like **GitHub Pages, Cloudflare Pages, Vercel, and Netlify** work out of the box.
- **Next.js / SSR:** Keep browser database instances client-only (`'use client'`, `useEffect`, or `dynamic(..., { ssr: false })`).
- **Opt-in Multi-Threaded Engine (`firebird-wasm-engine-mt`):** Only needed if you specifically want preemptive statement/idle timeouts (`threads: true`). Because WebAssembly pthreads use `SharedArrayBuffer`, your server must send:
  ```http
  Cross-Origin-Opener-Policy: same-origin
  Cross-Origin-Embedder-Policy: require-corp
  ```
  See [builds.md](./builds.md) for the full single-threaded vs threaded comparison.

---

## 4. Parameters, Column Case & Exact Decimal Types

Always bind user values with `?` placeholders (or the `` sql`...` `` template tag):

```ts
import { sql } from 'firebird-wasm/browser';

await db.query('SELECT * FROM notes WHERE id = ?', [1]);
await db.query(sql`SELECT * FROM notes WHERE id = ${1}`);
```

> **Identifier casing:** Like standard SQL, Firebird folds unquoted column names to **UPPERCASE** (`SELECT title` returns `{ TITLE: '...' }`). Quote aliases (`SELECT title AS "title"`) if you want lowercase property keys.

### Type Mapping

JavaScript `number` (`IEEE-754` double) silently loses precision past `2^53 - 1` and cannot represent exact decimals. By default, `firebird-wasm` preserves exact numeric types as **strings**:

| Firebird Column Type | Default JS Type | Opt-In `types` Override |
|----------------------|-----------------|-------------------------|
| `SMALLINT`, `INTEGER`, safe `BIGINT` (`<= 2^53 - 1`) | `number` | `types: { bigint: true }` → always `bigint` |
| `BIGINT` beyond `±2^53`, `INT128` | `string` | `types: { bigint: true }` → `bigint` for `BIGINT` |
| `NUMERIC`, `DECIMAL`, `DECFLOAT` | `string` *(lossless)* | Custom `types.parsers` |
| `DATE`, `TIME`, `TIMESTAMP` | ISO-8601 `string` | `types: { dates: true }` → `Date` (1 ms UTC precision) |
| `BLOB SUB_TYPE TEXT`, `VARCHAR`, `CHAR` | `string` | — |
| `BLOB SUB_TYPE BINARY`, `VARBINARY` (`OCTETS`) | base64 `string` | `types: { binary: true }` → zero-copy `Uint8Array` |

```ts
const db = new FirebirdBrowser('opfs://app', {
  worker,
  types: { binary: true, bigint: true },
});
```

---

## 5. Transactions, Scripts & Multi-Tab Safety

### Transactions & Savepoints

```ts
await db.transaction(async (tx) => {
  await tx.exec('UPDATE accounts SET balance = balance - ? WHERE id = ?', [100, 1]);

  await tx.savepoint(async (sp) => {
    await sp.exec('INSERT INTO audit_log (msg) VALUES (?)', ['transfer']);
    // Throwing inside savepoint rolls back only to the savepoint
  });
});
```

### Multi-Statement SQL & PSQL Scripts

`db.exec()` splits multi-statement scripts cleanly — respecting strings, comments, `SET TERM`, and PSQL `BEGIN ... END` procedure/trigger bodies (even when `SET TERM` is omitted):

```ts
await db.exec(`
  CREATE TABLE counter (id INT NOT NULL PRIMARY KEY, n INT NOT NULL);
  CREATE PROCEDURE bump (p_id INT) AS
  BEGIN
    UPDATE OR INSERT INTO counter (id, n) VALUES (:p_id, 1) MATCHING (id);
  END;
`);
```

### Multiple Browser Tabs

By default (`multiTab: 'exclusive'`), a Web Lock prevents a second tab from corrupting an open database (`DatabaseLockedError`). Enable `multiTab: 'shared'` to elect one leader tab automatically and share queries + `live()` events across all open tabs over `BroadcastChannel`:

```ts
const db = new FirebirdBrowser('idb://notes', {
  multiTab: 'shared',
  worker: () => new Worker(new URL('./engine-worker.js', import.meta.url)),
});
```

---

## 6. UI Frameworks, ORMs, Sync & `<firebird-repl>`

- **React / Vue / Svelte / Solid:** `useLiveQuery(sql, params?)` (or `createLiveQuery`) re-renders automatically whenever referenced tables change:
  ```tsx
  import { FirebirdProvider, useLiveQuery } from 'firebird-wasm/react';

  const { rows, loading, error } = useLiveQuery('SELECT id, title FROM notes ORDER BY id');
  ```
- **ORMs & Query Builders:** Use `createKysely(db)` (`firebird-wasm/kysely`), `drizzle(db)` (`firebird-wasm/drizzle`), `createFirebirdPrismaAdapter(db)` (`firebird-wasm/prisma`), or `createFirebirdKnexClient(db)` (`firebird-wasm/knex`). Generate TypeScript types from a live schema with `npx firebird-wasm codegen <uri> --kysely` (or `--drizzle`).
- **Embeddable SQL Console (`<firebird-repl>`):**
  ```ts
  import { defineFirebirdRepl } from 'firebird-wasm/repl';

  defineFirebirdRepl();
  const repl = document.createElement('firebird-repl');
  repl.db = db;
  document.body.append(repl);
  ```
- **Sync & Replication:** Use `syncDatabases(primary, replica)` (`firebird-wasm/replication`) for Firebird-to-Firebird sync, or `syncShapeToTable(db, ...)` (`firebird-wasm/electric`) to stream tables from Postgres / ElectricSQL. See [replication.md](./replication.md) and [`examples/`](../examples/README.md).

---

## 7. Troubleshooting Quick Reference

| Symptom | Cause & Fix |
|---------|-------------|
| `TITLE` is `undefined` when reading `row.title` | Unquoted Firebird identifiers return uppercase (`row.TITLE`), or alias with `AS "title"`. |
| `"19.95" + 1` becomes `"19.951"` | `NUMERIC`/`DECIMAL` returns exact strings so currency math never rounds silently; parse with a decimal library or `Number(row.PRICE)`. |
| `DatabaseLockedError` in a second browser tab | Default `multiTab: 'exclusive'` protects storage; pass `multiTab: 'shared'` to share across tabs. |
| UI stutters during large imports | Move the database into a Web Worker (`worker: new Worker(...)`) and use `db.execBatch(sql, rows)`. |
| Threaded build throws `not cross-origin isolated` | Either serve `COOP`/`COEP` headers or switch to the default single-threaded build (`threads: false` / `'auto'`). |
