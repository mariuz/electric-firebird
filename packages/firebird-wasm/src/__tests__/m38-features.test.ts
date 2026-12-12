/**
 * m38-features.test.ts – End-to-End Real-WASM Integration Suite for M38:
 *   1. Rocicorp `Zero`-Style Query-Driven AST Sync & Hybrid Logical Clock (`HLC`)
 *      Per-Column `LWW` CRDTs (`createZeroQuerySync`, `createHlcColumnCrdt`,
 *      `FB_QUERY_SUBSCRIPTIONS$`, `FB_HLC_META$`)
 *   2. Columnar Min/Max Zone Maps, Parquet Split-Block Bloom Filters (`SBBF`),
 *      SQL:2016 `MATCH_RECOGNIZE` CEP & `GROUPING SETS` / `ROLLUP` / `CUBE`
 *      (`createZoneMapIndex`, `executeMatchRecognize`, `rewriteGroupingSetsSql`, `FB_ZONEMAP_INDEX$`)
 *   3. `DBOS`-Style Transactional Durable Workflows (`@step` Checkpointed Sagas) &
 *      Google `Zanzibar` / `OpenFGA` ReBAC Engine (`createDurableWorkflowEngine`,
 *      `createZanzibarEngine`, `FB_DBOS_WORKFLOWS$`, `FB_ZANZIBAR_TUPLES$`)
 *   4. `pgvector` Binary Quantization (`BITVEC`) + SIGMOD 2024 `RaBitQ` (`32x`
 *      Compression & Two-Stage Rescoring) & Louvain `GraphRAG` Community Search
 *      (`encodeBitVec`, `createRaBitQIndex`, `createGraphRagEngine`, `FB_RABITQ_INDEX$`, `FB_GRAPH_COMMUNITIES$`)
 *   5. `pg_graphql` Automatic GraphQL CRUD, Relay Connections, N+1-Free FK Batching &
 *      `@live` Subscriptions (`createGraphqlEngine`) + `Replicache` Pull/Push Adapter
 *      (`createFirebirdReplicacheAdapter`) & `< 1,000`-Line Source Modularity Guard
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { openDatabase } from '../open-database';
import {
  HybridLogicalClock,
  compareHlc,
  createHlcColumnCrdt,
  createZeroQuerySync,
} from '../zero-hlc-sync';
import {
  SplitBlockBloomFilter,
  createZoneMapIndex,
  executeMatchRecognize,
  rewriteGroupingSetsSql,
} from '../zonemap-cep';
import {
  createDurableWorkflowEngine,
  createZanzibarEngine,
  fetchPersistedWorkflows,
  fetchPersistedZanzibarTuples,
} from '../dbos-zanzibar';
import {
  bitVecHammingDistance,
  bitVecJaccardDistance,
  createGraphRagEngine,
  createRaBitQIndex,
  decodeBitVec,
  encodeBitVec,
  formatBitVec,
  parseBitVec,
} from '../vector/rabitq-graphrag';
import { createGraphqlEngine } from '../pg-graphql';
import { createFirebirdReplicacheAdapter } from '../replicache';

import { existsSync as wasmFileExists } from 'node:fs';
import { resolve as resolveWasmPath } from 'node:path';

// The engine's tests need the no-threads WASM build (packages/firebird-wasm/wasm/build.sh); without
// it, as in CI's unit-test job, they are skipped, as in m18–m37 (docs/contributing.md).
const HAS_ST_WASM = wasmFileExists(resolveWasmPath(__dirname, '../../dist/wasm/firebird-embedded-st.js'));

function collectNonTestTsFiles(dir: string, acc: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__tests__') continue;
      collectNonTestTsFiles(full, acc);
    } else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) {
      acc.push(full);
    }
  }
  return acc;
}

describe('M38: Zero AST Sync & HLC CRDTs, Zone Maps + MATCH_RECOGNIZE, DBOS Workflows & Zanzibar, BITVEC/RaBitQ + GraphRAG & pg_graphql + Replicache', () => {
  it('enforces strict < 1,000-line source modularity across every non-test .ts file in src/', () => {
    const srcRoot = path.resolve(__dirname, '..');
    const files = collectNonTestTsFiles(srcRoot);
    expect(files.length).toBeGreaterThan(60);
    const offenders: string[] = [];
    for (const file of files) {
      const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).length;
      if (lines >= 1000) {
        offenders.push(`${path.relative(srcRoot, file)} (${lines} lines)`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it.skipIf(!HAS_ST_WASM)('M38 Item 1: merges concurrent disjoint-column offline edits via HLC LWW CRDTs & garbage-collects unreferenced Zero AST query rows while retaining shared rows', async () => {
    const dbA = await openDatabase('memory://m38-zero-hlc-a');
    const dbB = await openDatabase('memory://m38-zero-hlc-b');
    try {
      const ddl =
        'CREATE TABLE ISSUES (ID INTEGER NOT NULL PRIMARY KEY, PROJECT VARCHAR(32), TITLE VARCHAR(120), ASSIGNEE VARCHAR(64), PRIORITY INTEGER)';
      await dbA.execute(ddl);
      await dbB.execute(ddl);

      await dbA.execute("INSERT INTO ISSUES VALUES (1, 'core', 'Initial Title', 'unassigned', 1)");
      await dbB.execute("INSERT INTO ISSUES VALUES (1, 'core', 'Initial Title', 'unassigned', 1)");

      let clockMsA = 1_700_000_000_000;
      let clockMsB = 1_700_000_000_005;
      const crdtA = await createHlcColumnCrdt(dbA, { nodeId: 'clientA', now: () => clockMsA++ });
      const crdtB = await createHlcColumnCrdt(dbB, { nodeId: 'clientB', now: () => clockMsB++ });

      // Offline concurrent edits to DISJOINT columns on Row #1:
      // Client A renames TITLE, while Client B assigns ASSIGNEE & bumps PRIORITY!
      const mutA = await crdtA.applyLocalPatch('ISSUES', 'ID', 1, {
        TITLE: 'Fix WASM OPFS Flush',
      });
      const mutB = await crdtB.applyLocalPatch('ISSUES', 'ID', 1, {
        ASSIGNEE: 'alice',
        PRIORITY: 5,
      });

      const resOnA = await crdtA.mergeRemoteMutation(mutB);
      const resOnB = await crdtB.mergeRemoteMutation(mutA);
      expect(resOnA.appliedColumns.sort()).toEqual(['ASSIGNEE', 'PRIORITY']);
      expect(resOnB.appliedColumns).toEqual(['TITLE']);

      const rowA = await dbA.query<{ TITLE: string; ASSIGNEE: string; PRIORITY: number }>(
        'SELECT TITLE, ASSIGNEE, PRIORITY FROM ISSUES WHERE ID = 1',
      );
      const rowB = await dbB.query<{ TITLE: string; ASSIGNEE: string; PRIORITY: number }>(
        'SELECT TITLE, ASSIGNEE, PRIORITY FROM ISSUES WHERE ID = 1',
      );
      expect(rowA.rows[0]).toEqual({
        TITLE: 'Fix WASM OPFS Flush',
        ASSIGNEE: 'alice',
        PRIORITY: 5,
      });
      expect(rowB.rows[0]).toEqual(rowA.rows[0]);

      // Verify causal HLC monotonicity across clock skew
      const standaloneHlc = new HybridLogicalClock({ nodeId: 'edge' });
      const s1 = standaloneHlc.now(5000);
      const s2 = standaloneHlc.receive(s1, 4900); // local wall clock lags behind remote
      expect(compareHlc(s2, s1)).toBeGreaterThan(0);

      // Zero-style Query-Driven AST Sync with reference-counted TTL eviction!
      const dbZero = await openDatabase('memory://m38-zero-subs');
      try {
        await dbZero.execute(ddl);
        const remoteCorpus = [
          { ID: 10, PROJECT: 'alpha', TITLE: 'Alpha Low', ASSIGNEE: 'bob', PRIORITY: 1 },
          { ID: 11, PROJECT: 'alpha', TITLE: 'Alpha Critical', ASSIGNEE: 'alice', PRIORITY: 5 },
          { ID: 12, PROJECT: 'beta', TITLE: 'Beta Critical', ASSIGNEE: 'alice', PRIORITY: 5 },
        ];

        const zero = await createZeroQuerySync(dbZero, { defaultTtlMs: 1_000 });
        const fetcher = async (compiled: { sql: string; params: unknown[] }) => {
          // Simulate upstream server filtering
          if (compiled.params.includes('alpha')) {
            return remoteCorpus.filter((r) => r.PROJECT === 'alpha');
          }
          return remoteCorpus.filter((r) => r.PRIORITY >= 5);
        };

        // Query 1: `PROJECT = 'alpha'` -> hydrates IDs 10 & 11
        const subAlpha = await zero.subscribeQuery(
          {
            table: 'ISSUES',
            pkColumn: 'ID',
            where: [{ column: 'PROJECT', op: '=', value: 'alpha' }],
            ttlMs: 500,
          },
          fetcher,
          { nowMs: 1_000 },
        );
        // Query 2: `PRIORITY >= 5` -> hydrates IDs 11 & 12 (ID 11 is shared with subAlpha!)
        const subCrit = await zero.subscribeQuery(
          {
            table: 'ISSUES',
            pkColumn: 'ID',
            where: [{ column: 'PRIORITY', op: '>=', value: 5 }],
            ttlMs: 5_000,
          },
          fetcher,
          { nowMs: 1_000 },
        );

        expect((await subAlpha.getRows()).length).toBe(2);
        expect((await subCrit.getRows()).length).toBe(2);

        // Unsubscribe `subAlpha` at t=1000 (expires at t=1500), then evict at t=2000:
        // Row #10 MUST be evicted, while Row #11 (shared with active `subCrit`) & Row #12 MUST remain!
        await subAlpha.unsubscribe(1_000);
        const evictReport = await zero.evictExpiredQueries(2_000);
        expect(evictReport.evictedSubscriptions).toBe(1);
        expect(evictReport.evictedRows).toBe(1);
        expect(evictReport.retainedSharedRows).toBe(1);

        const remaining = await dbZero.query<{ ID: number }>(
          'SELECT ID FROM ISSUES ORDER BY ID ASC',
        );
        expect(remaining.rows.map((r) => r.ID)).toEqual([11, 12]);
      } finally {
        await dbZero.close();
      }
    } finally {
      await dbA.close();
      await dbB.close();
    }
  });

  it.skipIf(!HAS_ST_WASM)('M38 Item 2: skips chunks via Min/Max Zone Maps + Split-Block Bloom Filters & runs SQL:2016 MATCH_RECOGNIZE CEP and GROUPING SETS / ROLLUP', async () => {
    const db = await openDatabase('memory://m38-zonemap-cep');
    try {
      await db.execute(
        'CREATE TABLE EVENTS_LOG (ID INTEGER NOT NULL PRIMARY KEY, TENANT VARCHAR(32), AMOUNT INTEGER, REGION VARCHAR(16))',
      );
      // Insert 40 rows across 4 chunks of 10 rows each
      for (let i = 1; i <= 40; i++) {
        const chunkIdx = Math.floor((i - 1) / 10);
        const tenant = `tenant_${chunkIdx}`;
        const region = chunkIdx < 2 ? 'EU' : 'US';
        await db.execute('INSERT INTO EVENTS_LOG VALUES (?, ?, ?, ?)', [
          i,
          tenant,
          i * 10,
          region,
        ]);
      }

      const zm = await createZoneMapIndex(db, {
        name: 'zm_events_log',
        tableName: 'EVENTS_LOG',
        pkColumn: 'ID',
        columns: ['TENANT', 'AMOUNT', 'REGION'],
        bloomColumns: ['TENANT'],
        chunkSize: 10,
      });

      // Equality on `TENANT = 'tenant_2'` + range `AMOUNT >= 250` should prune 3 of 4 chunks (75% skipped!)
      const prunedRes = await zm.queryPruned<{ ID: number; TENANT: string; AMOUNT: number }>([
        { column: 'TENANT', op: '=', value: 'tenant_2' },
        { column: 'AMOUNT', op: '>=', value: 250 },
      ]);
      expect(prunedRes.totalChunks).toBe(4);
      expect(prunedRes.scannedChunks).toBe(1);
      expect(prunedRes.skippedChunks).toBe(3);
      expect(prunedRes.prunedRatio).toBeCloseTo(0.75, 5);
      expect(prunedRes.rows.map((r) => r.ID)).toEqual([25, 26, 27, 28, 29, 30]);

      // Bloom filter negative lookup skips 100% of chunks without touching the base table!
      const standaloneBf = new SplitBlockBloomFilter(32, 10);
      standaloneBf.add('probe_hit');
      expect(SplitBlockBloomFilter.fromBytes(standaloneBf.toBytes()).mightContain('probe_hit')).toBe(true);
      const missRes = await zm.queryPruned([{ column: 'TENANT', op: '=', value: 'tenant_ghost' }]);
      expect(missRes.scannedChunks).toBe(0);
      expect(missRes.rows).toEqual([]);

      // SQL:2016 `MATCH_RECOGNIZE`: detect V-shaped stock dip-and-recovery (`START DOWN+ UP+`)
      await db.execute(
        'CREATE TABLE TICKS (SYM VARCHAR(12), TS INTEGER, PRICE INTEGER)',
      );
      const prices = [100, 95, 90, 94, 102, 101];
      for (let idx = 0; idx < prices.length; idx++) {
        await db.execute("INSERT INTO TICKS VALUES ('ACME', ?, ?)", [idx + 1, prices[idx]!]);
      }

      const vShapes = await executeMatchRecognize<{ SYM: string; TS: number; PRICE: number }, {
        startTs: number;
        bottomPrice: number;
        endPrice: number;
        dipSteps: number;
      }>(db, {
        sourceSql: 'SELECT SYM, TS, PRICE FROM TICKS',
        partitionBy: ['SYM'],
        orderBy: [{ column: 'TS', direction: 'ASC' }],
        pattern: 'START DOWN+ UP+',
        define: {
          START: () => true,
          DOWN: (row, { prev }) => prev !== undefined && row.PRICE < prev.PRICE,
          UP: (row, { prev }) => prev !== undefined && row.PRICE > prev.PRICE,
        },
        measures: ({ matchedByVar }) => {
          const downs = matchedByVar.DOWN ?? [];
          const ups = matchedByVar.UP ?? [];
          return {
            startTs: matchedByVar.START![0]!.TS,
            bottomPrice: downs[downs.length - 1]!.PRICE,
            endPrice: ups[ups.length - 1]!.PRICE,
            dipSteps: downs.length,
          };
        },
      });

      expect(vShapes).toEqual([
        {
          SYM: 'ACME',
          startTs: 1,
          bottomPrice: 90,
          endPrice: 102,
          dipSteps: 2,
        },
      ]);

      // `GROUP BY ROLLUP (REGION)` compiled to Firebird 5.0 `UNION ALL`
      const rollupSql = rewriteGroupingSetsSql(
        'SELECT REGION, SUM(AMOUNT) AS TOTAL_AMT FROM EVENTS_LOG GROUP BY ROLLUP (REGION)',
      );
      const rollupRes = await db.query<{ REGION: string | null; TOTAL_AMT: number }>(rollupSql);
      expect(rollupRes.rows.length).toBe(3); // EU, US, and NULL grand total
      const grandTotal = rollupRes.rows.find((r) => r.REGION === null);
      expect(Number(grandTotal?.TOTAL_AMT)).toBe(8200);
    } finally {
      await db.close();
    }
  });

  it.skipIf(!HAS_ST_WASM)('M38 Item 3: checkpoints crash-resilient DBOS workflows + LIFO compensating sagas & evaluates transitive Zanzibar ReBAC permissions', async () => {
    const db = await openDatabase('memory://m38-dbos-zanzibar');
    try {
      await db.execute('CREATE TABLE LEDGER (ACC_ID VARCHAR(32) NOT NULL PRIMARY KEY, BAL INTEGER)');
      await db.execute("INSERT INTO LEDGER VALUES ('alice', 500)");

      const wfEngine = await createDurableWorkflowEngine(db);
      let sideEffectCalls = 0;
      let shouldCrashOnStep2 = true;

      const runTransfer = () =>
        wfEngine.runWorkflow(
          { workflowId: 'wf-transfer-1', workflowName: 'bankTransfer' },
          async (ctx) => {
            const debited = await ctx.txStep('debitAlice', async (tx) => {
              sideEffectCalls += 1;
              await tx.execute!('UPDATE LEDGER SET BAL = BAL - 100 WHERE ACC_ID = ?', ['alice']);
              return { debitedAmount: 100 };
            });
            if (shouldCrashOnStep2) {
              throw new Error('Simulated crash before step 2');
            }
            const receipt = await ctx.step('mintReceipt', () => ({
              receiptId: 'rcpt_99',
              amount: debited.debitedAmount,
            }));
            return receipt;
          },
        );

      // Run 1 crashes after step 1 commits
      const crashed = await runTransfer();
      expect(crashed.status).toBe('FAILED');
      expect(sideEffectCalls).toBe(1);

      // Run 2 resumes `wf-transfer-1`: step 1 MUST replay from `FB_DBOS_STEPS$` without double-debiting!
      shouldCrashOnStep2 = false;
      const recovered = await runTransfer();
      expect(recovered.status).toBe('COMPLETED');
      expect(recovered.replayedSteps).toBe(1);
      expect(recovered.executedSteps).toBe(1);
      expect(sideEffectCalls).toBe(1); // Not 2!
      const balRes = await db.query<{ BAL: number }>("SELECT BAL FROM LEDGER WHERE ACC_ID = 'alice'");
      expect(balRes.rows[0]?.BAL).toBe(400);

      // Compensating Saga rollback (`compensateOnFailure: true`) in LIFO order
      const sagaLog: string[] = [];
      const sagaRes = await wfEngine.runWorkflow(
        {
          workflowId: 'wf-booking-saga',
          workflowName: 'travelSaga',
          compensateOnFailure: true,
        },
        async (ctx) => {
          await ctx.step('bookFlight', () => 'FL-101', {
            compensate: (flightId) => {
              sagaLog.push(`cancel:${flightId}`);
            },
          });
          await ctx.step('bookHotel', () => 'HT-202', {
            compensate: (hotelId) => {
              sagaLog.push(`cancel:${hotelId}`);
            },
          });
          throw new Error('Payment declined');
        },
      );
      expect(sagaRes.status).toBe('COMPENSATED');
      expect(sagaRes.compensatedSteps).toBe(2);
      expect(sagaLog).toEqual(['cancel:HT-202', 'cancel:FL-101']);

      const persistedWfs = await fetchPersistedWorkflows(db);
      expect(persistedWfs.length).toBe(2);

      // Google Zanzibar / OpenFGA ReBAC Engine (`FB_ZANZIBAR_TUPLES$`)
      const zanzibar = await createZanzibarEngine(db);
      await zanzibar.defineNamespace({
        typeName: 'folder',
        relations: {
          owner: {},
          viewer: { inheritsFrom: ['owner'] },
        },
      });
      await zanzibar.defineNamespace({
        typeName: 'doc',
        relations: {
          owner: {},
          editor: { inheritsFrom: ['owner'] },
          viewer: {
            inheritsFrom: ['editor'],
            tupleToUserset: [{ tupleset: 'parent', computedUserset: 'viewer' }],
          },
        },
      });

      await zanzibar.writeTuples([
        { object: 'team:eng', relation: 'member', user: 'user:alice' },
        { object: 'folder:specs', relation: 'owner', user: 'team:eng#member' },
        { object: 'doc:m38', relation: 'parent', user: 'folder:specs' },
        { object: 'doc:secret', relation: 'owner', user: 'user:root' },
      ]);

      // Transitive multi-hop resolution:
      // `user:alice` -> `team:eng#member` -> `folder:specs#owner` -> `folder:specs#viewer` -> `doc:m38#viewer`!
      const aliceCheck = await zanzibar.check({
        object: 'doc:m38',
        relation: 'viewer',
        user: 'user:alice',
      });
      expect(aliceCheck.allowed).toBe(true);
      expect(aliceCheck.resolutionPath.length).toBeGreaterThanOrEqual(3);

      const aliceSecret = await zanzibar.check({
        object: 'doc:secret',
        relation: 'viewer',
        user: 'user:alice',
      });
      expect(aliceSecret.allowed).toBe(false);

      const allowedDocs = await zanzibar.listAllowedObjects({
        user: 'user:alice',
        relation: 'viewer',
        objectType: 'doc',
      });
      expect(allowedDocs).toEqual(['doc:m38']);
      expect((await fetchPersistedZanzibarTuples(db)).length).toBe(4);
    } finally {
      await db.close();
    }
  });

  it.skipIf(!HAS_ST_WASM)('M38 Item 4: encodes 1-bit BITVECs, runs 32x-compressed SIGMOD RaBitQ search with rescoring & clusters Louvain GraphRAG communities', async () => {
    const db = await openDatabase('memory://m38-rabitq-graphrag');
    try {
      // 1. BITVEC codecs & Popcount Hamming / Jaccard distances
      const b1 = encodeBitVec([0.5, -0.2, 1.1, 0.8, -0.9, 0.3, -0.1, 0.4]);
      expect(formatBitVec(b1)).toBe('10110101');
      expect(decodeBitVec(b1).dimensions).toBe(8);
      const b2 = parseBitVec('10011101');
      expect(bitVecHammingDistance(b1, b2)).toBe(2);
      expect(bitVecJaccardDistance(b1, b2)).toBeCloseTo(1 - 4 / 6, 6);

      // 2. SIGMOD 2024 RaBitQ 32x-compressed index + HALFVEC rescoring
      const dims = 32;
      const rabitq = await createRaBitQIndex(db, {
        name: 'rq_docs',
        dimensions: dims,
        storeHalfVecForRescore: true,
      });
      expect(rabitq.compressionRatio).toBe(32);

      const makeClusterVec = (clusterIdx: number, jitter: number): number[] =>
        Array.from({ length: dims }, (_, d) =>
          Math.floor(d / 8) === clusterIdx ? 1.0 + jitter * ((d % 3) - 1) : 0.05 * ((d % 5) - 2),
        );

      await rabitq.addBatch([
        { id: 'c0_a', vector: makeClusterVec(0, 0.02), metadata: { topic: 'sync' } },
        { id: 'c1_a', vector: makeClusterVec(1, 0.02), metadata: { topic: 'olap' } },
        { id: 'c2_a', vector: makeClusterVec(2, 0.02), metadata: { topic: 'security' } },
        { id: 'c3_a', vector: makeClusterVec(3, 0.02), metadata: { topic: 'vectors' } },
      ]);

      const rqHits = await rabitq.search(makeClusterVec(2, 0.01), {
        k: 2,
        metric: 'cosine',
        oversampleFactor: 3,
      });
      expect(rqHits[0]?.id).toBe('c2_a');
      expect(rqHits[0]?.metadata?.topic).toBe('security');

      // 3. Louvain Modularity GraphRAG Community Clustering & Global/Local Search
      const graphRag = await createGraphRagEngine(db, { namespace: 'arch' });
      const communities = await graphRag.ingestGraph(
        [
          {
            id: 'hlc',
            label: 'Hybrid Logical Clock',
            description: 'Causal monotonic wall+logical timestamp for CRDT sync',
            embedding: [1, 0, 0, 0],
          },
          {
            id: 'zero',
            label: 'Zero AST Sync',
            description: 'Query-driven local-first subscription cache with HLC merge',
            embedding: [0.95, 0.05, 0, 0],
          },
          {
            id: 'parquet',
            label: 'Apache Parquet',
            description: 'Columnar lakehouse storage with Split-Block Bloom filters',
            embedding: [0, 0, 1, 0],
          },
          {
            id: 'zonemap',
            label: 'Zone Map Index',
            description: 'Min/max columnar data skipping over Parquet row groups',
            embedding: [0, 0, 0.95, 0.05],
          },
        ],
        [
          { source: 'zero', target: 'hlc', relation: 'ORDERS_MUTATIONS_WITH', weight: 5 },
          { source: 'zonemap', target: 'parquet', relation: 'PRUNES_CHUNKS_IN', weight: 5 },
        ],
      );

      expect(communities.length).toBe(2);
      expect(communities[0]!.modularityScore).toBeGreaterThan(0.2);

      const globalHits = await graphRag.globalSearch({
        text: 'columnar parquet bloom pruning',
        embedding: [0, 0, 1, 0],
      });
      expect(globalHits[0]?.community.memberIds).toContain('parquet');

      const localHits = await graphRag.localSearch({
        text: 'causal timestamp CRDT',
        embedding: [1, 0, 0, 0],
      });
      expect(localHits[0]?.entityId).toBe('hlc');
      expect(localHits[0]?.communitySummary).toContain('Zero AST Sync');
    } finally {
      await db.close();
    }
  });

  it.skipIf(!HAS_ST_WASM)('M38 Item 5: serves pg_graphql Relay Connections with O(1) batched FK joins + @live subscriptions & reconciles Replicache Push/Pull v1', async () => {
    const db = await openDatabase('memory://m38-graphql-replicache');
    try {
      await db.execute(
        'CREATE TABLE AUTHORS (ID INTEGER NOT NULL PRIMARY KEY, NAME VARCHAR(80) NOT NULL)',
      );
      await db.execute(
        'CREATE TABLE POSTS (ID INTEGER NOT NULL PRIMARY KEY, AUTHOR_ID INTEGER NOT NULL REFERENCES AUTHORS(ID), TITLE VARCHAR(120) NOT NULL)',
      );

      await db.execute("INSERT INTO AUTHORS VALUES (1, 'Ada Lovelace')");
      await db.execute("INSERT INTO AUTHORS VALUES (2, 'Alan Turing')");
      await db.execute("INSERT INTO POSTS VALUES (101, 1, 'Analytical Engine Notes')");
      await db.execute("INSERT INTO POSTS VALUES (102, 1, 'Bernoulli Numbers')");
      await db.execute("INSERT INTO POSTS VALUES (103, 2, 'Computable Numbers')");

      const gql = await createGraphqlEngine(db);
      const sdl = await gql.getSchemaSdl();
      expect(sdl).toContain('type AuthorsConnection');
      expect(sdl).toContain('postsCollection: PostsConnection!');

      // Query all authors + nested `postsCollection` — verify N+1 prevention (only 3 SQL queries total: COUNT + AUTHORS + 1 batched POSTS IN (...)!)
      const qRes = await gql.execute(`
        query {
          authorsCollection(first: 10) {
            totalCount
            pageInfo { hasNextPage endCursor }
            edges {
              node {
                id
                name
                postsCollection {
                  totalCount
                  edges { node { id title } }
                }
              }
            }
          }
        }
      `);
      expect(qRes.errors).toBeUndefined();
      expect(qRes.extensions?.sqlQueryCount).toBe(3);
      const conn = qRes.data?.authorsCollection as {
        totalCount: number;
        edges: Array<{ node: { postsCollection: { totalCount: number } } }>;
      };
      expect(conn.totalCount).toBe(2);
      expect(conn.edges[0]!.node.postsCollection.totalCount).toBe(2);

      // `@live` reactive subscription fires immediately and again when a GraphQL mutation inserts a post!
      const liveSnapshots: number[] = [];
      const sub = await gql.subscribeLive(
        `query @live { postsCollection { totalCount } }`,
        undefined,
        (next) => {
          const pc = next.data?.postsCollection as { totalCount: number };
          liveSnapshots.push(pc.totalCount);
        },
      );
      expect(liveSnapshots).toEqual([3]);

      const mutRes = await gql.execute(`
        mutation {
          insertIntoPostsCollection(objects: [{ id: 104, authorId: 2, title: "Imitation Game" }]) {
            affectedCount
            records { id title }
          }
        }
      `);
      expect(mutRes.errors).toBeUndefined();
      const insertedConn = mutRes.data?.insertIntoPostsCollection as { affectedCount: number };
      expect(insertedConn.affectedCount).toBe(1);
      expect(liveSnapshots).toEqual([3, 4]);
      sub.unsubscribe();

      // Replicache Pull/Push v1 Adapter (`firebird-wasm/replicache`)
      const rep = await createFirebirdReplicacheAdapter(db, {
        spaceId: 'workspace-1',
        mutators: {
          createTodo: async (tx, args: { id: string; text: string }) => {
            await tx.set(`todo/${args.id}`, { id: args.id, text: args.text, done: false });
          },
          removeTodo: async (tx, args: { id: string }) => {
            await tx.del(`todo/${args.id}`);
          },
        },
      });

      // Initial pull (`cookie: null`) returns `{ op: 'clear' }`
      const pull0 = await rep.handlePull({
        pullVersion: 1,
        clientGroupID: 'cg-1',
        cookie: null,
      });
      expect(pull0.cookie).toBe(0);
      expect(pull0.patch).toEqual([{ op: 'clear' }]);

      // Push mutations 1 & 2, plus duplicate replay of mutation 1 (must be skipped idempotently!)
      const push1 = await rep.handlePush({
        pushVersion: 1,
        clientGroupID: 'cg-1',
        mutations: [
          { id: 1, clientID: 'c-alpha', name: 'createTodo', args: { id: '1', text: 'Ship M38' } },
          { id: 1, clientID: 'c-alpha', name: 'createTodo', args: { id: '1', text: 'DUPLICATE' } },
          { id: 2, clientID: 'c-alpha', name: 'createTodo', args: { id: '2', text: 'Write tests' } },
        ],
      });
      expect(push1.appliedMutations).toBe(2);
      expect(push1.skippedMutations).toBe(1);

      const pull1 = await rep.handlePull({
        pullVersion: 1,
        clientGroupID: 'cg-1',
        cookie: pull0.cookie,
      });
      expect(pull1.lastMutationIDChanges).toEqual({ 'c-alpha': 2 });
      expect(pull1.patch).toEqual([
        { op: 'put', key: 'todo/1', value: { id: '1', text: 'Ship M38', done: false } },
        { op: 'put', key: 'todo/2', value: { id: '2', text: 'Write tests', done: false } },
      ]);

      // Delete `todo/2` and verify incremental `{ op: 'del' }` delta patch
      await rep.handlePush({
        pushVersion: 1,
        clientGroupID: 'cg-1',
        mutations: [{ id: 3, clientID: 'c-alpha', name: 'removeTodo', args: { id: '2' } }],
      });
      const pull2 = await rep.handlePull({
        pullVersion: 1,
        clientGroupID: 'cg-1',
        cookie: pull1.cookie,
      });
      expect(pull2.lastMutationIDChanges).toEqual({ 'c-alpha': 3 });
      expect(pull2.patch).toEqual([{ op: 'del', key: 'todo/2' }]);
    } finally {
      await db.close();
    }
  });
});
