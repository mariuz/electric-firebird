# Local-First Sync, Per-Column HLC CRDTs & Zero AST Subscriptions

Demonstrates three core local-first capabilities in `firebird-wasm` with zero external servers:

1. **Bidirectional Replication (`syncDatabases`)** — Bootstraps schema and initial rows from `primary` to `replica` and keeps changes synchronized.
2. **Per-Column `HLC` `LWW` CRDTs (`createHlcColumnCrdt`)** — Concurrent offline edits to *disjoint* columns of the same row (`TITLE` vs `ASSIGNEE` + `PRIORITY`) converge cleanly without row-level conflicts.
3. **`Zero`-Style Query-Driven AST Sync (`createZeroQuerySync`)** — Hydrates rows matching dynamic AST queries and evicts expired subscriptions while preserving rows shared with active queries.

```bash
node examples/local-first-sync/index.mjs
```
