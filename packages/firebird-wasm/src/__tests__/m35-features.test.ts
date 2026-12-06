/**
 * m35-features.test.ts – End-to-End Real-WASM Integration Suite for M35:
 *   1. Electric Through-the-DB Write-Path Ingest Server & Idempotent Custom Mutators
 *      (`createElectricIngestServer`, `defineMutator`, `createIngestWriteSender`, `FB_MUTATION_LEDGER$`)
 *   2. Neon / Dolt-Style Copy-on-Write Database Branching & Three-Way Merge
 *      (`createCowPageStore`, `createBranchManager`, `FB_BRANCHES$` & CLI `branch`)
 *   3. PostgreSQL `pgwire` v3 `SCRAM-SHA-256` SASL Auth, `node:tls` `SSLRequest`,
 *      `CancelRequest` (`80877102`) & `PgBouncer`-Style Transaction Pooler (`createPgWirePooler`)
 *   4. `pgvector` `SPARSEVEC` (`SPLADE`), Multi-Vector `ColBERT` `MaxSim` Late Interaction
 *      & Subspace Product Quantization (`PQ`) (`FB_VECTOR_PQ$`)
 *   5. Probabilistic OLAP Sketches (`HyperLogLog`, `Count-Min Sketch`, `T-Digest` in `FB_SKETCHES$`),
 *      Sequelize Dialect (`createFirebirdSequelizeDialect`) & `< 1,000`-Line Modularity Invariant
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { openDatabase } from '../open-database';
import {
  WriteConflict,
  createElectricIngestServer,
  createIngestWriteSender,
  defineMutator,
  fetchPersistedMutationLedger,
} from '../electric-ingest';
import {
  createBranchManager,
  createCowPageStore,
  fetchPersistedBranches,
} from '../cow-branch';
import {
  PG_PROTOCOL_V3,
  createPgCancelRegistry,
  createPgWirePooler,
  createPgWireSession,
  createScramSha256ClientExchange,
  createScramVerifier,
  encodePgCancelRequest,
} from '../pgwire';
import {
  adcDistance,
  colbertMaxSim,
  createColbertLateInteractionIndex,
  createPqVectorIndex,
  createSparseVectorIndex,
  decodeMultiVectorBinary,
  decodeSparseVecBinary,
  encodeMultiVectorBinary,
  encodePqVector,
  encodeSparseVecBinary,
  fetchPersistedPqIndexes,
  formatSparseVec,
  parseSparseVec,
  trainPqCodebook,
} from '../vector';
import {
  createCountMinSketch,
  createHyperLogLog,
  createSketchStore,
  createTDigest,
  registerSketchFunctions,
} from '../olap-sketches';
import { createConnectionPool } from '../typeorm';
import {
  createFirebirdSequelizeDialect,
  normalizeSequelizeQuery,
} from '../sequelize';
import { runCli } from '../cli';

import { existsSync as wasmFileExists } from 'node:fs';
import { resolve as resolveWasmPath } from 'node:path';

// The engine's tests need the no-threads WASM build (packages/firebird-wasm/wasm/build.sh); without
// it, as in CI's unit-test job, they are skipped, as in m18–m20.
const HAS_ST_WASM = wasmFileExists(resolveWasmPath(__dirname, '../../dist/wasm/firebird-embedded-st.js'));

const textEnc = new TextEncoder();
const textDec = new TextDecoder();

function buildStartup(user = 'alice'): Uint8Array {
  const body = textEnc.encode(`user\0${user}\0database\0appdb\0\0`);
  const out = new Uint8Array(8 + body.byteLength);
  const dv = new DataView(out.buffer);
  dv.setInt32(0, 8 + body.byteLength, false);
  dv.setInt32(4, PG_PROTOCOL_V3, false);
  out.set(body, 8);
  return out;
}

function buildQueryMsg(sql: string): Uint8Array {
  const payload = textEnc.encode(`${sql}\0`);
  const out = new Uint8Array(5 + payload.byteLength);
  out[0] = 'Q'.charCodeAt(0);
  new DataView(out.buffer).setInt32(1, 4 + payload.byteLength, false);
  out.set(payload, 5);
  return out;
}

function parseFrames(buf: Uint8Array): Array<{ type: string; body: Uint8Array }> {
  const out: Array<{ type: string; body: Uint8Array }> = [];
  let off = 0;
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  while (off + 5 <= buf.byteLength) {
    const type = String.fromCharCode(buf[off]!);
    const len = dv.getInt32(off + 1, false);
    if (off + 1 + len > buf.byteLength) break;
    out.push({ type, body: buf.subarray(off + 5, off + 1 + len) });
    off += 1 + len;
  }
  return out;
}

describe('M35: Electric Write-Path Ingest, CoW Branching & 3-Way Merge, pgwire SCRAM-SHA-256 & Pooler, SPARSEVEC/ColBERT/PQ & OLAP Sketches', () => {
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
    expect(fileCount).toBeGreaterThanOrEqual(230);
    expect(violations).toEqual([]);
  });

  it.skipIf(!HAS_ST_WASM)('M35 Item 1: executes idempotent write-path batches, custom RPC mutators & optimistic `before`-image conflict checks', async () => {
    const db = await openDatabase('memory://m35_ingest');
    try {
      await db.execute(
        'CREATE TABLE ACCOUNTS (ID INTEGER NOT NULL PRIMARY KEY, OWNER VARCHAR(80), BALANCE INTEGER NOT NULL)',
      );

      const transferFunds = defineMutator<
        { fromId: number; toId: number; amount: number },
        { transferred: number }
      >('transferFunds', {
        validate: (raw) => {
          const r = raw as { fromId: number; toId: number; amount: number };
          if (!r || r.amount <= 0) throw new Error('Amount must be positive');
          return r;
        },
        authorize: (ctx) => ctx.claims.role === 'member',
        async execute(tx, args) {
          await tx.execute!('UPDATE ACCOUNTS SET BALANCE = BALANCE - ? WHERE ID = ?', [
            args.amount,
            args.fromId,
          ]);
          await tx.execute!('UPDATE ACCOUNTS SET BALANCE = BALANCE + ? WHERE ID = ?', [
            args.amount,
            args.toId,
          ]);
          return { transferred: args.amount };
        },
      });

      const ingestSrv = await createElectricIngestServer(db, {
        tables: ['ACCOUNTS'],
        mutators: [transferFunds],
        conflictCheck: 'before-snapshot',
      });

      // 1. Apply initial table inserts via HTTP POST /v1/ingest
      const req1 = new Request('http://local/v1/ingest', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          clientId: 'cli_1',
          claims: { role: 'member' },
          mutations: [
            {
              id: 1,
              table: 'ACCOUNTS',
              operation: 'insert',
              key: { ID: 1 },
              value: { OWNER: 'Alice', BALANCE: 500 },
            },
            {
              id: 2,
              table: 'ACCOUNTS',
              operation: 'insert',
              key: { ID: 2 },
              value: { OWNER: 'Bob', BALANCE: 200 },
            },
            {
              id: 3,
              mutator: 'transferFunds',
              args: { fromId: 1, toId: 2, amount: 125 },
            },
          ],
        }),
      });
      const res1 = await ingestSrv.fetch(req1);
      expect(res1.status).toBe(200);
      expect(res1.headers.get('electric-txid')).toBeTruthy();
      const body1 = await res1.json();
      expect(body1.appliedCount).toBe(3);
      expect(body1.deduplicatedCount).toBe(0);

      // 2. Retrying the exact same offline batch is 100% deduplicated via FB_MUTATION_LEDGER$
      const retryRes = await ingestSrv.ingest({
        clientId: 'cli_1',
        claims: { role: 'member' },
        mutations: [
          {
            id: 3,
            mutator: 'transferFunds',
            args: { fromId: 1, toId: 2, amount: 125 },
          },
        ],
      });
      expect(retryRes.appliedCount).toBe(0);
      expect(retryRes.deduplicatedCount).toBe(1);
      expect(retryRes.results[0]?.status).toBe('deduplicated');

      const balances = await db.query<{ ID: number; BALANCE: number }>(
        'SELECT ID, BALANCE FROM ACCOUNTS ORDER BY ID',
      );
      expect(balances.rows).toEqual([
        { ID: 1, BALANCE: 375 },
        { ID: 2, BALANCE: 325 },
      ]);

      // 3. `createIngestWriteSender` surfaces HTTP 409 as `WriteConflict` with authoritative `serverRow`
      const sender = createIngestWriteSender(ingestSrv, { clientId: 'cli_2' });
      let caughtConflict: WriteConflict | null = null;
      try {
        await sender({
          id: 99,
          table: 'ACCOUNTS',
          operation: 'update',
          key: { ID: 1 },
          value: { BALANCE: 999 },
          before: { BALANCE: 500 }, // stale! actual server balance is 375
        });
      } catch (err) {
        if (err instanceof WriteConflict) caughtConflict = err;
      }
      expect(caughtConflict).not.toBeNull();
      expect(caughtConflict?.server?.balance).toBe(375);

      const ledger = await fetchPersistedMutationLedger(db);
      expect(ledger.length).toBe(3);
    } finally {
      await db.close();
    }
  });

  it.skipIf(!HAS_ST_WASM)('M35 Item 2: forks Copy-on-Write (`CoW`) database branches, diffs divergent tables, performs column-level 3-way merge & runs CLI `branch`', async () => {
    // 1. Verify low-level CowPageStore O(1) page sharing
    const baseImg = new Uint8Array(4096 * 4);
    baseImg.fill(7);
    const cow = createCowPageStore({ pageSize: 4096, baseBytes: baseImg });
    cow.forkBranch('main', 'feat/fast');
    expect(cow.stats('feat/fast').dirtyPages).toBe(0);
    expect(cow.stats('feat/fast').sharedPages).toBe(4);
    expect(cow.stats('feat/fast').spaceSavingsRatio).toBe(1);

    const modifiedPage = new Uint8Array(4096);
    modifiedPage.fill(99);
    cow.writePage('feat/fast', 2, modifiedPage);
    expect(cow.stats('feat/fast').dirtyPages).toBe(1);
    expect(cow.stats('feat/fast').sharedPages).toBe(3);
    expect(cow.readPage('main', 2)[0]).toBe(7);
    expect(cow.readPage('feat/fast', 2)[0]).toBe(99);

    // 2. Database BranchManager 3-way non-overlapping & conflicting column merges
    const db = await openDatabase('memory://m35_branch');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-branch-cli-'));
    try {
      await db.execute(
        'CREATE TABLE PRODUCTS (ID INTEGER NOT NULL PRIMARY KEY, NAME VARCHAR(80), PRICE INTEGER, STOCK INTEGER)',
      );
      await db.execute('INSERT INTO PRODUCTS VALUES (1, ?, ?, ?)', ['Widget', 100, 50]);

      const mgr = await createBranchManager(db);
      await mgr.createBranch('feat/pricing');

      // On `main`, update STOCK = 40 (leaving PRICE = 100)
      await db.execute('UPDATE PRODUCTS SET STOCK = ? WHERE ID = ?', [40, 1]);
      await mgr.commitBranch('Reduce stock on main');

      // Switch to `feat/pricing` -> sees original STOCK = 50, updates PRICE = 125 & inserts ID = 2
      await mgr.checkoutBranch('feat/pricing');
      const onFeat = await db.query<{ PRICE: number; STOCK: number }>(
        'SELECT PRICE, STOCK FROM PRODUCTS WHERE ID = 1',
      );
      expect(onFeat.rows[0]).toEqual({ PRICE: 100, STOCK: 50 });

      await db.execute('UPDATE PRODUCTS SET PRICE = ? WHERE ID = ?', [125, 1]);
      await db.execute('INSERT INTO PRODUCTS VALUES (2, ?, ?, ?)', ['Gadget', 250, 15]);
      await mgr.commitBranch('Raise price & add Gadget');

      // Diff feat/pricing -> main
      const diff = await mgr.diffBranch('feat/pricing', 'main');
      expect(diff.hasChanges).toBe(true);
      expect(diff.totalChanges).toBe(2);

      // Checkout `main` and run 3-way merge of `feat/pricing` into `main`
      await mgr.checkoutBranch('main');
      const mergeRes = await mgr.mergeBranch('feat/pricing', 'main', { strategy: 'three-way' });
      expect(mergeRes.merged).toBe(true);
      expect(mergeRes.conflicts).toEqual([]);

      // Row 1 now has BOTH main's STOCK=40 AND feat/pricing's PRICE=125, plus Row 2!
      const mergedRows = await db.query<{ ID: number; PRICE: number; STOCK: number }>(
        'SELECT ID, PRICE, STOCK FROM PRODUCTS ORDER BY ID',
      );
      expect(mergedRows.rows).toEqual([
        { ID: 1, PRICE: 125, STOCK: 40 },
        { ID: 2, PRICE: 250, STOCK: 15 },
      ]);

      const persisted = await fetchPersistedBranches(db);
      expect(persisted.map((b) => b.name)).toEqual(['main', 'feat/pricing']);

      // CLI `branch` subcommand verification
      const dbFile = path.join(tmpDir, 'cli_branch.fdb');
      await runCli([
        'query',
        dbFile,
        'CREATE TABLE ITEMS (ID INTEGER NOT NULL PRIMARY KEY, VAL VARCHAR(40))',
      ]);
      await runCli(['query', dbFile, "INSERT INTO ITEMS VALUES (1, 'v1')"]);

      let outText = '';
      const codeCreate = await runCli(['branch', dbFile, 'create', 'dev'], {
        stdout: (t) => {
          outText += t;
        },
        stderr: (t) => {
          outText += t;
        },
      });
      expect(codeCreate).toBe(0);
      expect(outText).toContain('Created branch "dev"');
    } finally {
      await db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it.skipIf(!HAS_ST_WASM)('M35 Item 3: authenticates `pgwire` v3 via RFC 5802 `SCRAM-SHA-256`, handles `CancelRequest` & multiplexes via `createPgWirePooler`', async () => {
    const db = await openDatabase('memory://m35_pgwire_scram');
    try {
      await db.execute('CREATE TABLE NOTES (ID INTEGER NOT NULL PRIMARY KEY, BODY VARCHAR(80))');
      await db.execute("INSERT INTO NOTES VALUES (1, 'scram-verified')");

      // Store ONLY the PostgreSQL SCRAM verifier on the server (zero plaintext password stored!)
      const verifier = await createScramVerifier('S3cret#Pass!');
      const cancelRegistry = createPgCancelRegistry();

      const session = createPgWireSession(db, {
        backendPid: 7711,
        secretKey: 0x1234abcd,
        cancelRegistry,
        auth: {
          mode: 'scram-sha-256',
          username: 'alice',
          scramVerifier: verifier,
        },
      });

      // Step 1: Startup -> Server responds AuthenticationSASL (10) offering SCRAM-SHA-256
      const s1 = await session.feed(buildStartup('alice'));
      const f1 = parseFrames(s1.response);
      expect(f1[0]?.type).toBe('R');
      expect(new DataView(f1[0]!.body.buffer, f1[0]!.body.byteOffset, 4).getInt32(0, false)).toBe(
        10,
      );

      // Step 2: Client sends SASLInitialResponse -> Server responds AuthenticationSASLContinue (11)
      const clientScram = createScramSha256ClientExchange('alice', 'S3cret#Pass!');
      const s2 = await session.feed(clientScram.initialFrame);
      const f2 = parseFrames(s2.response);
      expect(f2[0]?.type).toBe('R');
      expect(new DataView(f2[0]!.body.buffer, f2[0]!.body.byteOffset, 4).getInt32(0, false)).toBe(
        11,
      );
      const serverFirst = textDec.decode(f2[0]!.body.subarray(4));

      // Step 3: Client computes proof & sends SASLResponse -> Server verifies & emits SASLFinal (12) + AuthOk (0) + ReadyForQuery ('Z')
      const fin = await clientScram.processServerFirst(serverFirst);
      const s3 = await session.feed(fin.responseFrame);
      const f3 = parseFrames(s3.response);
      expect(f3[0]?.type).toBe('R');
      expect(new DataView(f3[0]!.body.buffer, f3[0]!.body.byteOffset, 4).getInt32(0, false)).toBe(
        12,
      );
      const serverFinal = textDec.decode(f3[0]!.body.subarray(4));
      expect(fin.verifyServerFinal(serverFinal)).toBe(true);
      expect(session.authenticated).toBe(true);

      // Reject wrong password on a second session
      const badSession = createPgWireSession(db, {
        auth: { mode: 'scram-sha-256', username: 'alice', scramVerifier: verifier },
      });
      await badSession.feed(buildStartup('alice'));
      const badClient = createScramSha256ClientExchange('alice', 'WrongPassword');
      const bs2 = await badSession.feed(badClient.initialFrame);
      const bf2 = parseFrames(bs2.response);
      const badFin = await badClient.processServerFirst(textDec.decode(bf2[0]!.body.subarray(4)));
      const bs3 = await badSession.feed(badFin.responseFrame);
      expect(bs3.closed).toBe(true);
      expect(parseFrames(bs3.response)[0]?.type).toBe('E');

      // CancelRequest (80877102) marks the matching backendPid+secretKey session cancelled
      const cancelSession = createPgWireSession(db, { cancelRegistry });
      const cRes = await cancelSession.feed(encodePgCancelRequest(7711, 0x1234abcd));
      expect(cRes.closed).toBe(true);
      expect(session.cancelled).toBe(true);
      const errAfterCancel = await session.feed(buildQueryMsg('SELECT * FROM NOTES'));
      expect(parseFrames(errAfterCancel.response).some((f) => f.type === 'E')).toBe(true);

      // PgBouncer transaction pooler multiplexing 5 clients over a 2-connection pool
      const pool = await createConnectionPool(async () => db, { min: 1, max: 2 });
      const pooler = createPgWirePooler(pool, { poolMode: 'transaction' });
      const clients = Array.from({ length: 5 }, () => pooler.createClientSessionDb());
      const results = await Promise.all(
        clients.map((c) => c.query<{ BODY: string }>('SELECT BODY FROM NOTES WHERE ID = 1')),
      );
      expect(results.every((r) => r.rows[0]?.BODY === 'scram-verified')).toBe(true);
      expect(pooler.stats().pinnedBackends).toBe(0);
      expect(pooler.stats().totalRoutedQueries).toBe(5);
      await Promise.all(clients.map((c) => c.releaseClient()));
      await pool.drain();
      session.dispose();
    } finally {
      await db.close();
    }
  });

  it.skipIf(!HAS_ST_WASM)('M35 Item 4: indexes `pgvector` `SPARSEVEC`, scores multi-vector `ColBERT` `MaxSim` & compresses embeddings via Product Quantization (`FB_VECTOR_PQ$`)', async () => {
    // 1. SPARSEVEC codec + WAND inverted index
    const sv1 = parseSparseVec('{1:0.8, 10:1.5, 400:0.4}/1000');
    expect(formatSparseVec(sv1)).toBe('{1:0.8,10:1.5,400:0.4}/1000');
    const roundBin = decodeSparseVecBinary(encodeSparseVecBinary(sv1));
    expect(formatSparseVec(roundBin)).toBe('{1:0.8,10:1.5,400:0.4}/1000');

    const sparseIdx = createSparseVectorIndex();
    sparseIdx.upsert('doc_sql', '{2:1.2, 10:1.8}/1000');
    sparseIdx.upsert('doc_wasm', '{1:0.9, 50:2.1}/1000');
    const sHits = sparseIdx.search('{10:2.0, 2:0.5}/1000', { k: 2, metric: 'ip' });
    expect(sHits[0]?.id).toBe('doc_sql');
    expect(sHits[0]!.score).toBeCloseTo(4.2, 4);

    // 2. Multi-vector ColBERT MaxSim late interaction
    const colbert = createColbertLateInteractionIndex({ dimensions: 4 });
    colbert.upsert('d_firebird', [
      [1, 0, 0, 0],
      [0, 1, 0, 0],
    ]);
    colbert.upsert('d_unrelated', [
      [0, 0, 1, 0],
      [0, 0, 0, 1],
    ]);
    const mvBytes = encodeMultiVectorBinary([[1, 0, 0, 0], [0, 1, 0, 0]]);
    expect(decodeMultiVectorBinary(mvBytes).length).toBe(2);

    const cbHits = colbert.search(
      [
        [0.95, 0.05, 0, 0],
        [0.05, 0.95, 0, 0],
      ],
      { k: 1 },
    );
    expect(cbHits[0]?.id).toBe('d_firebird');
    expect(
      colbertMaxSim(
        [[1, 0, 0, 0]],
        [
          [1, 0, 0, 0],
          [0, 1, 0, 0],
        ],
      ),
    ).toBeCloseTo(1, 5);

    // 3. Subspace Product Quantization (PQ) in FB_VECTOR_PQ$
    const db = await openDatabase('memory://m35_pq');
    try {
      const training: number[][] = [];
      for (let i = 0; i < 24; i++) {
        const cluster = i < 12 ? 1 : -1;
        training.push(
          Array.from({ length: 16 }, (_, d) => cluster * (1 + ((i + d) % 3) * 0.05)),
        );
      }
      const codebook = trainPqCodebook(training, { subspaces: 4, centroidsPerSubspace: 4 });
      expect(codebook.compressionRatio).toBe(16); // 64 bytes -> 4 bytes = 16x compression
      const codePos = encodePqVector(codebook, Array(16).fill(1.05));
      const codeNeg = encodePqVector(codebook, Array(16).fill(-1.05));
      expect(adcDistance(codebook, Array(16).fill(1.05), codePos)).toBeLessThan(
        adcDistance(codebook, Array(16).fill(1.05), codeNeg),
      );

      const pqIdx = await createPqVectorIndex(db, {
        name: 'emb_pq',
        trainingVectors: training,
        subspaces: 4,
        centroidsPerSubspace: 4,
      });
      await pqIdx.upsert('pos_vec', Array(16).fill(1.05));
      await pqIdx.upsert('neg_vec', Array(16).fill(-1.05));

      const pqHits = pqIdx.search(Array(16).fill(1.02), { k: 2 });
      expect(pqHits[0]?.id).toBe('pos_vec');

      const summaries = await fetchPersistedPqIndexes(db);
      expect(summaries[0]?.name).toBe('emb_pq');
      expect(summaries[0]?.vectorCount).toBe(2);
    } finally {
      await db.close();
    }
  });

  it.skipIf(!HAS_ST_WASM)('M35 Item 5: merges `HyperLogLog`, `Count-Min Sketch` & `T-Digest` OLAP sketches in `FB_SKETCHES$` and runs Sequelize Models (`firebird-wasm/sequelize`)', async () => {
    const db = await openDatabase('memory://m35_sketches_seq');
    try {
      // 1. HyperLogLog shard merge
      const hllA = createHyperLogLog({ precision: 12 });
      const hllB = createHyperLogLog({ precision: 12 });
      for (let i = 0; i < 1500; i++) hllA.add(`user_${i}`);
      for (let i = 1000; i < 2500; i++) hllB.add(`user_${i}`);
      hllA.merge(hllB); // exact union cardinality = 2,500
      const estDistinct = hllA.cardinality();
      expect(estDistinct).toBeGreaterThan(2300);
      expect(estDistinct).toBeLessThan(2700);

      // 2. Count-Min Sketch heavy hitters
      const cms = createCountMinSketch({ depth: 4, width: 256 });
      cms.add('/v1/shape', 420);
      cms.add('/v1/ingest', 95);
      expect(cms.estimate('/v1/shape')).toBeGreaterThanOrEqual(420);
      expect(cms.estimate('/v1/ingest')).toBeGreaterThanOrEqual(95);

      // 3. T-Digest streaming quantiles
      const td1 = createTDigest({ compression: 80 });
      const td2 = createTDigest({ compression: 80 });
      for (let i = 1; i <= 500; i++) td1.add(i);
      for (let i = 501; i <= 1000; i++) td2.add(i);
      td1.merge(td2);
      expect(td1.quantile(0.5)).toBeGreaterThan(485);
      expect(td1.quantile(0.5)).toBeLessThan(515);
      expect(td1.quantile(0.95)).toBeGreaterThan(935);
      expect(td1.quantile(0.95)).toBeLessThan(965);

      const store = await createSketchStore(db);
      await store.upsertHll('daily_active_users', hllA, 3000);
      await store.upsertCms('route_hits', cms);
      await store.upsertTDigest('query_latency_ms', td1);

      const listed = await store.listSketches();
      expect(listed.map((s) => s.name)).toEqual([
        'daily_active_users',
        'query_latency_ms',
        'route_hits',
      ]);

      await registerSketchFunctions(db);
      const udrRes = await db.query<{ EST: number }>(
        'SELECT HLL_CARDINALITY(?) AS EST FROM RDB$DATABASE',
        [hllA.toJSON()],
      );
      expect(Number(udrRes.rows[0]?.EST ?? 0)).toBe(estDistinct);

      // 4. Sequelize dialect & Model CRUD + savepoint transactions
      const norm = normalizeSequelizeQuery(
        'SELECT * FROM `USERS` WHERE `TIER` = :tier LIMIT 5 OFFSET 10',
        { replacements: { tier: 'pro' } },
      );
      expect(norm.sql).toBe('SELECT * FROM "USERS" WHERE "TIER" = ? ROWS 11 TO 15');
      expect(norm.params).toEqual(['pro']);

      const sequelize = createFirebirdSequelizeDialect(db);
      const Customer = sequelize.define<{ id: number; name: string; tier: string }>(
        'Customer',
        {
          id: { type: 'INTEGER', primaryKey: true },
          name: { type: 'STRING', length: 100, allowNull: false },
          tier: { type: 'STRING', length: 32, defaultValue: 'free' },
        },
        { tableName: 'CUSTOMERS' },
      );
      await Customer.sync();
      await Customer.bulkCreate([
        { id: 1, name: 'Ada', tier: 'pro' },
        { id: 2, name: 'Grace', tier: 'enterprise' },
      ]);

      await expect(
        sequelize.transaction(async (t) => {
          await Customer.create({ id: 3, name: 'RolledBack', tier: 'free' }, { transaction: t });
          throw new Error('abort-tx');
        }),
      ).rejects.toThrow('abort-tx');

      expect(await Customer.count()).toBe(2);
      const found = await Customer.findByPk(2);
      expect(found).toEqual({ id: 2, name: 'Grace', tier: 'enterprise' });
    } finally {
      await db.close();
    }
  });
});
