/**
 * m37-features.test.ts – End-to-End Real-WASM Integration Suite for M37:
 *   1. PowerSync-Style Parameterized Sync Buckets & `O(k log N)` Merkle Tree
 *      Anti-Entropy Reconciliation (`defineSyncBucket`, `createSyncBucketEngine`, `FB_SYNC_BUCKETS$`)
 *   2. `pg_roaringbitmap` Hybrid 32-bit Roaring Bitmaps (`Array` / `Bitmap` / RLE `Run`
 *      containers, SQL UDRs, `FB_ROARING_BITMAPS$`) & DuckDB-Style `ASOF JOIN` / `POSITIONAL JOIN`
 *   3. `postgresql_anonymizer` Role-Aware Dynamic Data Masking, Bijective Feistel `FPE`
 *      Tokenization & `(epsilon, delta)`-Differential Privacy (`FB_MASKING_POLICIES$`, `FB_PRIVACY_BUDGET$`)
 *   4. `pgvector` IEEE-754 `HALFVEC` (`float16`), Matryoshka (`MRL`) Funnel Search
 *      & `Vamana` Filtered-DiskANN Graph Index (`FB_DISKANN_INDEX$`)
 *   5. SQL/MED Foreign Data Wrappers (`CREATE SERVER`, `CREATE FOREIGN TABLE`, `FB_FDW_TABLES$`),
 *      `Knex.js` Dialect (`createFirebirdKnexClient`) & `< 1,000`-Line Modularity Invariant
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { openDatabase } from '../open-database';
import {
  createSyncBucketEngine,
  defineSyncBucket,
  fetchPersistedSyncBuckets,
} from '../sync-buckets';
import {
  createRoaringBitmap,
  createRoaringBitmapStore,
  deserializeRoaringBitmap,
  executeAsofJoin,
  executePositionalJoin,
  registerRoaringFunctions,
  rewriteAsofJoinSql,
} from '../roaring-asof';
import {
  PrivacyBudgetExhaustedError,
  createDataPrivacyEngine,
  fetchPersistedMaskingPolicies,
  fpeDetokenize,
  fpeTokenize,
} from '../data-privacy';
import {
  createDiskAnnIndex,
  createMatryoshkaIndex,
  decodeHalfVec,
  encodeHalfVec,
  fetchPersistedDiskAnnIndexes,
  formatHalfVec,
  halfVecCosineDistance,
  parseHalfVec,
} from '../vector';
import {
  createForeignDataWrapper,
  fetchPersistedForeignTables,
} from '../foreign-data-wrapper';
import { createMemoryObjectStoreAdapter } from '../replication/object-store-wal';
import { writeParquet } from '../parquet';
import {
  createFirebirdKnexClient,
  normalizeKnexQuery,
} from '../knex';

import { existsSync as wasmFileExists } from 'node:fs';
import { resolve as resolveWasmPath } from 'node:path';

// The engine's tests need the no-threads WASM build (packages/firebird-wasm/wasm/build.sh); without
// it, as in CI's unit-test job, they are skipped, as in m18–m20.
const HAS_ST_WASM = wasmFileExists(resolveWasmPath(__dirname, '../../dist/wasm/firebird-embedded-st.js'));

describe('M37: Merkle Sync Buckets, Roaring Bitmaps + ASOF JOIN, Dynamic Masking & DP, HALFVEC/DiskANN & SQL/MED FDW + Knex', () => {
  it('enforces strict < 1,000-line source modularity across every non-test .ts file in src/', () => {
    const srcDir = path.resolve(__dirname, '..');
    const violations: string[] = [];
    let fileCount = 0;

    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name !== '__tests__') walk(full);
        } else if (entry.name.endsWith('.ts')) {
          fileCount += 1;
          const lines = fs.readFileSync(full, 'utf8').split('\n').length;
          if (lines >= 1000) {
            violations.push(`${path.relative(srcDir, full)} (${lines} lines)`);
          }
        }
      }
    };

    walk(srcDir);
    expect(fileCount).toBeGreaterThanOrEqual(245);
    expect(violations).toEqual([]);
  });

  it.skipIf(!HAS_ST_WASM)('M37 Item 1: reconciles parameterized Sync Buckets via `O(k log N)` Merkle subtree pruning & recovers evicted buckets', async () => {
    const sourceDb = await openDatabase('memory://m37_bucket_src');
    const replicaDb = await openDatabase('memory://m37_bucket_rep');
    try {
      const ddl =
        'CREATE TABLE TASKS (ID INTEGER NOT NULL PRIMARY KEY, PROJECT_ID VARCHAR(32) NOT NULL, TITLE VARCHAR(80) NOT NULL)';
      await sourceDb.execute(ddl);
      await replicaDb.execute(ddl);

      // Populate 16 rows in project 'p_alpha' and 2 rows in 'p_beta' on both source & replica
      for (let i = 1; i <= 16; i++) {
        await sourceDb.execute('INSERT INTO TASKS VALUES (?, ?, ?)', [i, 'p_alpha', `Task ${i}`]);
        await replicaDb.execute('INSERT INTO TASKS VALUES (?, ?, ?)', [i, 'p_alpha', `Task ${i}`]);
      }
      await sourceDb.execute("INSERT INTO TASKS VALUES (101, 'p_beta', 'Beta 1')");

      const projectBucket = defineSyncBucket('project_tasks', {
        table: 'TASKS',
        primaryKey: 'ID',
        paramColumns: ['PROJECT_ID'],
      });

      const srcEngine = await createSyncBucketEngine(sourceDb, {
        definitions: [projectBucket],
        leafChunkSize: 4,
      });
      const repEngine = await createSyncBucketEngine(replicaDb, {
        definitions: [projectBucket],
        leafChunkSize: 4,
      });

      const srcInfo = await srcEngine.registerBucket('project_tasks', { PROJECT_ID: 'p_alpha' });
      await repEngine.registerBucket('project_tasks', { PROJECT_ID: 'p_alpha' });

      // 1. Identical buckets reconcile in O(1) root hash check (0 rows transferred!)
      const sync0 = await repEngine.reconcileWithSource(srcEngine, srcInfo.bucketId);
      expect(sync0.inSync).toBe(true);
      expect(sync0.upsertedRows).toBe(0);
      expect(sync0.prunedRowCount).toBe(16);

      // 2. Mutate ONLY row #15 on source and insert stale row #99 on replica -> Merkle prunes untouched subtrees!
      await sourceDb.execute("UPDATE TASKS SET TITLE = 'Updated Task 15' WHERE ID = 15");
      await replicaDb.execute("INSERT INTO TASKS VALUES (99, 'p_alpha', 'Orphan Local')");

      const sync1 = await repEngine.reconcileWithSource(srcEngine, srcInfo.bucketId);
      expect(sync1.inSync).toBe(true);
      expect(sync1.prunedSubtrees).toBeGreaterThanOrEqual(2);
      expect(sync1.upsertedRows).toBeLessThanOrEqual(4);
      expect(sync1.deletedRows).toBe(1);

      const row15 = await replicaDb.query<{ TITLE: string }>(
        'SELECT TITLE FROM TASKS WHERE ID = 15',
      );
      expect(row15.rows[0]?.TITLE).toBe('Updated Task 15');

      // 3. Mobile storage eviction + full Merkle re-hydration
      const ev = await repEngine.evictBucket(srcInfo.bucketId);
      expect(ev.evictedRows).toBe(16);
      const rehydrated = await repEngine.reconcileWithSource(srcEngine, srcInfo.bucketId);
      expect(rehydrated.inSync).toBe(true);
      expect(rehydrated.upsertedRows).toBe(16);

      const persisted = await fetchPersistedSyncBuckets(replicaDb);
      expect(persisted.length).toBe(1);
    } finally {
      await sourceDb.close();
      await replicaDb.close();
    }
  });

  it.skipIf(!HAS_ST_WASM)('M37 Item 2: compresses `Array` / `Bitmap` / RLE `Run` Roaring Bitmaps, runs SQL UDRs & executes `ASOF JOIN` (`LEFT JOIN LATERAL` + tolerance) and `POSITIONAL JOIN`', async () => {
    const db = await openDatabase('memory://m37_roaring_asof');
    try {
      // 1. RLE RunContainer compression on contiguous range [1000, 51000)
      const rbRun = createRoaringBitmap();
      rbRun.addRange(1000, 51000);
      expect(rbRun.cardinality()).toBe(50000);
      const runStats = rbRun.containerStats();
      expect(runStats.runChunks).toBe(1);
      expect(runStats.serializedBytes).toBeLessThan(64); // 50,000 ints in < 64 bytes!

      const roundTrip = deserializeRoaringBitmap(rbRun.serialize());
      expect(roundTrip.cardinality()).toBe(50000);
      expect(roundTrip.has(25000)).toBe(true);
      expect(roundTrip.has(999)).toBe(false);

      // 2. Bitwise AND / OR / XOR / ANDNOT & SQL UDRs
      const rbA = createRoaringBitmap([1, 2, 3, 10, 20]);
      const rbB = createRoaringBitmap([3, 10, 30, 40]);
      expect(Array.from(rbA.and(rbB).toArray())).toEqual([3, 10]);
      expect(Array.from(rbA.andNot(rbB).toArray())).toEqual([1, 2, 20]);
      expect(rbA.jaccardSimilarity(rbB)).toBeCloseTo(2 / 7, 5);

      const rbStore = await createRoaringBitmapStore(db);
      await rbStore.put('pro_users', rbA);
      await rbStore.put('active_today', rbB);
      await registerRoaringFunctions(db);

      const udrRes = await db.query<{ INTER_CNT: number; HAS_10: number }>(
        'SELECT RB_AND_CARDINALITY(?, ?) AS INTER_CNT, RB_CONTAINS(?, 10) AS HAS_10 FROM RDB$DATABASE',
        [rbA.toBase64(), rbB.toBase64(), rbA.toBase64()],
      );
      expect(udrRes.rows[0]).toEqual({ INTER_CNT: 2, HAS_10: 1 });

      // 3. DuckDB-style ASOF JOIN compiled to native Firebird 5.0 `LEFT JOIN LATERAL`!
      await db.execute('CREATE TABLE QUOTES (SYM VARCHAR(16), Q_TS INTEGER, BID DOUBLE PRECISION)');
      await db.execute('CREATE TABLE TRADES (TRADE_ID INTEGER NOT NULL PRIMARY KEY, SYM VARCHAR(16), T_TS INTEGER, QTY INTEGER)');
      await db.execute("INSERT INTO QUOTES VALUES ('AAPL', 100, 185.0)");
      await db.execute("INSERT INTO QUOTES VALUES ('AAPL', 105, 186.5)");
      await db.execute("INSERT INTO QUOTES VALUES ('AAPL', 120, 189.0)");
      await db.execute("INSERT INTO TRADES VALUES (1, 'AAPL', 103, 50)");
      await db.execute("INSERT INTO TRADES VALUES (2, 'AAPL', 112, 25)");

      const lateralSql = rewriteAsofJoinSql(
        'SELECT t.TRADE_ID, t.T_TS, q.BID FROM TRADES t LEFT ASOF JOIN QUOTES q ON t.SYM = q.SYM AND t.T_TS >= q.Q_TS ORDER BY t.TRADE_ID',
      );
      expect(lateralSql).toContain('LEFT JOIN LATERAL');
      const asofNative = await db.query<{ TRADE_ID: number; T_TS: number; BID: number }>(lateralSql);
      expect(asofNative.rows).toEqual([
        { TRADE_ID: 1, T_TS: 103, BID: 185 },
        { TRADE_ID: 2, T_TS: 112, BID: 186.5 },
      ]);

      // Tolerance-bounded ASOF JOIN (`tolerance: 5` rejects Trade #2's 7ms-old quote!)
      const tolRows = await executeAsofJoin(db, {
        leftSql: 'SELECT * FROM TRADES ORDER BY TRADE_ID',
        rightSql: 'SELECT * FROM QUOTES',
        onKey: 'SYM',
        leftTimeColumn: 'T_TS',
        rightTimeColumn: 'Q_TS',
        tolerance: 5,
      });
      expect(tolRows[0]?.BID).toBe(185);
      expect(tolRows[1]?.BID).toBeUndefined();

      // POSITIONAL JOIN
      const posRows = await executePositionalJoin(
        db,
        'SELECT TRADE_ID FROM TRADES ORDER BY TRADE_ID',
        'SELECT BID FROM QUOTES ORDER BY Q_TS',
      );
      expect(posRows.length).toBe(3);
      expect(posRows[0]).toEqual({ TRADE_ID: 1, BID: 185 });
      expect(posRows[2]).toEqual({ TRADE_ID: null, BID: 189 });
    } finally {
      await db.close();
    }
  });

  it.skipIf(!HAS_ST_WASM)('M37 Item 3: enforces role-aware Dynamic Data Masking, invertible Feistel `FPE` tokenization & `(epsilon, delta)`-Differential Privacy budgets', async () => {
    // 1. Bijective Format-Preserving Tokenization preserves dashes, @, case & exact length
    const ssn = '123-45-6789';
    const tokSsn = fpeTokenize(ssn, 'vault-secret-key', 'PATIENTS.SSN');
    expect(tokSsn).toMatch(/^\d{3}-\d{2}-\d{4}$/);
    expect(tokSsn).not.toBe(ssn);
    expect(fpeDetokenize(tokSsn, 'vault-secret-key', 'PATIENTS.SSN')).toBe(ssn);

    const db = await openDatabase('memory://m37_privacy');
    try {
      await db.execute(
        'CREATE TABLE PATIENTS (ID INTEGER NOT NULL PRIMARY KEY, EMAIL VARCHAR(80), SSN VARCHAR(16), BILL_USD INTEGER, DEPT VARCHAR(32))',
      );
      await db.execute("INSERT INTO PATIENTS VALUES (1, 'alice@clinic.org', '123-45-6789', 400, 'cardio')");
      await db.execute("INSERT INTO PATIENTS VALUES (2, 'bob@clinic.org', '987-65-4321', 600, 'neuro')");

      const privacy = await createDataPrivacyEngine(db, { tokenKey: 'hospital-fpe-key' });
      await privacy.addMaskingPolicy({
        name: 'mask_patient_email',
        table: 'PATIENTS',
        column: 'EMAIL',
        strategy: 'email',
        exemptRoles: ['doctor'],
      });
      await privacy.addMaskingPolicy({
        name: 'fpe_patient_ssn',
        table: 'PATIENTS',
        column: 'SSN',
        strategy: 'fpe',
        exemptRoles: ['doctor'],
      });

      // Analyst role sees masked email & FPE-tokenized SSN; base table remains untouched!
      const analystView = await privacy.queryMasked<{ EMAIL: string; SSN: string }>(
        'SELECT EMAIL, SSN FROM PATIENTS WHERE ID = 1',
        [],
        { role: 'analyst' },
      );
      expect(analystView.rows[0]?.EMAIL).toBe('a***@clinic.org');
      expect(analystView.rows[0]?.SSN).toMatch(/^\d{3}-\d{2}-\d{4}$/);
      expect(analystView.rows[0]?.SSN).not.toBe('123-45-6789');

      // Exempt `doctor` role sees full plaintext
      const doctorView = await privacy.queryMasked<{ EMAIL: string; SSN: string }>(
        'SELECT EMAIL, SSN FROM PATIENTS WHERE ID = 1',
        [],
        { role: 'doctor' },
      );
      expect(doctorView.rows[0]).toEqual({ EMAIL: 'alice@clinic.org', SSN: '123-45-6789' });

      // Differential Privacy budget ledger (`FB_PRIVACY_BUDGET$`)
      await privacy.setAnalystBudget('researcher_1', { maxEpsilon: 1.0 });
      const c1 = await privacy.dpCount({
        analystId: 'researcher_1',
        epsilon: 0.6,
        table: 'PATIENTS',
      });
      expect(c1.exactCount).toBe(2);
      expect(c1.remainingEpsilon).toBeCloseTo(0.4, 5);

      // Exceeding remaining 0.4 epsilon throws PrivacyBudgetExhaustedError!
      await expect(
        privacy.dpSum({
          analystId: 'researcher_1',
          epsilon: 0.5,
          table: 'PATIENTS',
          column: 'BILL_USD',
          lowerBound: 0,
          upperBound: 1000,
        }),
      ).rejects.toBeInstanceOf(PrivacyBudgetExhaustedError);

      const policies = await fetchPersistedMaskingPolicies(db);
      expect(policies.length).toBe(2);
    } finally {
      await db.close();
    }
  });

  it.skipIf(!HAS_ST_WASM)('M37 Item 4: encodes IEEE-754 `HALFVEC` (`float16`), runs Matryoshka (`MRL`) 2-pass funnel search & queries `Vamana` Filtered-DiskANN (`FB_DISKANN_INDEX$`)', async () => {
    // 1. IEEE-754 float16 HALFVEC round-trip & 2x compression
    const hv = parseHalfVec('[1.5, -0.25, 0, 42.5]');
    expect(hv.byteLength).toBe(8); // 4 dims * 2 bytes = 8 bytes (vs 16 bytes in float32)
    expect(formatHalfVec(hv)).toBe('[1.5,-0.25,0,42.5]');
    expect(Array.from(decodeHalfVec(encodeHalfVec([1, -2, 0.5])))).toEqual([1, -2, 0.5]);
    expect(halfVecCosineDistance(encodeHalfVec([1, 0]), encodeHalfVec([1, 0]))).toBeCloseTo(0, 5);

    // 2. Matryoshka 2-pass funnel search (shortlist on 4-d prefix, rerank on full 16-d)
    const mrl = createMatryoshkaIndex({ fullDims: 16, shortlistDims: 4 });
    mrl.upsert('doc_match', [1, 0, 0, 0, 0.9, 0.9, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    mrl.upsert('doc_decoy', [1, 0, 0, 0, -0.9, -0.9, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    mrl.upsert('doc_far', [0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);

    const mrlHits = mrl.search([1, 0, 0, 0, 0.9, 0.9, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], {
      k: 1,
      oversampleFactor: 2,
    });
    expect(mrlHits[0]?.id).toBe('doc_match');

    // 3. Vamana Filtered-DiskANN index with selective label filtering
    const db = await openDatabase('memory://m37_diskann');
    try {
      const diskAnn = await createDiskAnnIndex(db, {
        name: 'kb_vamana',
        dimensions: 4,
        maxDegree: 6,
        alpha: 1.2,
      });

      // Insert 10 'finance' vectors right at [1, 0, 0, 0] and 2 'legal' vectors slightly further
      for (let i = 0; i < 10; i++) {
        await diskAnn.upsert(`fin_${i}`, [1, i * 0.01, 0, 0], {
          tenant: 'acme',
          category: 'finance',
        });
      }
      await diskAnn.upsert('leg_best', [0.85, 0.2, 0, 0], {
        tenant: 'acme',
        category: 'legal',
      });
      await diskAnn.upsert('leg_other', [-1, 0, 0, 0], {
        tenant: 'acme',
        category: 'legal',
      });

      // Filtered-DiskANN finds `leg_best` cleanly despite 10 closer non-matching finance nodes!
      const filteredHits = diskAnn.search([1, 0, 0, 0], {
        k: 2,
        filter: { tenant: 'acme', category: 'legal' },
      });
      expect(filteredHits.length).toBe(2);
      expect(filteredHits[0]?.id).toBe('leg_best');

      const summaries = await fetchPersistedDiskAnnIndexes(db);
      expect(summaries[0]?.nodeCount).toBe(12);
    } finally {
      await db.close();
    }
  });

  it.skipIf(!HAS_ST_WASM)('M37 Item 5: executes SQL/MED Foreign Data Wrappers (`REST` & `PAR1` Parquet pushdown + local `JOIN`) and runs `Knex.js` QueryBuilder & SchemaBuilder', async () => {
    const db = await openDatabase('memory://m37_fdw_knex');
    try {
      const objStore = createMemoryObjectStoreAdapter();
      const parBytes = await writeParquet([
        { ORDER_ID: 10, CUSTOMER_ID: 1, TOTAL: 250 },
        { ORDER_ID: 11, CUSTOMER_ID: 2, TOTAL: 90 },
        { ORDER_ID: 12, CUSTOMER_ID: 1, TOTAL: 410 },
      ]);
      await objStore.putObject('lake/orders.parquet', parBytes);

      let lastRestUrl = '';
      const fdw = await createForeignDataWrapper(db, {
        objectStore: objStore,
        fetch: async (input) => {
          lastRestUrl = String(input);
          return new Response(
            JSON.stringify([
              { ID: 1, NAME: 'Ada Lovelace', TIER: 'vip' },
            ]),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        },
      });

      // SQL/MED `CREATE SERVER` & `CREATE FOREIGN TABLE` DDL!
      await fdw.executeDdl(
        "CREATE SERVER crm_api FOREIGN DATA WRAPPER rest_fdw OPTIONS (base_url 'https://crm.example.test')",
      );
      await fdw.executeDdl(
        "CREATE FOREIGN TABLE EXT_CUSTOMERS (ID INTEGER, NAME VARCHAR(80), TIER VARCHAR(24)) SERVER crm_api OPTIONS (endpoint '/customers')",
      );
      await fdw.executeDdl(
        'CREATE SERVER lake_s3 FOREIGN DATA WRAPPER parquet_fdw',
      );
      await fdw.executeDdl(
        "CREATE FOREIGN TABLE EXT_ORDERS (ORDER_ID INTEGER, CUSTOMER_ID INTEGER, TOTAL INTEGER) SERVER lake_s3 OPTIONS (path 'lake/orders.parquet')",
      );

      // Querying REST foreign table pushes down `tier=vip` into the HTTP URL!
      const crmRes = await fdw.query<{ ID: number; NAME: string }>(
        "SELECT ID, NAME FROM EXT_CUSTOMERS WHERE TIER = 'vip'",
      );
      expect(lastRestUrl).toContain('tier=vip');
      expect(crmRes.rows[0]?.NAME).toBe('Ada Lovelace');

      // Cross-source SQL JOIN between REST foreign table & Parquet foreign table with predicate pushdown!
      const joinRes = await fdw.query<{ NAME: string; ORDER_ID: number; TOTAL: number }>(
        'SELECT c.NAME, o.ORDER_ID, o.TOTAL FROM EXT_ORDERS o JOIN EXT_CUSTOMERS c ON c.ID = o.CUSTOMER_ID WHERE o.TOTAL >= 200 ORDER BY o.ORDER_ID',
      );
      expect(joinRes.rows).toEqual([
        { NAME: 'Ada Lovelace', ORDER_ID: 10, TOTAL: 250 },
        { NAME: 'Ada Lovelace', ORDER_ID: 12, TOTAL: 410 },
      ]);

      const fdwList = await fetchPersistedForeignTables(db);
      expect(fdwList.map((f) => f.tableName)).toEqual(['EXT_CUSTOMERS', 'EXT_ORDERS']);

      // Knex.js QueryBuilder, SchemaBuilder & transactions
      const normKnex = normalizeKnexQuery(
        'SELECT * FROM `USERS` WHERE `ROLE` = :role LIMIT 4 OFFSET 8',
        { role: 'editor' },
      );
      expect(normKnex.sql).toBe('SELECT * FROM "USERS" WHERE "ROLE" = ? ROWS 9 TO 12');
      expect(normKnex.params).toEqual(['editor']);

      const knex = createFirebirdKnexClient(db);
      await knex.schema.createTable('articles', (t) => {
        t.integer('id').primary();
        t.string('title', 120).notNullable();
        t.integer('views').defaultTo(0);
      });
      expect(await knex.schema.hasTable('articles')).toBe(true);

      await knex('articles').insert([
        { id: 1, title: 'Firebird WASM', views: 100 },
        { id: 2, title: 'SQL/MED FDW', views: 250 },
        { id: 3, title: 'Draft', views: 5 },
      ]);

      await expect(
        knex.transaction(async (trx) => {
          await trx('articles').where('id', 3).del();
          throw new Error('rollback-knex');
        }),
      ).rejects.toThrow('rollback-knex');

      // Row 3 survived rollback!
      const cnt = await knex('articles').count();
      expect(cnt[0]?.count).toBe(3);

      const top = await knex<{ id: number; title: string; views: number }>('articles')
        .select('id', 'title', 'views')
        .where('views', '>=', 100)
        .orderBy('views', 'desc')
        .limit(2);
      expect(top).toEqual([
        { id: 2, title: 'SQL/MED FDW', views: 250 },
        { id: 1, title: 'Firebird WASM', views: 100 },
      ]);
    } finally {
      await db.close();
    }
  });
});
