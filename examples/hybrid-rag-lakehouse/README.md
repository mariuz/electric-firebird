# Hybrid RAG (`RaBitQ` + BM25), Apache Parquet (`PAR1`) & Analytical SQL

Demonstrates AI search and embedded lakehouse analytics in a single WASM database:

1. **SIGMOD `RaBitQ` `32x` Vector Search (`createRaBitQIndex`)** — 1-bit randomized orthogonal quantization with `HALFVEC` rescoring.
2. **Okapi BM25 Full-Text Search (`createFtsIndex`)** — Lexical ranking over `TITLE` and `BODY`.
3. **DuckDB-Style `QUALIFY` (`executeAnalyticalSql`)** — Window-function filtering compiled to Firebird 5.0 SQL with exact `NUMERIC(10, 4)` strings.
4. **Apache Parquet (`PAR1`) Predicate Pushdown (`writeParquet` / `readParquet`)** — Skips non-matching row groups via per-chunk `min`/`max` statistics.

```bash
node examples/hybrid-rag-lakehouse/index.mjs
```
