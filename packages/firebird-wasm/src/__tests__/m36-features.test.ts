/**
 * m36-features.test.ts – End-to-End Real-WASM Integration Suite for M36:
 *   1. Electric Atomic Multi-Shape Transaction Barrier & FK-Ordered Coalescer
 *      (`createAtomicMultiShapeSync`, `topologicalSortTablesByFk`, `FB_SHAPE_BARRIERS$`)
 *   2. Delta Lake Open Lakehouse Format (`_delta_log` NDJSON, `_last_checkpoint` `PAR1`,
 *      Optimistic Concurrency, `vacuum()`, Time-Travel, `FB_DELTA_TABLES$`, CLI `export-delta`)
 *      & DuckDB-Style Analytical SQL Rewriter (`QUALIFY`, `PIVOT`, `UNPIVOT`, `GROUP BY ALL`, `EXCLUDE`)
 *   3. `pg_partman`-Style Declarative Range / List / Hash Table Partitioning, PSQL View Trigger
 *      Routing, Retention Drops & Compile-Time Partition Pruning (`createPartitionManager`, `FB_PARTITIONS$`)
 *   4. Bi-Temporal Agentic Memory Store, Decay Reranker, Episode Compactor & LangGraph State
 *      Checkpointer (`createAgentMemoryStore`, `FB_AGENT_MEMORY$`, `FB_AGENT_CHECKPOINTS$`)
 *   5. Apache Arrow Flight HTTP/WS Columnar RPC (`createArrowFlightServer` / `createArrowFlightClient`),
 *      MikroORM Driver (`createFirebirdMikroOrmDriver`) & `< 1,000`-Line Modularity Invariant
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { openDatabase } from '../open-database';
import {
  createAtomicMultiShapeSync,
  fetchPersistedShapeBarriers,
} from '../electric-multishape-barrier';
import {
  DeltaConcurrentModificationError,
  createDeltaLakeTable,
  fetchPersistedDeltaTables,
} from '../delta-lake';
import {
  executeAnalyticalSql,
  rewriteAnalyticalSql,
} from '../analytical-sql';
import {
  createPartitionManager,
  fetchPersistedPartitions,
} from '../partition-manager';
import { createAgentMemoryStore } from '../agent-memory';
import {
  createArrowFlightClient,
  createArrowFlightServer,
} from '../arrow-flight';
import { rowsToColumnarResult } from '../columnar';
import {
  createFirebirdMikroOrmDriver,
  normalizeMikroOrmQuery,
  type MikroOrmEntitySchema,
} from '../mikro-orm';
import { runCli } from '../cli';

import { existsSync as wasmFileExists } from 'node:fs';
import { resolve as resolveWasmPath } from 'node:path';

// The engine's tests need the no-threads WASM build (packages/firebird-wasm/wasm/build.sh); without
// it, as in CI's unit-test job, they are skipped, as in m18–m20.
const HAS_ST_WASM = wasmFileExists(resolveWasmPath(__dirname, '../../dist/wasm/firebird-embedded-st.js'));

describe('M36: Atomic Multi-Shape Barriers, Delta Lake + Analytical SQL, pg_partman Partitioning, Agentic Memory & Arrow Flight / MikroORM', () => {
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
    expect(fileCount).toBeGreaterThanOrEqual(240);
    expect(violations).toEqual([]);
  });

  it.skipIf(!HAS_ST_WASM)('M36 Item 1: coalesces multi-shape batches by `txid`, auto-discovers `RDB$REF_CONSTRAINTS` FK order & eliminates parent/child FK tearing', async () => {
    const db = await openDatabase('memory://m36_multishape');
    try {
      await db.execute(
        'CREATE TABLE ORDERS (ID INTEGER NOT NULL PRIMARY KEY, CUSTOMER VARCHAR(80) NOT NULL)',
      );
      await db.execute(
        'CREATE TABLE ORDER_ITEMS (ID INTEGER NOT NULL PRIMARY KEY, ORDER_ID INTEGER NOT NULL REFERENCES ORDERS(ID), SKU VARCHAR(40) NOT NULL)',
      );

      // Deliberately list child shape (`ORDER_ITEMS`) BEFORE parent shape (`ORDERS`)
      const multi = await createAtomicMultiShapeSync(db, {
        shapes: [
          { shapeId: 'items_shape', table: 'ORDER_ITEMS' },
          { shapeId: 'orders_shape', table: 'ORDERS' },
        ],
      });

      // Introspected RDB$REF_CONSTRAINTS must place ORDERS before ORDER_ITEMS on insert and reverse on delete!
      expect(multi.insertTableOrder).toEqual(['ORDERS', 'ORDER_ITEMS']);
      expect(multi.deleteTableOrder).toEqual(['ORDER_ITEMS', 'ORDERS']);

      // Child shape (`ORDER_ITEMS`) arrives FIRST for txid=501 — without barrier, real FK constraint would fail!
      const step1 = await multi.stageShapeBatch('items_shape', {
        txid: 501,
        operations: [
          { operation: 'insert', value: { ID: 10, ORDER_ID: 1, SKU: 'WASM-PRO' } },
        ],
      });
      expect(step1.committed).toBe(false);

      // Nothing visible yet (zero half-applied torn state!)
      const midCheck = await db.query('SELECT * FROM ORDER_ITEMS');
      expect(midCheck.rows.length).toBe(0);

      // Parent shape (`ORDERS`) arrives second for txid=501 -> commits both atomically in FK order!
      const step2 = await multi.stageShapeBatch('orders_shape', {
        txid: 501,
        operations: [
          { operation: 'insert', value: { ID: 1, CUSTOMER: 'Acme Corp' } },
        ],
      });
      expect(step2.committed).toBe(true);
      expect(step2.commitEvent?.appliedOperations).toBe(2);

      const joined = await db.query<{ CUSTOMER: string; SKU: string }>(
        'SELECT o.CUSTOMER, i.SKU FROM ORDER_ITEMS i JOIN ORDERS o ON o.ID = i.ORDER_ID',
      );
      expect(joined.rows).toEqual([{ CUSTOMER: 'Acme Corp', SKU: 'WASM-PRO' }]);

      // Multi-shape DELETE in txid=502: parent delete staged BEFORE child delete still deletes child first without FK violation!
      await multi.stageShapeBatch('orders_shape', {
        txid: 502,
        operations: [{ operation: 'delete', key: { ID: 1 } }],
      });
      const delCommit = await multi.stageShapeBatch('items_shape', {
        txid: 502,
        operations: [{ operation: 'delete', key: { ID: 10 } }],
      });
      expect(delCommit.committed).toBe(true);

      const remaining = await db.query('SELECT COUNT(*) AS CNT FROM ORDERS');
      expect(Number(remaining.rows[0]?.CNT ?? 0)).toBe(0);

      const barriers = await fetchPersistedShapeBarriers(db);
      expect(barriers.length).toBe(2);
      expect(barriers.every((b) => b.status === 'COMMITTED')).toBe(true);
    } finally {
      await db.close();
    }
  });

  it.skipIf(!HAS_ST_WASM)('M36 Item 2: manages Delta Lake `_delta_log` versions, `_last_checkpoint` PAR1, `vacuum()`, CLI `export-delta` & DuckDB `PIVOT`/`UNPIVOT`/`QUALIFY`/`EXCLUDE`', async () => {
    const db = await openDatabase('memory://m36_delta_olap');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-delta-'));
    try {
      const delta = await createDeltaLakeTable({
        name: 'sales_delta',
        catalogDb: db,
        partitionBy: ['REGION'],
      });

      const v0 = await delta.appendRows(
        [
          { ID: 1, REGION: 'EU', AMOUNT: 100 },
          { ID: 2, REGION: 'US', AMOUNT: 250 },
        ],
        { timestampMs: 1_000 },
      );
      expect(v0.version).toBe(0);

      // Optimistic concurrency guard rejects stale expectedVersion
      await expect(
        delta.appendRows([{ ID: 99, REGION: 'EU', AMOUNT: 1 }], { expectedVersion: -1 }),
      ).rejects.toBeInstanceOf(DeltaConcurrentModificationError);

      const v1 = await delta.overwritePartition(
        { REGION: 'US' },
        [{ ID: 3, REGION: 'US', AMOUNT: 500 }],
        { timestampMs: 2_000, expectedVersion: 0 },
      );
      expect(v1.version).toBe(1);
      expect(v1.removedFiles).toBe(1);

      // Time-travel to version 0 vs latest version 1
      const readV0 = await delta.readVersion({ version: 0 });
      expect(readV0.rows.map((r) => r.AMOUNT).sort((a, b) => Number(a) - Number(b))).toEqual([
        100, 250,
      ]);

      const readLatestEu = await delta.readVersion({ partitionFilter: { REGION: 'EU' } });
      expect(readLatestEu.prunedFiles).toBe(1);
      expect(readLatestEu.rows).toEqual([{ ID: 1, REGION: 'EU', AMOUNT: 100 }]);

      const ckpt = await delta.createCheckpoint();
      expect(ckpt.version).toBe(1);
      expect(await delta.store.getObject('sales_delta/_delta_log/_last_checkpoint')).not.toBeNull();

      const vac = await delta.vacuum({ retentionMs: 500, nowMs: 3_000 });
      expect(vac.deletedFiles.length).toBe(1);

      const cat = await fetchPersistedDeltaTables(db);
      expect(cat[0]?.tableName).toBe('sales_delta');
      expect(cat[0]?.lastCheckpointVersion).toBe(1);

      // CLI `export-delta`
      const fdbPath = path.join(tmpDir, 'src.fdb');
      const whDir = path.join(tmpDir, 'delta_wh');
      await runCli([
        'query',
        fdbPath,
        'CREATE TABLE METRICS (ID INT NOT NULL PRIMARY KEY, TAG VARCHAR(32))',
      ]);
      await runCli(['query', fdbPath, "INSERT INTO METRICS VALUES (1, 'ok')"]);
      let cliOut = '';
      const code = await runCli(
        [
          'export-delta',
          fdbPath,
          'SELECT ID, TAG FROM METRICS',
          '--dir',
          whDir,
          '--table',
          'metrics_dl',
          '--checkpoint',
        ],
        { stdout: (t) => (cliOut += t) },
      );
      expect(code).toBe(0);
      expect(cliOut).toContain('Delta Lake version 0');
      expect(
        fs.existsSync(path.join(whDir, 'metrics_dl', '_delta_log', '_last_checkpoint')),
      ).toBe(true);

      // DuckDB-style analytical SQL rewrites against real Firebird 5.0 WASM
      await db.execute(
        'CREATE TABLE QUARTERLY (DEPT VARCHAR(32), QTR VARCHAR(16), REV INTEGER, SECRET_CODE VARCHAR(32))',
      );
      await db.execute("INSERT INTO QUARTERLY VALUES ('Eng', 'Q1', 120, 'sec1')");
      await db.execute("INSERT INTO QUARTERLY VALUES ('Eng', 'Q2', 180, 'sec2')");
      await db.execute("INSERT INTO QUARTERLY VALUES ('Sales', 'Q1', 90, 'sec3')");
      await db.execute("INSERT INTO QUARTERLY VALUES ('Sales', 'Q2', 210, 'sec4')");

      // 1) SELECT * EXCLUDE (SECRET_CODE)
      const excl = await executeAnalyticalSql(
        db,
        "SELECT * EXCLUDE (SECRET_CODE) FROM QUARTERLY WHERE DEPT = 'Eng' ORDER BY QTR",
      );
      expect(excl.rows[0]).toEqual({ DEPT: 'Eng', QTR: 'Q1', REV: 120 });

      // 2) GROUP BY ALL
      const grpAllSql = rewriteAnalyticalSql(
        'SELECT DEPT, SUM(REV) AS TOTAL_REV FROM QUARTERLY GROUP BY ALL ORDER BY DEPT',
      );
      const grpAll = await db.query<{ DEPT: string; TOTAL_REV: number }>(grpAllSql);
      expect(grpAll.rows.map((r) => ({ DEPT: r.DEPT, TOTAL_REV: Number(r.TOTAL_REV) }))).toEqual([
        { DEPT: 'Eng', TOTAL_REV: 300 },
        { DEPT: 'Sales', TOTAL_REV: 300 },
      ]);

      // 3) QUALIFY ROW_NUMBER() OVER (...) = 1
      const topPerDept = await executeAnalyticalSql<{ DEPT: string; QTR: string; REV: number }>(
        db,
        'SELECT DEPT, QTR, REV FROM QUARTERLY QUALIFY ROW_NUMBER() OVER (PARTITION BY DEPT ORDER BY REV DESC) = 1 ORDER BY DEPT',
      );
      expect(topPerDept.rows).toEqual([
        { DEPT: 'Eng', QTR: 'Q2', REV: 180 },
        { DEPT: 'Sales', QTR: 'Q2', REV: 210 },
      ]);

      // 4) PIVOT & UNPIVOT
      await db.execute('CREATE TABLE DEPT_SALES (DEPT VARCHAR(32), QTR VARCHAR(16), REV INTEGER)');
      await db.execute("INSERT INTO DEPT_SALES VALUES ('Eng', 'Q1', 120)");
      await db.execute("INSERT INTO DEPT_SALES VALUES ('Eng', 'Q2', 180)");
      await db.execute("INSERT INTO DEPT_SALES VALUES ('Sales', 'Q1', 90)");
      await db.execute("INSERT INTO DEPT_SALES VALUES ('Sales', 'Q2', 210)");

      const pivoted = await executeAnalyticalSql<{ DEPT: string; Q1_REV: number; Q2_REV: number }>(
        db,
        "SELECT * FROM DEPT_SALES PIVOT (SUM(REV) FOR QTR IN ('Q1' AS Q1_REV, 'Q2' AS Q2_REV)) ORDER BY DEPT",
      );
      expect(
        pivoted.rows.map((r) => ({
          DEPT: r.DEPT,
          Q1_REV: Number(r.Q1_REV),
          Q2_REV: Number(r.Q2_REV),
        })),
      ).toEqual([
        { DEPT: 'Eng', Q1_REV: 120, Q2_REV: 180 },
        { DEPT: 'Sales', Q1_REV: 90, Q2_REV: 210 },
      ]);
    } finally {
      await db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it.skipIf(!HAS_ST_WASM)('M36 Item 3: routes `INSERT`s via `pg_partman`-style PSQL `BEFORE INSERT` view triggers, prunes partitions at compile time & drops expired partitions', async () => {
    const db = await openDatabase('memory://m36_partman');
    try {
      const partMgr = await createPartitionManager(db);
      await partMgr.createPartitionedTable({
        table: 'TELEMETRY',
        columns: [
          { name: 'ID', type: 'INTEGER', primaryKey: true },
          { name: 'TS_DAY', type: 'INTEGER', notNull: true },
          { name: 'PAYLOAD', type: 'VARCHAR(64)' },
        ],
        partitionBy: { strategy: 'range', column: 'TS_DAY' },
        partitions: [
          { childTable: 'TELEMETRY_P0', bound: { kind: 'range', lowerBound: 0, upperBound: 10 } },
        ],
      });

      // Premake 2 additional range partitions: [10, 20) and [20, 30)
      await partMgr.premakeRangePartitions('TELEMETRY', {
        start: 10,
        step: 10,
        count: 2,
        namePrefix: 'TELEMETRY_P',
      });

      // Insert directly into parent view `TELEMETRY` — PSQL BEFORE INSERT trigger routes to child tables!
      await db.execute("INSERT INTO TELEMETRY VALUES (1, 5, 'day-5')");
      await db.execute("INSERT INTO TELEMETRY VALUES (2, 14, 'day-14')");
      await db.execute("INSERT INTO TELEMETRY VALUES (3, 25, 'day-25')");

      // Out-of-range insert throws FB_PART_UNMATCHED$
      await expect(
        db.execute("INSERT INTO TELEMETRY VALUES (4, 99, 'unmatched')"),
      ).rejects.toThrow();

      // Compile-time partition pruning scans ONLY TELEMETRY_P10 for `TS_DAY = 14`!
      const prunedRes = await partMgr.queryPruned<{ ID: number; PAYLOAD: string }>(
        'TELEMETRY',
        'SELECT ID, PAYLOAD FROM TELEMETRY WHERE TS_DAY = 14',
      );
      expect(prunedRes.scannedPartitions).toEqual(['TELEMETRY_P10']);
      expect(prunedRes.prunedPartitions.sort()).toEqual(['TELEMETRY_P0', 'TELEMETRY_P20']);
      expect(prunedRes.rows).toEqual([{ ID: 2, PAYLOAD: 'day-14' }]);

      // Instant retention drop of partitions with upperBound <= 10 (`TELEMETRY_P0`)
      const dropped = await partMgr.dropExpiredPartitions('TELEMETRY', { beforeUpperBound: 10 });
      expect(dropped.droppedPartitions).toEqual(['TELEMETRY_P0']);

      const afterDrop = await db.query('SELECT COUNT(*) AS CNT FROM TELEMETRY');
      expect(Number(afterDrop.rows[0]?.CNT ?? 0)).toBe(2);

      const persisted = await fetchPersistedPartitions(db);
      expect(persisted.map((p) => p.childTable)).toEqual(['TELEMETRY_P10', 'TELEMETRY_P20']);
    } finally {
      await db.close();
    }
  });

  it.skipIf(!HAS_ST_WASM)('M36 Item 4: supersedes bi-temporal agent facts, queries `asOfMs` historical truth, compacts episodes & checkpoints LangGraph threads', async () => {
    const db = await openDatabase('memory://m36_agent_mem');
    try {
      const mem = await createAgentMemoryStore(db);

      // t = 1,000: Alice lives in Berlin
      const f1 = await mem.upsertFact({
        namespace: 'agent_1',
        subject: 'Alice',
        predicate: 'lives_in',
        object: 'Berlin',
        validFromMs: 1_000,
      });
      expect(f1.supersededId).toBeNull();

      // t = 5,000: Alice moves to Tokyo -> automatically invalidates Berlin fact at t=5000!
      const f2 = await mem.upsertFact({
        namespace: 'agent_1',
        subject: 'Alice',
        predicate: 'lives_in',
        object: 'Tokyo',
        validFromMs: 5_000,
      });
      expect(f2.supersededId).toBe(f1.record.id);

      // Current recall sees ONLY Tokyo
      const currentHits = await mem.recall({
        namespace: 'agent_1',
        query: 'Alice lives_in',
        nowMs: 6_000,
      });
      expect(currentHits.length).toBe(1);
      expect(currentHits[0]?.object).toBe('Tokyo');

      // Bi-temporal point-in-time recall at `asOfMs: 2_500` recovers Berlin!
      const historicalHits = await mem.recall({
        namespace: 'agent_1',
        query: 'Alice lives_in',
        asOfMs: 2_500,
      });
      expect(historicalHits.length).toBe(1);
      expect(historicalHits[0]?.object).toBe('Berlin');

      // Episodic compaction
      await mem.addEpisode({ namespace: 'agent_1', threadId: 'th_1', role: 'user', content: 'Turn 1', timestampMs: 100 });
      await mem.addEpisode({ namespace: 'agent_1', threadId: 'th_1', role: 'assistant', content: 'Turn 2', timestampMs: 200 });
      await mem.addEpisode({ namespace: 'agent_1', threadId: 'th_1', role: 'user', content: 'Turn 3', timestampMs: 300 });
      const compacted = await mem.compactEpisodes({
        namespace: 'agent_1',
        threadId: 'th_1',
        keepRecentCount: 1,
        nowMs: 400,
      });
      expect(compacted.compactedCount).toBe(2);
      expect(compacted.summaryRecord?.content).toContain('Turn 1');

      // LangGraph-style thread state checkpointer
      await mem.putCheckpoint({
        threadId: 'lg_thread_42',
        checkpointId: 'c1',
        step: 1,
        channelValues: { messages: ['hi'], count: 1 },
      });
      await mem.putCheckpoint({
        threadId: 'lg_thread_42',
        checkpointId: 'c2',
        parentCheckpointId: 'c1',
        step: 2,
        channelValues: { messages: ['hi', 'hello'], count: 2 },
      });

      const latestCkpt = await mem.getCheckpoint<{ messages: string[]; count: number }>({
        threadId: 'lg_thread_42',
      });
      expect(latestCkpt?.checkpointId).toBe('c2');
      expect(latestCkpt?.channelValues.count).toBe(2);

      const tools = mem.asAgentTools('agent_1');
      expect(tools.map((t) => t.name)).toEqual(['remember_fact', 'recall_memories']);
    } finally {
      await db.close();
    }
  });

  it.skipIf(!HAS_ST_WASM)('M36 Item 5: streams zero-copy Arrow IPC V5 over `createArrowFlightServer` (`DoPut` + `DoGet`) & flushes MikroORM Identity-Map `UnitOfWork`', async () => {
    const db = await openDatabase('memory://m36_flight_mikro');
    try {
      const flightSrv = createArrowFlightServer(db, { apiKey: 'flt_secret' });
      const flightCli = createArrowFlightClient(flightSrv, { apiKey: 'flt_secret' });

      const sqlInfo = await flightCli.getSqlInfo();
      expect(sqlInfo.arrowFormatVersion).toBe('IPC-V5');

      // 1. Bulk ingest a columnar batch via Arrow Flight `DoPut` (`createTable: true`)
      const batch = rowsToColumnarResult({
        fields: [
          { name: 'ID', typeName: 'INTEGER' },
          { name: 'SENSOR', typeName: 'VARYING' },
          { name: 'READING', typeName: 'DOUBLE' },
        ],
        rows: [
          { ID: 1, SENSOR: 'temp_a', READING: 21.5 },
          { ID: 2, SENSOR: 'temp_b', READING: 24.25 },
        ],
      });
      const putRes = await flightCli.doPut('FLIGHT_SENSORS', batch, {
        createTable: true,
        primaryKey: 'ID',
      });
      expect(putRes.putRecords).toBe(2);

      // 2. Discover table via `GetTables` and stream back Arrow IPC V5 via `GetFlightInfo` + `DoGet`
      const tables = await flightCli.getTables();
      expect(tables.some((t) => t.tableName === 'FLIGHT_SENSORS')).toBe(true);

      const streamed = await flightCli.queryColumnar(
        'SELECT ID, SENSOR, READING FROM FLIGHT_SENSORS WHERE ID = ?',
        [2],
      );
      expect(streamed.rowCount).toBe(1);
      expect(streamed.vectors[1]?.get(0)).toBe('temp_b');
      expect(Number(streamed.vectors[2]?.get(0))).toBeCloseTo(24.25, 4);

      // 3. MikroORM v6 driver + Identity-Map UnitOfWork
      const norm = normalizeMikroOrmQuery(
        'SELECT * FROM `BOOKS` WHERE `AUTHOR` = $1 LIMIT 3 OFFSET 6',
        ['Tolkien'],
      );
      expect(norm.sql).toBe('SELECT * FROM "BOOKS" WHERE "AUTHOR" = ? ROWS 7 TO 9');
      expect(norm.params).toEqual(['Tolkien']);

      interface BookEntity extends Record<string, unknown> {
        id: number;
        title: string;
        pages: number;
      }
      const BookSchema: MikroOrmEntitySchema<BookEntity> = {
        name: 'Book',
        tableName: 'BOOKS',
        properties: {
          id: { type: 'number', primary: true },
          title: { type: 'string', length: 120 },
          pages: { type: 'number' },
        },
      };

      const mikro = createFirebirdMikroOrmDriver(db);
      await mikro.ensureSchema([BookSchema]);

      const uow = mikro.createUnitOfWork();
      const b1 = uow.persist(BookSchema, { id: 1, title: 'The Hobbit', pages: 310 });
      const b2 = uow.persist(BookSchema, { id: 2, title: 'Silmarillion', pages: 365 });
      const flush1 = await uow.flush();
      expect(flush1).toEqual({ inserted: 2, updated: 0, deleted: 0 });

      // Mutate managed entity in-place + remove b2 -> UnitOfWork computes diff & flushes atomically!
      b1.pages = 320;
      uow.remove(BookSchema, b2);
      const flush2 = await uow.flush();
      expect(flush2).toEqual({ inserted: 0, updated: 1, deleted: 1 });

      const foundBooks = await mikro.find(BookSchema);
      expect(foundBooks).toEqual([{ id: 1, title: 'The Hobbit', pages: 320 }]);
    } finally {
      await db.close();
    }
  });
});
