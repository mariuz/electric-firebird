/**
 * m34-features.test.ts – End-to-End Real-WASM Integration Suite for M34:
 *   1. Apache Iceberg v2 Lakehouse Table Format, Snapshot Time-Travel, Partition &
 *      Bounds Pruning, Schema Evolution & CLI `export-iceberg` (`FB_ICEBERG_TABLES$`)
 *   2. PostgreSQL `pgwire` v3 `LISTEN` / `NOTIFY` Pub/Sub (`NotificationResponse` `'A'`)
 *      & `START_REPLICATION ... LOGICAL pgoutput` Streaming (`CopyBothResponse` `'W'`)
 *   3. Postgres `ltree` Hierarchical Path Index (`FB_LTREE_INDEX$`, SQL UDRs, `lquery`)
 *      & Range / Calendar Exclusion Constraints (`FB_EXCLUSION_INDEX$` PSQL `BEFORE` Trigger)
 *   4. Searchable `HMAC-SHA256` Blind-Index & Trigram Bloom E2EE (`FB_BLIND_INDEX$`,
 *      `wrapDekWithKek` / `unwrapDekWithKek`)
 *   5. Bounded Connection Pool (`createConnectionPool`) + TypeORM Driver Adapter
 *      (`createFirebirdTypeOrmDriver`) & `< 1,000`-Line Modularity Invariant
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { openDatabase } from '../open-database';
import {
  createIcebergTable,
  fetchPersistedIcebergTables,
} from '../iceberg';
import {
  PG_PROTOCOL_V3,
  createPgWirePubSubHub,
  createPgWireSession,
  decodePgOutputXLogData,
} from '../pgwire';
import { createWasmShapeServer } from '../electric-server/wasm-shape-server';
import {
  createLtreeIndex,
  createRangeExclusionIndex,
  fetchPersistedLtreeIndexes,
  ltreeLca,
  ltreeSubpath,
  parseRange,
  rangesAdjacent,
  registerLtreeFunctions,
} from '../ltree-range';
import {
  SE_CIPHERTEXT_PREFIX,
  createSearchableEncryption,
  generateDataEncryptionKey,
  wrapDekWithKek,
} from '../searchable-encryption';
import {
  createConnectionPool,
  createFirebirdTypeOrmDriver,
} from '../typeorm';
import { runCli } from '../cli';

import { existsSync as wasmFileExists } from 'node:fs';
import { resolve as resolveWasmPath } from 'node:path';

// The engine's tests need the no-threads WASM build (packages/firebird-wasm/wasm/build.sh); without
// it, as in CI's unit-test job, they are skipped, as in m18–m20.
const HAS_ST_WASM = wasmFileExists(resolveWasmPath(__dirname, '../../dist/wasm/firebird-embedded-st.js'));

const textEnc = new TextEncoder();
const textDec = new TextDecoder();

function buildStartup(): Uint8Array {
  const body = textEnc.encode('user\0postgres\0database\0appdb\0\0');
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

describe('M34: Apache Iceberg v2, pgwire LISTEN/NOTIFY + pgoutput, ltree & Range Exclusion, Searchable E2EE & Connection Pool', () => {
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
    expect(fileCount).toBeGreaterThanOrEqual(225);
    expect(violations).toEqual([]);
  });

  it.skipIf(!HAS_ST_WASM)('M34 Item 1: manages Apache Iceberg v2 snapshots, time-travel, partition overwrite, column-ID schema evolution & CLI `export-iceberg`', async () => {
    const db = await openDatabase('memory://m34_iceberg');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-iceberg-'));
    try {
      const table = await createIcebergTable({
        name: 'orders_lake',
        catalogDb: db,
        partitionBy: ['REGION'],
        schema: [
          { name: 'ID', type: 'INT32', nullable: false },
          { name: 'REGION', type: 'UTF8' },
          { name: 'AMOUNT', type: 'INT32' },
        ],
      });

      const snap1 = await table.appendRows(
        [
          { ID: 1, REGION: 'EU', AMOUNT: 100 },
          { ID: 2, REGION: 'US', AMOUNT: 250 },
        ],
        1_000,
      );
      await table.appendRows([{ ID: 3, REGION: 'EU', AMOUNT: 400 }], 2_000);

      // Partition pruning (`REGION = 'EU'`) skips the `US` Parquet data file!
      const euRead = await table.readSnapshot({ partitionFilter: { REGION: 'EU' } });
      expect(euRead.dataFilesSkipped).toBe(1);
      expect(euRead.rows.map((r) => r['ID'])).toEqual([1, 3]);

      // Time-travel `asOfTimestamp: 1500` reads Snapshot #1 (before ID=3 existed)!
      const pastRead = await table.readSnapshot({ asOfTimestamp: 1_500 });
      expect(pastRead.snapshotId).toBe(snap1['snapshot-id']);
      expect(pastRead.rows.length).toBe(2);

      // Column-ID schema evolution: rename `AMOUNT` -> `TOTAL_USD` and add `NOTES` without rewriting old Parquet files!
      await table.evolveSchema([
        { op: 'rename', name: 'AMOUNT', newName: 'TOTAL_USD' },
        { op: 'add', name: 'NOTES', type: 'UTF8' },
      ]);
      const evolvedRead = await table.readSnapshot({ partitionFilter: { REGION: 'US' } });
      expect(evolvedRead.rows).toEqual([
        { ID: 2, REGION: 'US', TOTAL_USD: 250, NOTES: null },
      ]);

      // Overwrite `US` partition & expire Snapshot #1
      await table.overwritePartition(
        { REGION: 'US' },
        [{ ID: 20, REGION: 'US', TOTAL_USD: 999, NOTES: 'rebuilt' }],
        3_000,
      );
      const expRes = await table.expireSnapshots({ olderThanMs: 1_800, retainLast: 1 });
      expect(expRes.expiredSnapshotIds).toContain(snap1['snapshot-id']);

      const catalog = await fetchPersistedIcebergTables(db);
      expect(catalog.length).toBe(1);
      expect(catalog[0]?.tableName).toBe('orders_lake');

      // CLI `export-iceberg`
      const fdbPath = path.join(tmpDir, 'src.fdb');
      const whDir = path.join(tmpDir, 'warehouse');
      await runCli(['query', fdbPath, 'CREATE TABLE EVENTS (ID INT NOT NULL PRIMARY KEY, KIND VARCHAR(32))']);
      await runCli(['query', fdbPath, `INSERT INTO EVENTS VALUES (1, 'signup')`]);

      let cliOut = '';
      const code = await runCli(
        ['export-iceberg', fdbPath, 'SELECT ID, KIND FROM EVENTS', '--dir', whDir, '--table', 'events_v2', '--gzip'],
        { stdout: (t) => (cliOut += t) },
      );
      expect(code).toBe(0);
      expect(cliOut).toContain('Apache Iceberg v2 snapshot');
      expect(fs.existsSync(path.join(whDir, 'events_v2', 'metadata', 'version-hint.text'))).toBe(true);
    } finally {
      await db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it.skipIf(!HAS_ST_WASM)('M34 Item 2: pushes real-time `pgwire` `LISTEN` / `NOTIFY` frames & streams `START_REPLICATION ... LOGICAL pgoutput`', async () => {
    const db = await openDatabase('memory://m34_pgrepl');
    try {
      await db.exec('CREATE TABLE ITEMS (ID INTEGER NOT NULL PRIMARY KEY, NAME VARCHAR(64) NOT NULL)');
      const wasmSrv = await createWasmShapeServer(db, { tables: ['ITEMS'] });
      await db.execute(`INSERT INTO ITEMS VALUES (1, 'logical-row-1')`);

      const hub = createPgWirePubSubHub();
      const asyncFramesA: Uint8Array[] = [];
      const sessionA = createPgWireSession(db, {
        pubSubHub: hub,
        backendPid: 6001,
        onAsyncFrame: (f) => asyncFramesA.push(f),
      });
      const sessionB = createPgWireSession(db, {
        pubSubHub: hub,
        backendPid: 6002,
      });

      await sessionA.feed(buildStartup());
      await sessionB.feed(buildStartup());

      // 1. Session A runs `LISTEN task_events`, Session B runs `NOTIFY task_events, '{"id":1}'`
      await sessionA.feed(buildQueryMsg('LISTEN task_events'));
      await sessionB.feed(buildQueryMsg(`NOTIFY task_events, '{"id":1}'`));

      expect(asyncFramesA.length).toBe(1);
      const parsedNotif = parseFrames(asyncFramesA[0]!);
      expect(parsedNotif[0]?.type).toBe('A'); // NotificationResponse
      expect(textDec.decode(parsedNotif[0]!.body)).toContain('task_events');
      expect(textDec.decode(parsedNotif[0]!.body)).toContain('{"id":1}');

      // 2. Logical replication slot lifecycle (`IDENTIFY_SYSTEM` -> `CREATE_REPLICATION_SLOT` -> `START_REPLICATION`)
      const idMsgs = parseFrames((await sessionB.feed(buildQueryMsg('IDENTIFY_SYSTEM'))).response);
      expect(idMsgs.some((m) => m.type === 'D')).toBe(true);

      const slotMsgs = parseFrames(
        (await sessionB.feed(buildQueryMsg('CREATE_REPLICATION_SLOT slot_1 LOGICAL pgoutput'))).response,
      );
      expect(slotMsgs.some((m) => m.type === 'D' && textDec.decode(m.body).includes('pgoutput'))).toBe(true);

      const replMsgs = parseFrames(
        (await sessionB.feed(buildQueryMsg('START_REPLICATION SLOT slot_1 LOGICAL 0/00000000'))).response,
      );
      expect(replMsgs[0]?.type).toBe('W'); // CopyBothResponse

      const decodedPgOutput = replMsgs
        .filter((m) => m.type === 'd')
        .map((m) => decodePgOutputXLogData(m.body))
        .filter((m): m is NonNullable<typeof m> => m !== null);

      expect(decodedPgOutput.map((m) => m.kind)).toEqual(['Begin', 'Relation', 'Insert', 'Commit']);
      expect(decodedPgOutput[1]?.table).toBe('items');
      expect(decodedPgOutput[2]?.values).toContain('logical-row-1');

      sessionA.dispose();
      sessionB.dispose();
      await wasmSrv.close();
    } finally {
      await db.close();
    }
  });

  it.skipIf(!HAS_ST_WASM)('M34 Item 3: queries hierarchical `ltree` indexes + SQL UDRs and enforces PSQL range exclusion constraints', async () => {
    const db = await openDatabase('memory://m34_ltree');
    try {
      await db.exec(`
        CREATE TABLE DEPTS (ID INTEGER NOT NULL PRIMARY KEY, PATH VARCHAR(256) NOT NULL);
        CREATE TABLE BOOKINGS (
          ID INTEGER NOT NULL PRIMARY KEY,
          ROOM_ID VARCHAR(32) NOT NULL,
          START_MS BIGINT NOT NULL,
          END_MS BIGINT NOT NULL
        );
      `);
      await db.execute(`INSERT INTO DEPTS VALUES (1, 'Org')`);
      await db.execute(`INSERT INTO DEPTS VALUES (2, 'Org.Eng')`);
      await db.execute(`INSERT INTO DEPTS VALUES (3, 'Org.Eng.Database')`);
      await db.execute(`INSERT INTO DEPTS VALUES (4, 'Org.Eng.Database.Wasm')`);
      await db.execute(`INSERT INTO DEPTS VALUES (5, 'Org.Sales.EMEA')`);

      await registerLtreeFunctions(db);
      const udrRes = await db.query<{ LVL: number; SUB: string; M: number }>(
        `SELECT LTREE_NLEVEL('Org.Eng.Database.Wasm') AS LVL,
                LTREE_SUBPATH('Org.Eng.Database.Wasm', 1, 2) AS SUB,
                LTREE_MATCHES('Org.Eng.Database.Wasm', '*.Eng.*{1,2}') AS M
           FROM RDB$DATABASE`,
      );
      expect(udrRes.rows[0]).toEqual({ LVL: 4, SUB: 'Eng.Database', M: 1 });
      expect(ltreeLca(['Org.Eng.Database.Wasm', 'Org.Eng.Platform'])).toBe('Org.Eng');
      expect(ltreeSubpath('Org.Eng.Database', -2)).toBe('Eng.Database');

      const ltIdx = await createLtreeIndex<{ ID: number; PATH: string }>(db, {
        table: 'DEPTS',
        column: 'PATH',
        keyColumn: 'ID',
      });
      const engDesc = await ltIdx.descendantsOf('Org.Eng', { includeSelf: false });
      expect(engDesc.map((r) => r.ID).sort()).toEqual([3, 4]);

      const ancs = await ltIdx.ancestorsOf('Org.Eng.Database.Wasm', { includeSelf: false });
      expect(ancs.map((r) => r.ID)).toEqual([1, 2, 3]);

      const lqHits = await ltIdx.matchLquery('Org.Eng|Sales.*{1,2}');
      expect(lqHits.map((r) => r.ID).sort()).toEqual([3, 4, 5]);
      expect((await fetchPersistedLtreeIndexes(db)).length).toBe(1);
      ltIdx.dispose();

      // Range exclusion constraint (`EXCLUDE USING gist (ROOM_ID WITH =, [START_MS, END_MS) WITH &&)`)
      expect(rangesAdjacent(parseRange('[100, 200)'), parseRange('[200, 300)'))).toBe(true);
      const excl = await createRangeExclusionIndex(db, {
        table: 'BOOKINGS',
        keyColumn: 'ID',
        partitionColumns: ['ROOM_ID'],
        lowerColumn: 'START_MS',
        upperColumn: 'END_MS',
        bounds: '[)',
      });

      await db.execute(`INSERT INTO BOOKINGS VALUES (1, 'room-A', 1000, 2000)`);
      // Adjacent `[2000, 3000)` in half-open `[)` does NOT overlap `[1000, 2000)` -> succeeds!
      await db.execute(`INSERT INTO BOOKINGS VALUES (2, 'room-A', 2000, 3000)`);
      // Same interval `[1500, 2500)` on a DIFFERENT room `'room-B'` -> succeeds!
      await db.execute(`INSERT INTO BOOKINGS VALUES (3, 'room-B', 1500, 2500)`);

      // Overlapping `[1500, 2500)` on `'room-A'` -> blocked by PSQL `FB_EXCL_TRG$`!
      await expect(
        db.execute(`INSERT INTO BOOKINGS VALUES (4, 'room-A', 1500, 2500)`),
      ).rejects.toThrow(/FB_EXCL_VIOLATION\$|exclusion constraint/i);

      const overlapping = await excl.findOverlapping({ ROOM_ID: 'room-A' }, 1500, 2500);
      expect(overlapping.length).toBe(2);
    } finally {
      await db.close();
    }
  });

  it.skipIf(!HAS_ST_WASM)('M34 Item 4: executes exact HMAC blind-index & trigram Bloom substring searches over AES-256-GCM E2EE columns with KEK/DEK wrapping', async () => {
    const db = await openDatabase('memory://m34_blind_e2ee');
    try {
      await db.exec(`
        CREATE TABLE PATIENTS (
          ID INTEGER NOT NULL PRIMARY KEY,
          EMAIL VARCHAR(512) NOT NULL,
          DIAGNOSIS VARCHAR(512) NOT NULL
        )
      `);

      const dek = generateDataEncryptionKey();
      const kek = 'hospital-kms-master-kek-2026';
      const envelope = await wrapDekWithKek(dek, kek, 'kek_prod_1');

      const se = await createSearchableEncryption<{
        ID: number;
        EMAIL: string;
        DIAGNOSIS: string;
      }>(db, {
        table: 'PATIENTS',
        primaryKey: 'ID',
        keyMaterial: { kek, envelope },
        columns: {
          EMAIL: { caseInsensitive: true },
          DIAGNOSIS: { caseInsensitive: true, enableSubstringBloom: true },
        },
      });

      await se.upsertEncrypted({
        ID: 1,
        EMAIL: 'Ada.Lovelace@Example.org',
        DIAGNOSIS: 'Acute tachyarrhythmia episode',
      });
      await se.upsertEncrypted({
        ID: 2,
        EMAIL: 'grace@hopper.mil',
        DIAGNOSIS: 'Seasonal allergic rhinitis',
      });

      // Verify raw database storage contains ONLY randomized ciphertexts, zero plaintext!
      const rawRows = await db.query<{ ID: number; EMAIL: string; DIAGNOSIS: string }>(
        'SELECT ID, EMAIL, DIAGNOSIS FROM PATIENTS ORDER BY ID',
      );
      expect(rawRows.rows[0]!.EMAIL.startsWith(SE_CIPHERTEXT_PREFIX)).toBe(true);
      expect(rawRows.rows[0]!.EMAIL).not.toContain('Ada');
      expect(rawRows.rows[0]!.DIAGNOSIS).not.toContain('tachyarrhythmia');

      // 1. Exact blind-index search (case-insensitive)
      const exactHits = await se.searchExact('EMAIL', 'ada.lovelace@example.org');
      expect(exactHits).toEqual([
        {
          ID: 1,
          EMAIL: 'Ada.Lovelace@Example.org',
          DIAGNOSIS: 'Acute tachyarrhythmia episode',
        },
      ]);

      // 2. Encrypted trigram Bloom-filter trapdoor substring search!
      const subHits = await se.searchSubstring('DIAGNOSIS', 'arrhythmia');
      expect(subHits.map((r) => r.ID)).toEqual([1]);
    } finally {
      await db.close();
    }
  });

  it.skipIf(!HAS_ST_WASM)('M34 Item 5: manages bounded `createConnectionPool` leases & executes TypeORM `QueryRunner` transactions (`createFirebirdTypeOrmDriver`)', async () => {
    let connSeq = 0;
    const pool = await createConnectionPool(
      () => openDatabase(`memory://m34_pool_${++connSeq}`),
      {
        min: 1,
        max: 2,
        acquireTimeoutMs: 150,
        validateOnBorrow: true,
        warmupStatements: ['SELECT 1 AS WARM FROM RDB$DATABASE'],
      },
    );

    try {
      expect(pool.stats().idleConnections).toBe(1);

      const lease1 = await pool.acquire();
      const lease2 = await pool.acquire();
      expect(pool.stats().activeConnections).toBe(2);

      // 3rd concurrent acquire times out cleanly when both `max=2` leases are held
      await expect(pool.acquire()).rejects.toThrow(/timed out/);

      lease1.release();
      lease2.release();
      expect(pool.stats().idleConnections).toBe(2);

      // TypeORM Driver & QueryRunner against a dedicated database
      const ormDb = await openDatabase('memory://m34_typeorm');
      const driver = createFirebirdTypeOrmDriver(ormDb);
      await driver.connect();

      const qr = driver.createQueryRunner();
      await qr.query(
        'CREATE TABLE USERS_ORM (ID INTEGER NOT NULL PRIMARY KEY, USERNAME VARCHAR(64) NOT NULL)',
      );
      expect(await qr.hasTable('USERS_ORM')).toBe(true);
      expect(await qr.getTables()).toContain('USERS_ORM');

      // Commit transaction with `$1, $2` parameters
      await qr.startTransaction();
      await qr.query('INSERT INTO USERS_ORM (ID, USERNAME) VALUES ($1, $2)', [1, 'ada']);
      await qr.commitTransaction();

      // Rollback transaction with `@0, @1` parameters
      await qr.startTransaction('SERIALIZABLE');
      await qr.query('INSERT INTO USERS_ORM (ID, USERNAME) VALUES (@0, @1)', [2, 'rolled_back']);
      await qr.rollbackTransaction();

      const rows = (await qr.query('SELECT ID, USERNAME FROM USERS_ORM ORDER BY ID')) as Array<{
        ID: number;
        USERNAME: string;
      }>;
      expect(rows).toEqual([{ ID: 1, USERNAME: 'ada' }]);

      await qr.release();
      await driver.disconnect();
    } finally {
      await pool.drain();
    }
  });
});
