/**
 * Hybrid Vector + BM25 Search, Apache Parquet (PAR1) & Analytical SQL Example
 *
 * Run from repo root (or this folder):
 *   node examples/hybrid-rag-lakehouse/index.mjs
 */

import { executeAnalyticalSql, openDatabase } from 'firebird-wasm/browser';
import { createFtsIndex } from 'firebird-wasm/fts';
import { readParquet, writeParquet } from 'firebird-wasm/parquet';
import { createRaBitQIndex } from 'firebird-wasm/vector';

const db = await openDatabase('memory://rag-lakehouse');

await db.execute(`
  CREATE TABLE DOCS (
    ID INT NOT NULL PRIMARY KEY,
    CATEGORY VARCHAR(32) NOT NULL,
    TITLE VARCHAR(120) NOT NULL,
    BODY VARCHAR(500) NOT NULL,
    SCORE_BOOST NUMERIC(10, 4) NOT NULL
  )
`);

const corpus = [
  {
    id: 1,
    cat: 'storage',
    title: 'OPFS SyncAccessHandle VFS',
    body: 'Zero-copy 8KB page writes directly to Origin Private File System with AES-256-GCM.',
    boost: '1.2500',
    vec: [0.95, 0.1, 0.0, 0.0, 0.9, 0.1, 0.0, 0.0],
  },
  {
    id: 2,
    cat: 'sync',
    title: 'Electric Multi-Shape Barriers',
    body: 'Topologically sort foreign keys across shapes so parent and child rows commit atomically.',
    boost: '1.5000',
    vec: [0.05, 0.92, 0.1, 0.0, 0.0, 0.95, 0.05, 0.0],
  },
  {
    id: 3,
    cat: 'lakehouse',
    title: 'Apache Parquet & Zone Map Pruning',
    body: 'Columnar PAR1 row groups with min/max stats and Split-Block Bloom filters skip cold chunks.',
    boost: '1.7500',
    vec: [0.0, 0.08, 0.96, 0.1, 0.0, 0.05, 0.92, 0.1],
  },
];

for (const d of corpus) {
  await db.execute('INSERT INTO DOCS VALUES (?, ?, ?, ?, ?)', [
    d.id,
    d.cat,
    d.title,
    d.body,
    d.boost,
  ]);
}

// 1. 32x-compressed SIGMOD RaBitQ vector index + HALFVEC rescoring
const rabitq = await createRaBitQIndex(db, { name: 'idx_docs_rq', dimensions: 8 });
await rabitq.addBatch(
  corpus.map((d) => ({ id: d.id, vector: d.vec, metadata: { title: d.title } })),
);
const vecHits = await rabitq.search([0.0, 0.05, 0.98, 0.08, 0.0, 0.02, 0.95, 0.08], { k: 2 });
console.log('1. RaBitQ 32x Vector Search top hit:', vecHits[0]);

// 2. Okapi BM25 Full-Text Index (`firebird-wasm/fts`)
const fts = await createFtsIndex(db, {
  name: 'idx_docs_fts',
  table: 'DOCS',
  keyColumn: 'ID',
  columns: ['TITLE', 'BODY'],
});
const bm25Hits = await fts.search('foreign keys commit atomically', { limit: 2 });
console.log('2. BM25 Full-Text Search top hit:', bm25Hits[0]);

// 3. DuckDB-style `QUALIFY` analytical SQL compiled to Firebird 5.0
const topPerCategory = await executeAnalyticalSql(
  db,
  `SELECT ID, CATEGORY, TITLE, SCORE_BOOST
   FROM DOCS
   QUALIFY ROW_NUMBER() OVER (PARTITION BY CATEGORY ORDER BY SCORE_BOOST DESC) = 1
   ORDER BY ID`,
);
console.log('3. Analytical QUALIFY rows:', topPerCategory.rows);

// 4. Export to Apache Parquet (`PAR1`) and read back with predicate pushdown
const parquetBytes = await writeParquet(
  corpus.map((d) => ({ ID: d.id, CATEGORY: d.cat, TITLE: d.title })),
  { rowGroupSize: 1 },
);
const pushedDown = await readParquet(parquetBytes, {
  columns: ['ID', 'TITLE'],
  rowGroupFilter: { column: 'ID', op: '>=', value: 3 },
});
console.log(
  `4. Parquet PAR1 (${parquetBytes.byteLength} bytes) predicate-pushdown read:`,
  pushedDown.rows,
  `(rowGroupsRead=${pushedDown.rowGroupsRead}, rowGroupsSkipped=${pushedDown.rowGroupsSkipped})`,
);

await db.close();
